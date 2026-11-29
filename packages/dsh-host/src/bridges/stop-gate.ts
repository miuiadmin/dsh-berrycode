/**
 * 关单门禁与停机兜底桥接（Layer 2：tools/pre-execute + agent/turn-stopping）。
 * 契约依据：.agents/plans/dsh-host/design.md §4、docs/ARCHITECTURE.md §4.1 & §6.1。
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  computeInvariants, transitionRun,
  type BerryErrorCode, type OracleRecord, type PauseReason, type RequirementRecord,
  type RunEvent, type RunRecord, type RunSnapshot, type RunState, type WorkUnitRecord,
} from '@berrycode/core';
import { ControlPlaneTamperedError, type SqliteStateStore } from '@berrycode/engines';
import { dshAgentParentId, dshAgentSessionId, unwrapDshAgent, type DshAgent, type DshAgentEventArg, type DshContext, type DshPreExecuteDecision, type DshToolExecution, type DshUserMessage } from '../dsh-types.js';
import type { BerrycodeRuntimeState } from '../service.js';

export const MAX_STOP_INTERVENTIONS = 2;

async function deliverStopNotice(agent: DshAgent, text: string): Promise<void> {
  if (!agent.session) { await (agent.inject ? agent.inject(text) : agent.steer?.(text)); return; }
  const msg: DshUserMessage = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-berrycode' } };
  await (agent.steer ? agent.steer(msg) : agent.inject?.(msg));
}

interface LoadedRunData { readonly run: RunRecord | null; readonly requirements: readonly RequirementRecord[]; readonly units: readonly WorkUnitRecord[]; readonly oracles: readonly OracleRecord[]; }
type CheckedRunLoad = { readonly ok: true; readonly data: LoadedRunData } | { readonly ok: false; readonly detail: string };

const pauseEventForState = (runState: RunState, reason: PauseReason): RunEvent | null =>
  runState === 'SCOPING' ? { type: 'pause_scoping', reason } : runState === 'EXECUTING' ? { type: 'pause_or_stop', reason } : runState === 'VERIFYING' ? { type: 'breaker_or_redline', reason } : null;

function buildSnapshot({ run, requirements, units, oracles }: Omit<LoadedRunData, 'run'> & { readonly run: RunRecord }): RunSnapshot {
  return {
    runId: run.runId, tier: run.tier, state: run.state, outcome: run.outcome,
    workspaceTreeEpoch: run.workspaceTreeEpoch, objectiveRevision: run.objectiveRevision,
    ultracodeClarified: run.ultracodeClarified, humanAmendAuthorized: false,
    activeUnitId: run.activeUnitId, activeUnitHasDiff: false, cleanWorkspace: true,
    backgroundWriters: 0, pendingFirewallRollbacks: 0, pendingAmendments: 0,
    unitsDoneSinceAssess: run.unitsDoneSinceAssess, remediationRounds: run.remediationRounds,
    maxRemediationRounds: 3, lastAssessEpoch: run.lastAssessEpoch, lastAssessVerdict: run.lastAssessVerdict,
    budget: { maxUsd: run.maxBudgetUsd, spentUsd: run.spentUsd, maxTokens: null, spentTokens: run.spentTokens, maxHours: run.maxHours, elapsedHours: 0 },
    requirements, units, oracles,
    invariantEvidence: { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: run.tier < 3 },
  };
}

function transitionRunToPaused(store: SqliteStateStore, state: BerrycodeRuntimeState, runId: string, reason: PauseReason, meta: Record<string, unknown>): void {
  state.pauseReasons.set(runId, reason);
  try {
    store.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      const ev = run ? pauseEventForState(run.state, reason) : null;
      if (!run || !ev) return;
      const snap = buildSnapshot({ run, requirements: tx.listRequirements(runId), units: tx.listUnits(runId), oracles: tx.listOracles(runId) });
      const res = transitionRun(snap, ev);
      if (!res.ok) return;
      tx.updateRunState(runId, res.to, res.outcome);
      tx.appendEvent(runId, 'transition', JSON.stringify({ event: res.event, from: res.from, to: res.to, reason, pauseReason: reason, ...meta }));
    });
  } catch {
    if (store.dbPath && store.dbPath !== ':memory:') {
      let db: DatabaseSync | undefined;
      try { db = new DatabaseSync(store.dbPath); db.prepare("UPDATE runs SET state = 'PAUSED', outcome = NULL, updated_at = ? WHERE run_id = ?").run(Date.now(), runId); }
      catch { /* pauseReason already latched */ } finally { db?.close(); }
    }
  }
}

