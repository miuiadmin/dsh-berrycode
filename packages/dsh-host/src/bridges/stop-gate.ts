/**
 * 关单门禁与停机兜底桥接（Layer 2：tools/pre-execute + agent/turn-stopping）。
 * 契约依据：.agents/plans/dsh-host/design.md §4、docs/ARCHITECTURE.md §4.1 & §6.1。
 */
import { randomUUID } from 'node:crypto';
import {
  computeInvariants,
  type BerryErrorCode,
  type OracleRecord,
  type RequirementRecord,
  type RunRecord,
  type WorkUnitRecord,
} from '@berrycode/core';
import { ControlPlaneTamperedError, type SqliteStateStore } from '@berrycode/engines';
import {
  dshAgentParentId,
  dshAgentSessionId,
  unwrapDshAgent,
  type DshAgent,
  type DshAgentEventArg,
  type DshContext,
  type DshPreExecuteDecision,
  type DshToolExecution,
  type DshUserMessage,
} from '../dsh-types.js';
import {
  buildRunSnapshot,
  pauseRunInStore,
  type BerrycodeRuntimeState,
  type SessionRunBinding,
} from '../service.js';
import { awaitsClarification } from '../tiered-clarification.js';
import { fenceUntrusted } from '../untrusted-fence.js';

export const MAX_STOP_INTERVENTIONS = 2;

interface LoadedRunData {
  readonly run: RunRecord | null;
  readonly requirements: readonly RequirementRecord[];
  readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[];
}

type CheckedRunLoad =
  | { readonly ok: true; readonly data: LoadedRunData }
  | { readonly ok: false; readonly detail: string };

async function deliverStopNotice(agent: DshAgent, text: string): Promise<void> {
  if (!agent.session) {
    await (agent.inject ? agent.inject(text) : agent.steer?.(text));
    return;
  }
  const msg: DshUserMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-berrycode' },
  };
  await (agent.steer ? agent.steer(msg) : agent.inject?.(msg));
}

function isSubagent(agent: DshAgent): boolean {
  return Boolean(
    dshAgentParentId(agent) ||
      agent.session?.header?.origin === 'subagent' ||
      (agent.session?.header?.delegationDepth ?? 0) > 0,
  );
}

function loadCheckedRun(
  store: SqliteStateStore,
  state: BerrycodeRuntimeState,
  runId: string,
): CheckedRunLoad {
  try {
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) {
      pauseRunInStore(
        state,
        store,
        runId,
        'CONTROL_PLANE_TAMPERED',
        { detail: sentinel.detail },
        true,
      );
      return { ok: false, detail: sentinel.detail };
    }
    const data = store.runInShortTx((tx) => ({
      run: tx.getRun(runId),
      requirements: tx.listRequirements(runId),
      units: tx.listUnits(runId),
      oracles: tx.listOracles(runId),
    }));
    return { ok: true, data };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const isTamper =
      err instanceof ControlPlaneTamperedError ||
      (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
    if (isTamper) {
      pauseRunInStore(state, store, runId, 'CONTROL_PLANE_TAMPERED', { detail }, true);
    }
    return { ok: false, detail };
  }
}

function makeDeny(
  code: BerryErrorCode,
  reason: string,
  extra: Record<string, unknown>,
): DshPreExecuteDecision {
  return {
    kind: 'deny',
    reason,
    info: { name: 'BerrycodeStopGateError', code, ...extra },
  };
}

function evaluateGoalComplete(
  exec: DshToolExecution,
  state: BerrycodeRuntimeState,
  binding: SessionRunBinding,
  store: SqliteStateStore | undefined,
): DshPreExecuteDecision {
  void exec;
  if (!store) {
    pauseRunInStore(
      state,
      undefined,
      binding.runId,
      'CONTROL_PLANE_TAMPERED',
      { detail: 'run binding without store' },
      true,
    );
    return makeDeny(
      'CONTROL_PLANE_TAMPERED',
      'CONTROL_PLANE_TAMPERED: run binding without store',
      { runId: binding.runId },
    );
  }
  const checked = loadCheckedRun(store, state, binding.runId);
  if (!checked.ok) {
    return makeDeny(
      'CONTROL_PLANE_TAMPERED',
      `CONTROL_PLANE_TAMPERED: ${fenceUntrusted('tamper-detail', checked.detail)}`,
      { runId: binding.runId, detail: checked.detail },
    );
  }
  const { run } = checked.data;
  if (!run || (run.state === 'IDLE' && run.outcome === 'completed')) return undefined;
  const code: BerryErrorCode = run.tier >= 3 ? 'ULTRACODE_ASSESSMENT_REQUIRED' : 'GUARD_BLOCKED';
  const inv = computeInvariants(
    buildRunSnapshot(run, checked.data.requirements, checked.data.units, checked.data.oracles),
  );
  const gapSuffix =
    inv.uncoveredReqIds.length > 0
      ? `（未覆盖需求：${fenceUntrusted('uncovered-requirements', inv.uncoveredReqIds.join(', '))}）`
      : '';
  const reason =
    `${code}: Run ${run.runId} (state=${run.state}) ` +
    `尚未通过 berry_step(close) 闭合五大不变量${gapSuffix}`;
  return makeDeny(code, reason, { reason, runId: run.runId, state: run.state });
}

