/**
 * Layer 2 DSH Cordis 插件入口（dsh-berrycode 自包含 Bundle 主模块）。
 * 契约依据：docs/ARCHITECTURE.md §2 & §6.1–§6.2、.agents/plans/dsh-host/design.md §1 & §3–§4。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  CLAIM_UNIT_PREWARM_MAX_BYTES,
  capsuleBytes,
  createRunPinnedConfig,
  getRunPinnedConfig,
  globMatches,
  transitionRun,
  truncateUtf8,
  type PrewarmContextPack,
} from '@berrycode/core';
import {
  ContextPrewarmerEngine,
  ControlPlaneTamperedError,
  exportFlightReport,
  GitWorkspaceEngine,
  listDirtyPaths,
  recoverCrashNonDestructively,
  runDiffGuard,
  runNativeAnalyzers,
  type SqliteStateStore,
} from '@berrycode/engines';
import { attachFirewallPostExecBridge, settleBackgroundJobs } from './bridges/firewall-post-exec.js';
import { recordRootAgentBinding } from './bridges/firewall-helpers.js';
import { attachFsIntentGuardBridge } from './bridges/fs-intent-guard.js';
import {
  clearRunGoalRef,
  disarmOwnedGoalForPlanning,
  dispatchFreshSubagent,
  ensureRunGoalDriver,
  releaseRunGoal,
} from './bridges/goal-subagent.js';
import { acquireRetainedState, attachHmrRetainer, stateSlot } from './bridges/hmr-retainer.js';
import { attachPreStepGateBridge } from './bridges/pre-step-gate.js';
import { attachViolationContextBridge } from './bridges/violation-context.js';
import { attachPromptContextBridge } from './bridges/prompt-context.js';
import { attachStopGateBridge } from './bridges/stop-gate.js';
import { attachToolSurfaceRestrictBridge } from './bridges/tool-surface-restrict.js';
import {
  runHostAssessmentWorkflow,
  runHostPreflightWorkflow,
  type WorkflowGateDeps,
} from './bridges/workflow-assess-gate.js';
import type { AssessCheckpoint } from './bridges/workflow-templates.js';
import {
  attachSessionEventMeter,
  mountBundledSkills,
  probeSubagentsService,
  probeToolForAgent,
  readContextPressure,
  resolveAgentService,
  type RunUsageSnapshot,
  type SessionEventMeter,
} from './capabilities.js';
import { acceptNativeClarification, acceptTextClarification, isApprovedClarificationCard } from './tiered-clarification.js';
import {
  executeBerryCommand,
  parseBerryCommand,
  registerBerryCommands,
  type CommandHostHooks,
} from './commands.js';
import {
  disposeDsh,
  dshAgentSessionId,
  type DshAgent,
  type DshContext,
  type DshDisposable,
  type DshJobsService,
  type DshPluginConfig,
  type DshServiceMap,
  type DshSessionEvent,
} from './dsh-types.js';
import { attachSessionProjection, emitProjectionUpdate } from './projection.js';
import {
  BerrycodeServiceImpl,
  buildRunSnapshot,
  type BerrycodeRuntimeState,
} from './service.js';
import { buildHostGitDiff, registerBerryTools } from './tools.js';
import { fenceUntrusted } from './untrusted-fence.js';

export const name = 'dsh-berrycode';
export const inject = ['agents', 'tools'] as const;
export const provide = ['berrycode'] as const;

function clarificationRunForSession(state: BerrycodeRuntimeState, sessionId: string) {
  if (state.ablated || state.resolveRootSession(sessionId) !== sessionId) return null;
  const binding = state.sessionToRun.get(sessionId);
  if (!binding || binding.tier < 2) return null;
  const store = state.stores.get(binding.workspaceRoot);
  const run = store?.runInShortTx((tx) => tx.getRun(binding.runId));
  return store && run ? { store, run } : null;
}

function attachClarificationAskGuard(ctx: DshContext, state: BerrycodeRuntimeState) {
  const eventOptions = { prepend: true, global: true };
  return ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name !== 'ask_user_question' && exec.name !== 'mcp__hapi__ask_user_question') return next?.();
    const sessionId = exec.sessionId ?? dshAgentSessionId(exec.agent);
    if (!sessionId || state.ablated) return next?.();
    const binding = state.sessionToRun.get(state.resolveRootSession(sessionId));
    if (!binding || binding.tier < 2) return next?.();
    try {
      const rc = clarificationRunForSession(state, sessionId);
      if (rc && rc.run.state !== 'SCOPING') return next?.();
      if (rc && exec.name === 'ask_user_question' && isApprovedClarificationCard(rc, sessionId, exec.arguments.questions)) {
        return next?.();
      }
    } catch {
      // Invalid or unavailable receipt state must not surface an unapproved question.
    }
    return { kind: 'deny' as const, reason: 'Only the current Berry clarification card can be used while planning' };
  }, eventOptions);
}

interface UsageBaseline {
  readonly tokens: number;
  readonly usd: number;
}

interface RetainedMeterEntry {
  tokens: number;
  usd: number | null;
  finalized: boolean;
}

interface RetainedMeterTotals {
  tokens: number;
  usd: number;
  hasPrice: boolean;
}

interface RetainedMeterState {
  readonly recordedByKey: Map<string, RetainedMeterEntry>;
  readonly runKeys: Map<string, Set<string>>;
  readonly runTotals: Map<string, RetainedMeterTotals>;
}

const USAGE_BASELINES_SYMBOL = Symbol.for('dsh-berrycode.usageBaselines');
const METER_DEDUP_SYMBOL = Symbol.for('dsh-berrycode.meterDedup');

function getRetainedUsageBaselines(state: BerrycodeRuntimeState): Map<string, UsageBaseline> {
  const rec = state as unknown as Record<symbol, Map<string, UsageBaseline> | undefined>;
  return (rec[USAGE_BASELINES_SYMBOL] ??= new Map<string, UsageBaseline>());
}

function getRetainedMeterState(state: BerrycodeRuntimeState): RetainedMeterState {
  const rec = state as unknown as Record<symbol, RetainedMeterState | undefined>;
  return (rec[METER_DEDUP_SYMBOL] ??= {
    recordedByKey: new Map(),
    runKeys: new Map(),
    runTotals: new Map(),
  });
}

function extractMeterDedupKey(ev: DshSessionEvent): string | null {
  const p = ev.payload ?? (ev as { readonly data?: Record<string, unknown> }).data;
  const sid = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : typeof p?.sessionId === 'string' ? p.sessionId : '';
  if (!sid) return null;
  const msg = p?.message && typeof p.message === 'object' ? (p.message as Record<string, unknown>) : undefined;
  const ex = ev as { readonly messageId?: unknown; readonly id?: unknown; readonly attemptId?: unknown };
  const cands = [p?.messageId, msg?.id, ex.messageId, p?.turnId, p?.id, ex.id, p?.attemptId, ex.attemptId];
  const did = cands.find((c): c is string => typeof c === 'string' && c.length > 0);
  return did ? `${sid}:${did}` : null;
}

function extractEventCostUsd(ev: DshSessionEvent): number | null {
  const p = ev.payload ?? (ev as { readonly data?: Record<string, unknown> }).data;
  return typeof p?.costUsd === 'number' && Number.isFinite(p.costUsd) && p.costUsd >= 0 ? p.costUsd : null;
}

function applyRetainedMeterDelta(
  retained: RetainedMeterState,
  localSeen: Map<string, number>,
  runId: string,
  deltaTokens: number,
  totals: RunUsageSnapshot,
  ev: DshSessionEvent,
): RunUsageSnapshot | null {
  const key = extractMeterDedupKey(ev);
  const evCost = extractEventCostUsd(ev);
  let addTokens = deltaTokens;
  let addUsd = evCost ?? 0;
  let priced = evCost !== null;
  if (key) {
    const nextEventTotal = (localSeen.get(key) ?? 0) + deltaTokens;
    localSeen.set(key, nextEventTotal);
    const prev = retained.recordedByKey.get(key);
    if (prev?.finalized) return null;
    addTokens = nextEventTotal - (prev?.tokens ?? 0);
    const nextUsd = evCost ?? prev?.usd ?? null;
    addUsd = nextUsd !== null ? nextUsd - (prev?.usd ?? 0) : 0;
    priced = nextUsd !== null;
    retained.recordedByKey.set(key, { tokens: nextEventTotal, usd: nextUsd, finalized: ev.type === 'assistant/message' });
    const rk = retained.runKeys.get(runId) ?? new Set<string>();
    rk.add(key);
    retained.runKeys.set(runId, rk);
  }
  const rt = retained.runTotals.get(runId) ?? { tokens: 0, usd: 0, hasPrice: false };
  rt.tokens += addTokens;
  if (priced) {
    rt.usd += addUsd;
    rt.hasPrice = true;
  }
  retained.runTotals.set(runId, rt);
  return {
    ...totals,
    totalTokens: rt.tokens,
    costUsd: rt.hasPrice ? rt.usd : totals.costUsd,
    pricingUnavailable: rt.hasPrice ? false : totals.pricingUnavailable,
  };
}

interface HostRuntimeHelpers {
  readonly ctx: DshContext;
  readonly config: DshPluginConfig;
  readonly state: BerrycodeRuntimeState;
  readonly service: BerrycodeServiceImpl;
  readonly gitEngine: GitWorkspaceEngine;
  readonly pendingBoots: Map<string, Promise<unknown>>;
  readonly usageBaselines: Map<string, UsageBaseline>;
  readonly resolveAgent: (cmdAgent: DshAgent | undefined, sessionId: string) => DshAgent | undefined;
  readonly emitProj: (sid: string) => void;
  readonly getCommandHooks: () => CommandHostHooks | undefined;
}

/** A `job/settled` event is only trusted for the run bound to its (root) session; unknown or foreign jobIds are ignored. */
export async function handleJobSettledEvent(h: HostRuntimeHelpers, event: DshSessionEvent): Promise<void> {
  const jid = event.jobId ?? (typeof event.payload?.jobId === 'string' ? event.payload.jobId : '');
  const tok = typeof event.payload?.token === 'string' ? event.payload.token : '';
  const keys = [
    ...(jid ? [jid, `bg:${jid}`, `pty:${jid}`] : []),
    ...(tok ? [`bg:${tok}`, `pty:${tok}`] : []),
  ];
  if (keys.length === 0) return;
  // V2-R4 item 4: scope to the emitting run. Without a binding only workspace-level writers may settle; another run's
  // writer / snapshot is never touched from this event.
  const sid = event.sessionId;
  const root = sid ? h.state.resolveRootSession(sid) : undefined;
  const runId = root ? (h.state.sessionToRun.get(root)?.runId ?? null) : null;
  await settleBackgroundJobs({ state: h.state, service: h.service, gitEngine: h.gitEngine, ctx: h.ctx }, keys, { runId });
}