function loadCheckedRun(store: SqliteStateStore, state: BerrycodeRuntimeState, runId: string): CheckedRunLoad {
  try {
    const sentinel = store.assertIntegritySentinel();
    if (!sentinel.ok) { transitionRunToPaused(store, state, runId, 'CONTROL_PLANE_TAMPERED', { detail: sentinel.detail }); return { ok: false, detail: sentinel.detail }; }
    return { ok: true, data: store.runInShortTx((tx) => ({ run: tx.getRun(runId), requirements: tx.listRequirements(runId), units: tx.listUnits(runId), oracles: tx.listOracles(runId) })) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof ControlPlaneTamperedError || (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED') transitionRunToPaused(store, state, runId, 'CONTROL_PLANE_TAMPERED', { detail });
    return { ok: false, detail };
  }
}

export function checkGoalCompletePreExecute(exec: DshToolExecution, state: BerrycodeRuntimeState): DshPreExecuteDecision {
  try {
    if (exec?.name !== 'update_goal' || exec.arguments?.action !== 'complete' || state.ablated) return undefined;
    const rawSessionId = exec.sessionId ?? dshAgentSessionId(exec.agent) ?? exec.agent?.id;
    if (!rawSessionId) return undefined;
    const binding = state.sessionToRun.get(state.resolveRootSession(rawSessionId));
    const store = binding && binding.tier > 1 ? state.stores.get(binding.workspaceRoot) : undefined;
    if (!binding || binding.tier <= 1 || !store) return undefined;
    const checked = loadCheckedRun(store, state, binding.runId);
    if (!checked.ok) return { kind: 'deny', reason: `CONTROL_PLANE_TAMPERED: ${checked.detail}`, info: { name: 'BerrycodeStopGateError', code: 'CONTROL_PLANE_TAMPERED', runId: binding.runId, detail: checked.detail } };
    const { run } = checked.data;
    if (!run || (run.state === 'IDLE' && run.outcome === 'completed')) return undefined;
    const code: BerryErrorCode = run.tier >= 3 ? 'ULTRACODE_ASSESSMENT_REQUIRED' : 'GUARD_BLOCKED';
    const inv = computeInvariants(buildSnapshot({ ...checked.data, run }));
    const gapSuffix = inv.uncoveredReqIds.length > 0 ? `（未覆盖需求：${inv.uncoveredReqIds.join(', ')}）` : '';
    const reason = `${code}: Run ${run.runId} (state=${run.state}) 尚未通过 berry_step(close) 闭合五大不变量${gapSuffix}`;
    return { kind: 'deny', reason, info: { name: 'BerrycodeStopGateError', code, reason, runId: run.runId, state: run.state } };
  } catch { return undefined; }
}

export function attachStopGateBridge(ctx: DshContext, state: BerrycodeRuntimeState): () => void {
  const tamperNotified = new Set<string>();
  const offCleared = state.onRunCleared((rid) => { tamperNotified.delete(rid); });
  const offPre = ctx.on('tools/pre-execute', (exec, next) => checkGoalCompletePreExecute(exec, state) ?? next?.(), { prepend: true });
  const offStop = ctx.on('agent/turn-stopping', async (raw: DshAgentEventArg) => {
    try {
      const agent = unwrapDshAgent(raw);
      if (state.ablated || !agent || Boolean(dshAgentParentId(agent) || agent.session?.header?.origin === 'subagent' || (agent.session?.header?.delegationDepth ?? 0) > 0)) return;
      const sid = dshAgentSessionId(agent);
      const binding = sid ? state.sessionToRun.get(sid) : undefined;
      const store = binding && binding.tier > 1 ? state.stores.get(binding.workspaceRoot) : undefined;
      if (!binding || binding.tier <= 1 || !store) return;

      const pauseReason = state.pauseReasons.get(binding.runId);
      if (pauseReason !== 'CONTROL_PLANE_TAMPERED') tamperNotified.delete(binding.runId);
      if (pauseReason && (pauseReason !== 'CONTROL_PLANE_TAMPERED' || tamperNotified.has(binding.runId))) { state.turnStopInterventions.delete(binding.runId); return; }

      const checked = loadCheckedRun(store, state, binding.runId);
      if (!checked.ok) {
        state.turnStopInterventions.delete(binding.runId);
        if (state.pauseReasons.get(binding.runId) === 'CONTROL_PLANE_TAMPERED' && !tamperNotified.has(binding.runId)) {
          tamperNotified.add(binding.runId);
          await deliverStopNotice(agent, `[BERRYCODE CONTROL_PLANE_TAMPERED] Run ${binding.runId} forced into PAUSED (${checked.detail}). Human inspection required.`);
        }
        return;
      }
      const { run } = checked.data;
      if (!run) return;
      if (run.state === 'IDLE' || run.state === 'PAUSED') { state.turnStopInterventions.delete(run.runId); return; }

      const count = (state.turnStopInterventions.get(run.runId) ?? 0) + 1;
      state.turnStopInterventions.set(run.runId, count);
      const inv = computeInvariants(buildSnapshot({ ...checked.data, run }));
      const gapHint = inv.uncoveredReqIds.length > 0 ? ` Uncovered requirements: ${inv.uncoveredReqIds.join(', ')}.` : '';
      if (count < MAX_STOP_INTERVENTIONS) {
        await deliverStopNotice(agent, `[BERRYCODE STOP_GATE ${count}/${MAX_STOP_INTERVENTIONS}] Run ${run.runId} is still in ${run.state}.${gapHint} Finish remaining work and close via berry_step(close) before stopping.`);
        return;
      }
      transitionRunToPaused(store, state, run.runId, 'UNCLOSED_RUN_STALL', { interventions: count, previousState: run.state });
      await deliverStopNotice(agent, `[BERRYCODE UNCLOSED_RUN_STALL] Run ${run.runId} forced into PAUSED after ${count}/${MAX_STOP_INTERVENTIONS} unclosed turn-stop attempts (was ${run.state}).${gapHint} Human action required: run /berry status, /berry resume, or /berry abort.`);
    } catch { /* zero-throw contract */ }
  });
  return () => {
    tamperNotified.clear();
    for (const fn of [offCleared, offPre, offStop]) if (typeof fn === 'function') { try { fn(); } catch { /* ignore */ } }
  };
}