export function checkGoalCompletePreExecute(
  exec: DshToolExecution,
  state: BerrycodeRuntimeState,
): DshPreExecuteDecision {
  let binding: SessionRunBinding | undefined;
  let store: SqliteStateStore | undefined;
  try {
    if (
      !/(?:^|__)update_goal$/.test(exec?.name ?? '') ||
      exec.arguments?.action !== 'complete' ||
      state.ablated
    ) {
      return undefined;
    }
    const rawSessionId = exec.sessionId ?? dshAgentSessionId(exec.agent) ?? exec.agent?.id;
    if (!rawSessionId) return undefined;
    binding = state.sessionToRun.get(state.resolveRootSession(rawSessionId));
    if (!binding || binding.tier <= 1) return undefined;
    store = state.stores.get(binding.workspaceRoot);
    return evaluateGoalComplete(exec, state, binding, store);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const runId = binding?.runId ?? 'unknown';
    if (binding) {
      pauseRunInStore(state, store, binding.runId, 'CONTROL_PLANE_TAMPERED', { detail }, true);
    }
    return makeDeny(
      'CONTROL_PLANE_TAMPERED',
      `CONTROL_PLANE_TAMPERED: goal-complete guard failed closed (${detail})`,
      { runId, detail },
    );
  }
}

async function notifyTamperOnce(
  agent: DshAgent,
  runId: string,
  tamperNotified: Set<string>,
  message: string,
): Promise<void> {
  if (tamperNotified.has(runId)) return;
  tamperNotified.add(runId);
  await deliverStopNotice(agent, message);
}

async function handleActiveRunTurnStop(
  agent: DshAgent,
  state: BerrycodeRuntimeState,
  store: SqliteStateStore,
  data: LoadedRunData,
  run: RunRecord,
  tamperNotified: Set<string>,
): Promise<void> {
  if (state.pauseReasons.get(run.runId) !== 'CONTROL_PLANE_TAMPERED') {
    tamperNotified.delete(run.runId);
  }
  const count = (state.turnStopInterventions.get(run.runId) ?? 0) + 1;
  state.turnStopInterventions.set(run.runId, count);
  const inv = computeInvariants(
    buildRunSnapshot(run, data.requirements, data.units, data.oracles),
  );
  const gapHint =
    inv.uncoveredReqIds.length > 0
      ? ` Uncovered requirements:\n${fenceUntrusted('uncovered-requirements', inv.uncoveredReqIds.join(', '))}.`
      : '';
  if (count < MAX_STOP_INTERVENTIONS) {
    await deliverStopNotice(
      agent,
      `[BERRYCODE STOP_GATE ${count}/${MAX_STOP_INTERVENTIONS}] Run ${run.runId} is still in ${run.state}.${gapHint} ` +
        'Finish remaining work and close via berry_step(close) before stopping.',
    );
    return;
  }
  pauseRunInStore(
    state,
    store,
    run.runId,
    'UNCLOSED_RUN_STALL',
    { interventions: count, previousState: run.state },
    true,
  );
  await deliverStopNotice(
    agent,
    `[BERRYCODE UNCLOSED_RUN_STALL] Run ${run.runId} forced into PAUSED after ` +
      `${count}/${MAX_STOP_INTERVENTIONS} unclosed turn-stop attempts (was ${run.state}).${gapHint} ` +
      'Human action required: run /berry status, /berry resume, or /berry abort.',
  );
}