function handleUserMessageBoot(
  h: HostRuntimeHelpers,
  first: unknown,
  ev: DshSessionEvent,
): void {
  if (h.state.ablated) return;
  const sess = first as
    | { readonly id?: string; readonly header?: { readonly cwd?: string } }
    | undefined;
  const content = ev.payload?.content as
    | readonly { readonly type?: string; readonly text?: string }[]
    | undefined;
  const text = (content ?? [])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (
    !sess?.id ||
    !/^\/(?:berry|ultracode|superctx)(?:\s|$)/i.test(text) ||
    h.state.sessionToRun.has(h.state.resolveRootSession(sess.id))
  ) {
    return;
  }
  if (parseBerryCommand(text).kind !== 'start') return;
  const agent = h.resolveAgent(undefined, sess.id);
  const workspaceRoot =
    resolveAgentService<DshServiceMap['workingDirectory']>(h.ctx, 'workingDirectory', agent)?.get?.(sess) ??
    sess.header?.cwd ??
    agent?.workspaceRoot ??
    agent?.cwd ??
    process.cwd();
  const hooks = h.getCommandHooks();
  const boot = executeBerryCommand(
    text,
    { sessionId: sess.id, workspaceRoot, ...(agent ? { agent } : {}) },
    { state: h.state, service: h.service, config: h.config, ...(hooks ? { hooks } : {}) },
  )
    .then(() => {
      recordRootAgentBinding(h.state, agent, sess.id);
    })
    .finally(() => {
      h.pendingBoots.delete(sess.id!);
    });
  h.pendingBoots.set(sess.id, boot);
}

function checkContextPressureAsync(
  h: HostRuntimeHelpers,
  runId: string,
  sessionId: string,
  workspaceRoot: string,
): void {
  const threshold = h.config.contextPressureHandoffPct ?? 0.7;
  const ag = h.resolveAgent(undefined, sessionId);
  const store = h.state.stores.get(workspaceRoot);
  if (!ag?.session || !store) return;
  void readContextPressure(h.ctx, ag, ag.session).then((p) => {
    const ratio =
      typeof p === 'number'
        ? p
        : typeof (p as { ratio?: unknown } | null)?.ratio === 'number'
          ? Number((p as { ratio: number }).ratio)
          : 0;
    recordContextPressureHandoff(h.state, store, runId, ratio, threshold);
  });
}

/**
 * Writes the context-pressure handoff checkpoint at most once per run per compaction epoch.
 * The latch is cleared on `compaction/end` and when the run is cleared. Returns true when a checkpoint was written.
 */
export function recordContextPressureHandoff(
  state: BerrycodeRuntimeState,
  store: Pick<SqliteStateStore, 'runInShortTx'>,
  runId: string,
  ratio: number,
  threshold: number,
): boolean {
  if (ratio < threshold || state.contextPressureLatched.has(runId)) return false;
  try {
    store.runInShortTx((tx) => {
      tx.appendEvent(runId, 'checkpoint', JSON.stringify({ kind: 'context_pressure_handoff', ratio, threshold }));
    });
  } catch {
    return false;
  }
  state.contextPressureLatched.add(runId);
  return true;
}

function handleUsageUpdatedEvent(
  h: HostRuntimeHelpers,
  runId: string,
  totals: RunUsageSnapshot,
): void {
  const entry = [...h.state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
  const store = entry ? h.state.stores.get(entry[1].workspaceRoot) : undefined;
  if (!entry || !store) return;

  try {
    let base = h.usageBaselines.get(runId);
    if (!base) {
      const cur = store.runInShortTx((tx) => tx.getRun(runId));
      if (!cur) return;
      base = { tokens: cur.spentTokens, usd: cur.spentUsd };
      h.usageBaselines.set(runId, base);
    }
    const spentTokens = base.tokens + totals.totalTokens;
    const spentUsd = base.usd + (totals.costUsd ?? 0);
    store.updateRunFields(runId, { spentTokens, spentUsd });

    const paused = store.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      if (!run || run.state === 'IDLE' || run.state === 'PAUSED') return false;
      const elapsedHours = Math.max(0, (Date.now() - run.startedAt) / 3_600_000);
      const overUsd = run.maxBudgetUsd !== null && spentUsd >= run.maxBudgetUsd;
      const overHours = run.maxHours !== null && elapsedHours >= run.maxHours;
      if (!overUsd && !overHours) return false;
      const ev =
        run.state === 'SCOPING'
          ? ({ type: 'pause_scoping', reason: 'BUDGET_EXCEEDED' } as const)
          : run.state === 'VERIFYING'
            ? ({ type: 'breaker_or_redline', reason: 'BUDGET_EXCEEDED' } as const)
            : ({ type: 'pause_or_stop', reason: 'BUDGET_EXCEEDED' } as const);
      const snap = buildRunSnapshot(
        run,
        tx.listRequirements(runId),
        tx.listUnits(runId),
        tx.listOracles(runId),
        {
          maxRemediationRounds: h.config.maxRemediationRounds ?? 3,
          budget: {
            maxUsd: run.maxBudgetUsd,
            spentUsd,
            maxTokens: null,
            spentTokens,
            maxHours: run.maxHours,
            elapsedHours,
          },
          invariantEvidence: { attestationOk: false },
        },
      );
      const tr = transitionRun(snap, ev);
      if (!tr.ok) return false;
      h.state.pauseReasons.set(runId, 'BUDGET_EXCEEDED');
      tx.updateRunState(runId, tr.to, tr.outcome);
      tx.appendEvent(
        runId,
        'transition',
        JSON.stringify({
          event: tr.event,
          from: tr.from,
          to: tr.to,
          reason: 'BUDGET_EXCEEDED',
          pauseReason: 'BUDGET_EXCEEDED',
          spentUsd,
          elapsedHours,
        }),
      );
      return true;
    });

    if (paused) {
      try {
        store.updateRunFields(runId, { pauseReason: 'BUDGET_EXCEEDED' });
      } catch {
        /* ignore */
      }
      h.state.notifyRunPaused(runId, 'BUDGET_EXCEEDED');
      h.emitProj(entry[0]);
    } else {
      checkContextPressureAsync(h, runId, entry[0], entry[1].workspaceRoot);
    }
  } catch (err) {
    const isTamper =
      err instanceof ControlPlaneTamperedError ||
      (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
    if (isTamper) {
      h.state.pauseReasons.set(runId, 'CONTROL_PLANE_TAMPERED');
    }
  }
}

function buildAgentSessionMaps(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
  sub: NonNullable<ReturnType<typeof probeSubagentsService>>,
  resolved: DshAgent | undefined,
): { readonly agentToSess: Map<string, string>; readonly sessToAgent: Map<string, string> } {
  const agentsSvc = ctx.get?.('agents') ?? ctx.agents;
  const agentToSess = new Map<string, string>(state.childAgentToSession);
  const sessToAgent = new Map<string, string>();
  for (const [aid, sid] of agentToSess) sessToAgent.set(sid, aid);

  const knownAgents = [
    ...(agentsSvc?.list?.() ?? []),
    ...(sub.list?.(resolved?.id) ?? []),
    ...(resolved?.id ? (sub.list?.() ?? []) : []),
  ];
  for (const a of knownAgents) {
    const sid = dshAgentSessionId(a);
    if (a?.id && sid) {
      agentToSess.set(a.id, sid);
      sessToAgent.set(sid, a.id);
    }
  }
  return { agentToSess, sessToAgent };
}

function collectSubagentCancelTargets(
  ctx: DshContext,
  descKeys: readonly string[],
  agentToSess: Map<string, string>,
  sessToAgent: Map<string, string>,
  resolvedId: string | undefined,
): Map<string, Set<string>> {
  const agentsSvc = ctx.get?.('agents') ?? ctx.agents;
  const targets = new Map<string, Set<string>>();
  for (const k of descKeys) {
    const unknownKey = !agentToSess.has(k) && !sessToAgent.has(k);
    const byId = unknownKey ? agentsSvc?.get?.(k) : undefined;
    const bySess = unknownKey && !byId ? agentsSvc?.bySession?.(k) : undefined;
    const aid = agentToSess.has(k) ? k : (sessToAgent.get(k) ?? byId?.id ?? bySess?.id ?? k);
    if (!aid || aid === resolvedId) continue;
    const keys = targets.get(aid) ?? new Set<string>();
    keys.add(aid);
    keys.add(k);
    const paired = agentToSess.get(aid) ?? dshAgentSessionId(byId) ?? dshAgentSessionId(bySess);
    if (paired) keys.add(paired);
    targets.set(aid, keys);
  }
  return targets;
}