async function handleStopGateError(
  err: unknown,
  agent: DshAgent | undefined,
  binding: SessionRunBinding | undefined,
  store: SqliteStateStore | undefined,
  state: BerrycodeRuntimeState,
  tamperNotified: Set<string>,
): Promise<void> {
  const detail = err instanceof Error ? err.message : String(err);
  if (binding) {
    pauseRunInStore(state, store, binding.runId, 'CONTROL_PLANE_TAMPERED', { detail }, true);
  }
  const shouldNotify =
    agent &&
    binding &&
    !tamperNotified.has(binding.runId) &&
    state.turnStopInterventions.get(binding.runId) === undefined;
  if (!shouldNotify) return;
  tamperNotified.add(binding.runId);
  try {
    await deliverStopNotice(
      agent,
      `[BERRYCODE CONTROL_PLANE_TAMPERED] turn-stop gate failed closed: ${fenceUntrusted('tamper-detail', detail)}`,
    );
  } catch {
    /* zero-throw contract */
  }
}

async function handleUncheckedRunStop(
  agent: DshAgent,
  binding: SessionRunBinding,
  detail: string,
  state: BerrycodeRuntimeState,
  tamperNotified: Set<string>,
): Promise<void> {
  state.turnStopInterventions.delete(binding.runId);
  if (state.pauseReasons.get(binding.runId) !== 'CONTROL_PLANE_TAMPERED') return;
  await notifyTamperOnce(
    agent,
    binding.runId,
    tamperNotified,
    `[BERRYCODE CONTROL_PLANE_TAMPERED] Run ${binding.runId} forced into PAUSED ` +
      `(${fenceUntrusted('tamper-detail', detail)}). Human inspection required.`,
  );
}

async function handleInactiveRunStop(
  agent: DshAgent,
  run: RunRecord,
  state: BerrycodeRuntimeState,
  tamperNotified: Set<string>,
): Promise<void> {
  state.turnStopInterventions.delete(run.runId);
  if (
    run.state === 'PAUSED' &&
    state.pauseReasons.get(run.runId) === 'CONTROL_PLANE_TAMPERED'
  ) {
    await notifyTamperOnce(
      agent,
      run.runId,
      tamperNotified,
      `[BERRYCODE CONTROL_PLANE_TAMPERED] Run ${run.runId} forced into PAUSED. Human inspection required.`,
    );
  }
}

async function processTurnStopping(
  raw: DshAgentEventArg,
  state: BerrycodeRuntimeState,
  tamperNotified: Set<string>,
): Promise<void> {
  let binding: SessionRunBinding | undefined;
  let store: SqliteStateStore | undefined;
  let agent: DshAgent | undefined;
  try {
    agent = unwrapDshAgent(raw);
    if (state.ablated || !agent || isSubagent(agent)) return;
    const sid = dshAgentSessionId(agent);
    binding = sid ? state.sessionToRun.get(sid) : undefined;
    if (!binding || binding.tier <= 1) return;
    store = state.stores.get(binding.workspaceRoot);
    if (!store) return;

    const pauseReason = state.pauseReasons.get(binding.runId);
    if (pauseReason !== 'CONTROL_PLANE_TAMPERED') {
      tamperNotified.delete(binding.runId);
    } else if (tamperNotified.has(binding.runId)) {
      state.turnStopInterventions.delete(binding.runId);
      return;
    }

    const checked = loadCheckedRun(store, state, binding.runId);
    if (!checked.ok) {
      await handleUncheckedRunStop(agent, binding, checked.detail, state, tamperNotified);
      return;
    }

    const { run } = checked.data;
    if (!run) return;
    if (run.state === 'IDLE' || run.state === 'PAUSED') {
      await handleInactiveRunStop(agent, run, state, tamperNotified);
      return;
    }
    if (awaitsClarification({ run, store })) {
      state.turnStopInterventions.delete(run.runId);
      return;
    }
    await handleActiveRunTurnStop(agent, state, store, checked.data, run, tamperNotified);
  } catch (err) {
    await handleStopGateError(err, agent, binding, store, state, tamperNotified);
  }
}

export function attachStopGateBridge(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
): () => void {
  const tamperNotified = new Set<string>();
  const offCleared = state.onRunCleared((rid) => {
    tamperNotified.delete(rid);
  });
  const offPre = ctx.on(
    'tools/pre-execute',
    (exec, next) => checkGoalCompletePreExecute(exec, state) ?? next?.(),
    { prepend: true },
  );
  const offStop = ctx.on('agent/turn-stopping', (raw: DshAgentEventArg) =>
    processTurnStopping(raw, state, tamperNotified),
  );
  return () => {
    tamperNotified.clear();
    for (const fn of [offCleared, offPre, offStop]) {
      if (typeof fn === 'function') {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    }
  };
}