async function cancelDescendantSubagents(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
  rootSession: string,
  resolved: DshAgent | undefined,
): Promise<number> {
  const sub = probeSubagentsService(ctx, resolved);
  if (!sub?.cancel) return 0;
  const descKeys = [...state.childToRootSession.keys()].filter(
    (k) => k !== rootSession && state.resolveRootSession(k) === rootSession,
  );
  const { agentToSess, sessToAgent } = buildAgentSessionMaps(ctx, state, sub, resolved);
  const targets = collectSubagentCancelTargets(ctx, descKeys, agentToSess, sessToAgent, resolved?.id);

  let cancelled = 0;
  for (const [aid, keys] of targets) {
    try {
      await sub.cancel(aid, 'superseded_by_amendment');
      cancelled += 1;
      state.childAgentToSession.delete(aid);
      for (const k of keys) {
        if (k !== rootSession) {
          state.childToRootSession.delete(k);
          state.childPolicies.delete(k);
        }
      }
    } catch {
      /* keep live guard entries */
    }
  }
  for (const k of descKeys) {
    if (state.childToRootSession.has(k) && state.resolveRootSession(k) !== rootSession) {
      state.childToRootSession.set(k, rootSession);
    }
  }
  return cancelled;
}

async function handleReviewCommand(runId: string | null, workspaceRoot: string): Promise<string> {
  const isGit = existsSync(join(workspaceRoot, '.git'));
  const dirty = isGit ? await listDirtyPaths(workspaceRoot) : [];
  const diffText = isGit ? await buildHostGitDiff(workspaceRoot, dirty) : '';
  const changedPaths = dirty
    .filter((d) => d.status !== '!' && d.status !== 'R_ORIG')
    .map((d) => d.path);
  const dg = runDiffGuard({ repoRoot: workspaceRoot, changedPaths, diffText });
  const na = await runNativeAnalyzers(workspaceRoot, changedPaths);
  const findings = [
    ...dg.findings.map((f) => ({
      source: 'diff-guard',
      ruleId: f.ruleId,
      severity: f.severity,
      path: f.path,
      ...(f.line !== undefined ? { line: f.line } : {}),
      message: f.message,
    })),
    ...na.findings.map((f) => ({
      source: f.analyzer,
      severity: f.severity,
      path: f.path,
      ...(f.line !== undefined ? { line: f.line } : {}),
      message: f.message,
    })),
  ];
  return JSON.stringify({
    ok: dg.ok && na.ok,
    runId,
    changedPaths,
    analyzersRun: na.analyzersRun,
    diffGuardOk: dg.ok,
    nativeAnalyzersOk: na.ok,
    findings,
  });
}

function computeManagedRecoveryPaths(
  globs: readonly string[],
  dirty: readonly { readonly status: string; readonly path: string }[],
): string[] {
  const normGlobs = globs.map((g) => g.replace(/^(?:\.\/)+/, ''));
  const literalPaths = normGlobs.filter((g) => !/[*?[\]{}]/.test(g));
  const matchedDirty = dirty
    .filter((d) => d.status !== '!')
    .map((d) => d.path)
    .filter((p) => normGlobs.some((g) => globMatches(g, p)));
  return [...new Set([...literalPaths, ...matchedDirty])];
}

function formatResumeResult(
  plan: Awaited<ReturnType<typeof recoverCrashNonDestructively>> | null,
  a4: Awaited<ReturnType<typeof runHostAssessmentWorkflow>> | null,
): string {
  return JSON.stringify({
    briefing: plan?.briefing ?? null,
    ...(plan?.deletedPaths ? { deletedPaths: plan.deletedPaths } : {}),
    ...(a4
      ? {
          assessment: {
            ok: a4.ok,
            verdict: a4.verdict,
            mode: a4.mode,
            ...(a4.ok ? {} : { errorCode: a4.errorCode }),
          },
        }
      : {}),
  });
}

async function handleResumeCommand(
  h: HostRuntimeHelpers,
  meter: SessionEventMeter,
  gateDeps: WorkflowGateDeps,
  args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  },
): Promise<string> {
  const { runId, workspaceRoot, sessionId, agent } = args;
  meter.resetRun(runId);
  h.usageBaselines.delete(runId);
  const store = h.state.stores.get(workspaceRoot);
  const snap = store?.runInShortTx((tx) => ({ run: tx.getRun(runId), units: tx.listUnits(runId) }));
  const activeUnit = snap?.run?.activeUnitId
    ? snap.units.find((u) => u.unitId === snap.run!.activeUnitId)
    : undefined;
  const isGit = existsSync(join(workspaceRoot, '.git'));
  const dirty = isGit ? await listDirtyPaths(workspaceRoot) : [];
  const managedPaths = computeManagedRecoveryPaths(activeUnit?.allowedWriteGlobs ?? [], dirty);
  const lastEventsSummary = (store?.listEvents(runId) ?? [])
    .slice(-6)
    .map((e) => `${e.kind}: ${e.payloadJson.slice(0, 120)}`);
  const plan = isGit
    ? await recoverCrashNonDestructively({
        repoRoot: workspaceRoot,
        runId,
        state: snap?.run?.state ?? 'EXECUTING',
        activeUnitId: snap?.run?.activeUnitId ?? null,
        managedPaths,
        ...(h.state.runWipBaselines.has(runId)
          ? { preRunWipPaths: h.state.runWipBaselines.get(runId)! }
          : {}),
        pendingIntegrationTreeSha: snap?.run?.pendingIntegrationTreeSha ?? null,
        lastEventsSummary,
      })
    : null;
  if (plan?.degraded) {
    return JSON.stringify({
      degraded: true,
      error:
        'INFRA_UNHEALTHY: crash snapshot failed; refusing to resume with unrecovered dirty state. ' +
        'Retry after clearing the git lock or opt into manual recovery.',
      briefing: plan.briefing,
    });
  }
  if (!h.state.reuseCatalogs.has(runId) && store) {
    const c = new ContextPrewarmerEngine({ store, workspaceRoot }).compileSliceReuseCatalog(runId);
    if (c) h.state.reuseCatalogs.set(runId, c);
  }
  const resolved = h.resolveAgent(agent, sessionId);
  const catalog = h.state.reuseCatalogs.get(runId);
  const a4 =
    snap?.run && snap.run.tier >= 3
      ? await runHostAssessmentWorkflow(h.ctx, gateDeps, {
          runId,
          workspaceRoot,
          checkpoint: 'recovery',
          ...(resolved ? { agent: resolved } : {}),
          ...(plan ? { recoveryDrift: plan.restoredPaths.length > 0 } : {}),
          ...(catalog ? { reuseCatalog: catalog } : {}),
        })
      : null;
  h.emitProj(sessionId);
  return formatResumeResult(plan, a4);
}

/** StartRunHooks step shared by every tier: snapshot pre-existing dirty paths so they are not blamed on the run. */
export async function recordRunWipBaseline(state: BerrycodeRuntimeState, runId: string, sessionId: string): Promise<void> {
  const ws = state.sessionToRun.get(sessionId)?.workspaceRoot;
  if (!ws || !existsSync(join(ws, '.git'))) return;
  const wip = (await listDirtyPaths(ws))
    .filter((d) => d.status !== '!')
    .map((d) => d.path);
  state.runWipBaselines.set(runId, wip);
}

export const CLAIM_UNIT_CO_CHANGE_PREFIX = 'Co-change: ';

/**
 * V2-R02: render the `claim_unit` prewarm text and fit the FINAL joined string (co-change prefix and separators
 * included) to `maxBytes` UTF-8 bytes. Priority when over budget: drop co-change hints tail-first, then drop the
 * trailing sections, and only then hard-truncate the L1 catalog (never splitting a multibyte character).
 */
export function formatClaimUnitPrewarm(
  pack: PrewarmContextPack,
  maxBytes: number = CLAIM_UNIT_PREWARM_MAX_BYTES,
): string | null {
  if (maxBytes <= 0) return null;
  const join = (hints: readonly string[], withExports: boolean): string =>
    [
      pack.reuseCatalog,
      withExports ? pack.neighborExports : '',
      hints.length > 0 ? `${CLAIM_UNIT_CO_CHANGE_PREFIX}${hints.join(', ')}` : '',
    ]
      .filter((s) => s.trim().length > 0)
      .join('\n');
  let hints = [...pack.coChangeHints];
  let text = join(hints, true);
  while (capsuleBytes(text) > maxBytes && hints.length > 0) {
    hints.pop();
    text = join(hints, true);
  }
  if (capsuleBytes(text) > maxBytes) text = join([], false);
  text = truncateUtf8(text, maxBytes);
  return text.trim().length > 0 ? text : null;
}

function buildCommandHooks(
  h: HostRuntimeHelpers,
  meter: SessionEventMeter,
  gateDeps: WorkflowGateDeps,
  releaseGoalForRun: (runId: string, agent: DshAgent | undefined, reason: string) => Promise<void>,
): CommandHostHooks {
  const finishRun = async (
    runId: string,
    sessionId: string,
    agent: DshAgent | undefined,
    reason: string,
  ): Promise<void> => {
    meter.resetRun(runId);
    h.usageBaselines.delete(runId);
    await releaseGoalForRun(runId, h.resolveAgent(agent, sessionId), reason);
    clearRunGoalRef(runId, h.state);
    h.emitProj(sessionId);
  };

  return {
    onStartRun: async ({ runId, sessionId }) => {
      await recordRunWipBaseline(h.state, runId, sessionId);
      const ag = h.resolveAgent(undefined, sessionId);
      if (ag) recordRootAgentBinding(h.state, ag, sessionId);
      h.emitProj(sessionId);
    },
    onPause: async ({ runId, sessionId, agent }) => {
      const resolved = h.resolveAgent(agent, sessionId);
      recordRootAgentBinding(h.state, resolved, sessionId);
      await releaseGoalForRun(runId, resolved, 'HUMAN_PAUSE');
      h.emitProj(sessionId);
    },
    onAssess: async ({ runId, workspaceRoot, sessionId, agent }) => {
      const resolved = h.resolveAgent(agent, sessionId);
      recordRootAgentBinding(h.state, resolved, sessionId);
      const catalog = h.state.reuseCatalogs.get(runId);
      const res = await runHostAssessmentWorkflow(h.ctx, gateDeps, {
        runId,
        workspaceRoot,
        checkpoint: 'manual',
        ...(resolved ? { agent: resolved } : {}),
        ...(catalog ? { reuseCatalog: catalog } : {}),
      });
      h.emitProj(sessionId);
      return res.ok
        ? `评估完成 (${res.verdict})`
        : `评估未通过 (${res.errorCode ?? 'FAILED'}): ${res.detail ?? ''}`;
    },
    onReview: ({ runId, workspaceRoot }) => handleReviewCommand(runId, workspaceRoot),
    onResume: (args) => {
      recordRootAgentBinding(h.state, args.agent, args.sessionId);
      return handleResumeCommand(h, meter, gateDeps, args);
    },
    onCancel: ({ runId, sessionId, agent }) => finishRun(runId, sessionId, agent, 'cancelled'),
    onAbort: ({ runId, sessionId, agent }) => finishRun(runId, sessionId, agent, 'aborted'),
    onExport: async ({ runId, workspaceRoot, format }) => {
      const store = h.state.stores.get(workspaceRoot);
      if (!store) return '无活跃存储实例';
      const dshHome = h.config.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
      const out = exportFlightReport({
        store,
        runId,
        exportDir: join(dshHome, 'berrycode', 'exports'),
        ...(format === 'curia' ? { writeCuriaDir: join(workspaceRoot, '.agents') } : {}),
      });
      if (format === 'curia') return out.curiaReportPath ?? out.mdPath;
      return format === 'json' ? out.jsonPath : out.mdPath;
    },
  };
}

/**
 * Cancels in-flight background writers for a run. V2-R01: the jobs service is resolved through
 * `resolveAgentService` for the run's root agent, because Desktop presets isolate services per agent.
 */
/** Upper bound on one `jobs.cancel` call; a job service that never answers must not hang pause/abort. */
const CANCEL_JOB_TIMEOUT_MS = 2_000;

export async function cancelRunBackgroundWriters(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
  runId: string,
  resolveAgent: (agent: DshAgent | undefined, sessionId: string) => DshAgent | undefined,
): Promise<void> {
  const owner = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
  const ownerAgent = owner ? resolveAgent(undefined, owner[0]) : undefined;
  const jobsSvc = resolveAgentService<DshJobsService>(ctx, 'jobs', ownerAgent);
  const writers = state.activeBackgroundWriters.get(runId);
  const cancel = jobsSvc?.cancel;
  if (!cancel || !writers) return;
  for (const key of [...writers]) {
    if (!key.startsWith('bg:')) continue;
    // V2-R4 item 5: a failed / timed-out cancel leaves the writer and its snapshot registered; the job's own
    // job/settled event (or the run releaser) reconciles it later. Nothing is dropped here.
    try {
      await Promise.race([
        Promise.resolve().then(() => cancel.call(jobsSvc, key.slice(3), 'berrycode_run_paused_or_ended')),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('cancel timed out')), CANCEL_JOB_TIMEOUT_MS)),
      ]);
    } catch {
      /* ignore: fail closed, the registration stays */
    }
  }
}

const ABLATED_STATE_SYMBOL = Symbol.for('dsh-berrycode.ablatedState');

interface AblatedTrack {
  lastGen: object | undefined;
  manual: boolean | undefined;
  fallback: boolean;
}

function bindPinnedAblated(state: BerrycodeRuntimeState): void {
  const rec = state as unknown as Record<symbol, AblatedTrack | undefined>;
  if (rec[ABLATED_STATE_SYMBOL]) {
    void state.ablated;
    return;
  }
  const track: AblatedTrack = { lastGen: undefined, manual: undefined, fallback: state.ablated };
  rec[ABLATED_STATE_SYMBOL] = track;
  Object.defineProperty(state, 'ablated', {
    enumerable: true,
    configurable: true,
    get(): boolean {
      const pin = getRunPinnedConfig<DshPluginConfig>(state);
      if (pin) {
        const gen = pin.current();
        if (gen !== track.lastGen) {
          track.lastGen = gen;
          track.manual = undefined;
          if (gen.ablated !== undefined) track.fallback = gen.ablated;
        }
      }
      return track.manual !== undefined ? track.manual : track.fallback;
    },
    set(value: boolean) {
      const pin = getRunPinnedConfig<DshPluginConfig>(state);
      if (pin) track.lastGen = pin.current();
      track.manual = value;
      track.fallback = value;
    },
  });
  void state.ablated;
}

export function apply(ctx: DshContext, rawConfig: DshPluginConfig = {}): BerrycodeServiceImpl {
  const bucket = acquireRetainedState(name);
  const state = bucket.state;
  (ctx as unknown as Record<symbol, unknown>)[Symbol.for('dsh-berrycode.runtimeState')] = state;
  // V2-R6：配置按 Run 世代钉死。宿主按引用传入配置并在变更时重新 apply（HMR）；活 Run 期间到达的新配置先停放，
  // 直到当时的 Run 全部结束才生效——策略变更需要新的 Run。视图对既有读取方保持同一引用语义。
  const activeRunIds = () => [...state.sessionToRun.values()].map((b) => b.runId);
  const configPin = getRunPinnedConfig<DshPluginConfig>(state) ?? createRunPinnedConfig(state, rawConfig, activeRunIds);
  configPin.adopt(rawConfig);
  const config: DshPluginConfig = configPin.view;
  bindPinnedAblated(state);
  const service = new BerrycodeServiceImpl(state);
  if (typeof ctx.provide === 'function') {
    ctx.provide('berrycode', service);
  } else {
    (ctx as unknown as Record<string, unknown>).berrycode = service;
  }

  attachHmrRetainer(ctx, apply, bucket, name);
  const resolveAgent = (cmdAgent: DshAgent | undefined, sessionId: string): DshAgent | undefined => {
    const a = ctx.get?.('agents') ?? ctx.agents;
    return cmdAgent ?? a?.get?.(sessionId) ?? a?.bySession?.(sessionId);
  };
  const emitProj = (sid: string): void => {
    let summary: ReturnType<BerrycodeServiceImpl['getActiveRunSummary']>;
    try {
      summary = service.getActiveRunSummary(sid);
    } catch {
      return;
    }
    void emitProjectionUpdate(ctx, sid, summary, undefined, state, config);
  };
  const pendingBoots = new Map<string, Promise<unknown>>();
  const usageBaselines = getRetainedUsageBaselines(state);
  const retainedMeter = getRetainedMeterState(state);
  const localMeterSeen = new Map<string, number>();
  const gitEngine = stateSlot(
    state,
    'dsh-berrycode.gitEngine',
    () => new GitWorkspaceEngine(config.dshHome ? { dshHome: config.dshHome } : {}),
  );
  let sharedCommandHooks: CommandHostHooks | undefined;

  const helpers: HostRuntimeHelpers = {
    ctx,
    config,
    state,
    service,
    gitEngine,
    pendingBoots,
    usageBaselines,
    resolveAgent,
    emitProj,
    getCommandHooks: () => sharedCommandHooks,
  };

  const cancelActiveBgWriters = (runId: string): Promise<void> =>
    cancelRunBackgroundWriters(ctx, state, runId, resolveAgent);
  const releaseGoalForRun = async (
    runId: string,
    agent: DshAgent | undefined,
    reason: string,
  ): Promise<void> => {
    const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
    const resolved = agent ?? (entry ? resolveAgent(undefined, entry[0]) : undefined);
    await releaseRunGoal(ctx, resolved, runId, reason, state);
    await cancelActiveBgWriters(runId);
  };

  const disposers: DshDisposable[] = [];
  disposers.push(
    mountBundledSkills(ctx, {
      bundledSkillDir: fileURLToPath(new URL('../skills/', import.meta.url)),
    }),
  );

  const rawMeter = attachSessionEventMeter(ctx, {
    resolveRunId: (sid) => state.sessionToRun.get(state.resolveRootSession(sid))?.runId ?? null,
    resolveCostUsd: (_b, ev) =>
      typeof ev.payload?.costUsd === 'number' &&
      Number.isFinite(ev.payload.costUsd) &&
      ev.payload.costUsd >= 0
        ? ev.payload.costUsd
        : null,
    onUserMessage: (first, ev) => handleUserMessageBoot(helpers, first, ev),
    onJobSettled: (event) => handleJobSettledEvent(helpers, event),
    onTrustedClarificationResolved: (receipt) => {
      try {
        const rc = clarificationRunForSession(state, receipt.sessionId);
        if (rc) acceptNativeClarification(rc, receipt);
      } catch {
        // A conflicting, stale or unfenced native reply cannot advance clarification.
      }
    },
    onCompactionEnd: (runId) => {
      state.compactionReanchorRuns.add(runId);
      state.contextPressureLatched.delete(runId);
    },
    onUsageUpdated: (runId, deltaTokens, totals, ev) => {
      const merged = applyRetainedMeterDelta(retainedMeter, localMeterSeen, runId, deltaTokens, totals, ev);
      if (merged) handleUsageUpdatedEvent(helpers, runId, merged);
    },
  });
  const meter: SessionEventMeter = {
    getUsage: (runId) => {
      const base = rawMeter.getUsage(runId);
      const rt = retainedMeter.runTotals.get(runId);
      if (!rt) return base;
      return {
        ...base,
        totalTokens: rt.tokens,
        costUsd: rt.hasPrice ? rt.usd : base.costUsd,
        pricingUnavailable: rt.hasPrice ? false : base.pricingUnavailable,
      };
    },
    getReadOnlyToolCount: (agentId) => rawMeter.getReadOnlyToolCount(agentId),
    resetRun: (runId) => {
      retainedMeter.runTotals.delete(runId);
      const keys = retainedMeter.runKeys.get(runId);
      if (keys) {
        for (const k of keys) {
          retainedMeter.recordedByKey.delete(k);
          localMeterSeen.delete(k);
        }
        retainedMeter.runKeys.delete(runId);
      }
      rawMeter.resetRun(runId);
    },
    dispose: () => rawMeter.dispose(),
  };

  disposers.push(
    () => meter.dispose(),
    state.onRunCleared((rid) => {
      usageBaselines.delete(rid);
      meter.resetRun(rid);
      queueMicrotask(() => clearRunGoalRef(rid, state));
    }),
    state.onRunPaused((rid, reason) => {
      for (const [sid, b] of state.sessionToRun) {
        if (b.runId === rid) emitProj(sid);
      }
      return releaseGoalForRun(rid, undefined, reason);
    }),
  );

  disposers.push(attachPromptContextBridge(ctx, service, state, config));
  const violationCtx = attachViolationContextBridge(ctx);
  disposers.push(() => violationCtx.dispose());
  const firewall = attachFirewallPostExecBridge(ctx, {
    onReconciled: violationCtx.onReconciled,
    onHostToolSuccess: (exec) => {
      if (exec.name !== 'berry_plan' && exec.name !== 'berry_step') return;
      const sid = exec.sessionId ?? dshAgentSessionId(exec.agent) ?? exec.agent?.id;
      if (sid) emitProj(sid);
    },
    state,
    service,
    gitEngine,
    ...(config.dshHome ? { dshHome: config.dshHome } : {}),
    ...(config.allowPersistentPtyAsWriter !== undefined
      ? { allowPersistentPtyAsWriter: config.allowPersistentPtyAsWriter }
      : {}),
  });
  disposers.push(() => firewall.dispose());
  const toolRestrict = attachToolSurfaceRestrictBridge(ctx, state, config);
  disposers.push(() => toolRestrict.dispose());
  disposers.push(
    attachFsIntentGuardBridge(ctx, { state, ...(config.dshHome ? { dshHome: config.dshHome } : {}) }),
  );
  disposers.push(
    attachPreStepGateBridge(ctx, {
      state,
      service,
      config,
      getCommandHooks: () => sharedCommandHooks,
      pendingBoots,
      onClarificationReply: (reply) => {
        try {
          const rc = clarificationRunForSession(state, reply.sessionId);
          if (!rc || !acceptTextClarification(rc, reply)) return null;
          return '[BerryCode] The host recorded an authenticated clarification reply. Call berry_plan(record_clarification).';
        } catch {
          return null;
        }
      },
    }),
  );
  disposers.push(attachClarificationAskGuard(ctx, state));
  disposers.push(attachStopGateBridge(ctx, state));
  disposers.push(attachSessionProjection(ctx, service, state, config));

  const gateDeps: WorkflowGateDeps = {
    state,
    meter,
    config,
    ...(config.maxRemediationRounds !== undefined
      ? { maxRemediationRounds: config.maxRemediationRounds }
      : {}),
  };

  // W110：斜杠命令通道探测。直接在插件作用域裸读未 inject 的服务会抛错，因此用可选注入：
  // 真实 DSH 只有宿主挂载 webApp 才回调；回调内再 get 一次确认（兼容 mock 的无条件回调）。
  // 未观测到 webApp（ACP/headless，或探测不到）时保持自举入口可用。
  let hasWebApp: boolean | undefined;
  disposers.push(
    disposeDsh(
      ctx.inject(['webApp'], (subCtx) => {
        try {
          hasWebApp = subCtx.get?.('webApp') !== undefined;
        } catch {
          hasWebApp = true;
        }
      }),
    ),
  );

  disposers.push(
    registerBerryTools(ctx, service, state, {
      awaitPendingBoot: (sid) => pendingBoots.get(sid),
      canAskUser: (agent) => probeToolForAgent(ctx, 'ask_user_question', agent) !== undefined,
      config,
      commandDeps: () => ({ config, ...(sharedCommandHooks ? { hooks: sharedCommandHooks } : {}) }),
      // W110：斜杠命令通道检测——web/desktop（dsh-web-app）提供 webApp 服务，用户能打 /berry；
      // ACP/headless 没有该服务，模型只能靠 berry_plan(action=start) 自举。显式配置优先。
      bootstrapPlanTool: () =>
        config.bootstrapPlanTool === 'always'
          ? true
          : config.bootstrapPlanTool === 'never'
            ? false
            : hasWebApp !== true,
      runPreflightWorkflow: async ({ runId, workspaceRoot, agent }) => {
        const res = await runHostPreflightWorkflow(ctx, gateDeps, {
          runId,
          workspaceRoot,
          ...(agent ? { agent } : {}),
        });
        if (!res.ok) {
          return {
            ok: false,
            workflowId: res.workflowId,
            errorCode: res.errorCode,
            detail: res.detail,
          };
        }
        return {
          ok: true,
          workflowId: res.workflowId,
          blockingQuestions: res.blockingQuestions,
          codebaseSummary: res.codebaseSummary,
          autoResolvedDecisions: res.report.autoResolvedDecisions,
        };
      },
      runAssessmentWorkflow: async ({ runId, workspaceRoot, checkpoint, agent }) => {
        const catalog = state.reuseCatalogs.get(runId);
        const res = await runHostAssessmentWorkflow(ctx, gateDeps, {
          runId,
          workspaceRoot,
          checkpoint: checkpoint as AssessCheckpoint,
          ...(agent ? { agent } : {}),
          ...(catalog ? { reuseCatalog: catalog } : {}),
        });
        const sid = dshAgentSessionId(agent);
        if (sid) emitProj(sid);
        if (!res.ok) {
          return {
            ok: false,
            verdict: 'REMEDIATION_REQUIRED' as const,
            workflowId: res.workflowId,
            errorCode: res.errorCode,
            detail: res.detail,
          };
        }
        return {
          ok: true,
          verdict: res.verdict,
          workflowId: res.workflowId,
          paused: res.paused,
          ...(res.pauseReason ? { pauseReason: res.pauseReason } : {}),
          ...(res.remediationTasks ? { remediationTasks: res.remediationTasks } : {}),
          ...(res.remediationUnitIds ? { remediationUnitIds: res.remediationUnitIds } : {}),
        };
      },
      dispatchR2Subagent: async ({ runId, unitId, touchedPaths, failureSummary, agent }) => {
        const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
        const binding = entry?.[1];
        const store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
        const prewarmer =
          binding && store
            ? new ContextPrewarmerEngine({ store, workspaceRoot: binding.workspaceRoot })
            : undefined;
        const parentAgent = agent ?? (entry ? resolveAgent(undefined, entry[0]) : undefined);
        const safeUnit = unitId.replace(/[^\w.:-]/g, '').slice(0, 120);
        const res = await dispatchFreshSubagent(
          ctx,
          { state, config, ...(prewarmer ? { prewarmer } : {}) },
          {
            runId,
            unitId,
            phase: 'firefighting',
            touchedPaths,
            mechanical: false,
            prompt:
              `[R2 FIREFIGHTING] Unit ${safeUnit} failed; diagnose root cause cleanly.\n` +
              fenceUntrusted('test-build-output', failureSummary),
            ...(parentAgent ? { parentAgent } : {}),
            ...(binding ? { repoRoot: binding.workspaceRoot } : {}),
          },
        );
        return { dispatched: res.activation !== undefined, selection: res.route.selection };
      },
      onPlanLocked: async (run, agent) => {
        if (run.tier !== 3) return;
        await ensureRunGoalDriver(ctx, resolveAgent(agent, run.ownerSessionId), {
          runId: run.runId,
          objective: run.originalObjective,
          sessionId: run.ownerSessionId,
        });
      },
      onSliceRefined: (runId) => {
        const binding = [...state.sessionToRun.values()].find((b) => b.runId === runId);
        const store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
        if (binding && store) {
          const catalog = new ContextPrewarmerEngine({
            store,
            workspaceRoot: binding.workspaceRoot,
          }).compileSliceReuseCatalog(runId);
          state.reuseCatalogs.set(runId, catalog);
        }
      },
      onAmended: async ({ runId, workspaceRoot, affectedSlices, agent }) => {
        const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
        const agentSid = dshAgentSessionId(agent);
        const rootSession = entry?.[0] ?? (agentSid ? state.resolveRootSession(agentSid) : undefined);
        const resolved = agent ?? (rootSession ? resolveAgent(undefined, rootSession) : undefined);
        await disarmOwnedGoalForPlanning(ctx, resolved, runId);
        const cancelledSubagents = rootSession
          ? await cancelDescendantSubagents(ctx, state, rootSession, resolved)
          : 0;
        const catalog = state.reuseCatalogs.get(runId);
        const a3 =
          (entry?.[1].tier ?? 0) >= 3
            ? await runHostAssessmentWorkflow(ctx, gateDeps, {
                runId,
                workspaceRoot,
                checkpoint: 'amendment',
                affectedSlices,
                ...(resolved ? { agent: resolved } : {}),
                ...(catalog ? { reuseCatalog: catalog } : {}),
              })
            : undefined;
        if (rootSession) emitProj(rootSession);
        if (a3 && !a3.ok) {
          return {
            ok: false,
            cancelledSubagents,
            a3Verdict: a3.verdict,
            errorCode: a3.errorCode,
            detail: a3.detail,
          };
        }
        return { cancelledSubagents, ...(a3 ? { a3Verdict: a3.verdict } : {}) };
      },
      onUnitClaimed: async (runId, unitId, workspaceRoot, touchedPaths) => {
        const store = state.stores.get(workspaceRoot);
        if (!store) return null;
        const pack = await new ContextPrewarmerEngine({ store, workspaceRoot }).buildSubagentPack({
          repoRoot: workspaceRoot,
          runId,
          unitId,
          targetPaths: touchedPaths,
          maxBytes: CLAIM_UNIT_PREWARM_MAX_BYTES,
        });
        return formatClaimUnitPrewarm(pack);
      },
      onUnitVerified: (_runId, _unitId, workspaceRoot, changedPaths) => {
        const store = state.stores.get(workspaceRoot);
        if (store) {
          new ContextPrewarmerEngine({ store, workspaceRoot }).recordGreenExports(
            workspaceRoot,
            changedPaths ?? [],
          );
        }
      },
      onRunClosed: async (runId, agent) => {
        const entry = [...state.sessionToRun.entries()].find(([, b]) => b.runId === runId);
        const sid = entry?.[0] ?? dshAgentSessionId(agent);
        meter.resetRun(runId);
        usageBaselines.delete(runId);
        await releaseGoalForRun(runId, agent, 'completed');
        clearRunGoalRef(runId, state);
        if (sid) emitProj(sid);
      },
      ...(config.runAnalyzers !== undefined ? { runAnalyzers: config.runAnalyzers } : {}),
    }),
  );

  sharedCommandHooks = buildCommandHooks(helpers, meter, gateDeps, releaseGoalForRun);
  disposers.push(registerBerryCommands(ctx, service, state, config, sharedCommandHooks));

  ctx.effect?.(() => () => {
    for (const d of disposers.splice(0)) disposeDsh(d);
  });
  return service;
}

export * from './dsh-types.js';
export * from './capabilities.js';
export * from './service.js';
export * from './tools.js';
export * from './commands.js';
export * from './projection.js';
export * from './bridges/prompt-context.js';
export * from './bridges/hmr-retainer.js';
export * from './bridges/stop-gate.js';
export * from './bridges/firewall-post-exec.js';
export * from './bridges/tool-surface-restrict.js';
export * from './bridges/fs-intent-guard.js';
export * from './bridges/pre-step-gate.js';
export * from './bridges/violation-context.js';
export * from './bridges/workflow-templates.js';
export * from './bridges/workflow-assess-gate.js';
export * from './bridges/v2-assess-helpers.js';
export * from './bridges/goal-subagent.js';
export * from './v2-enforcement.js';
export * from './v2-tool-gates.js';
