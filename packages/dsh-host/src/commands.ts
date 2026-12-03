/**
 * Layer 2 单动词命令面（/berry 与 /ultracode）及 Cordis commands 服务注册。
 * 契约依据：docs/ARCHITECTURE.md §7.2 与 .agents/plans/dsh-host/design.md。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  computeRequirementProof,
  transitionRun,
  type BerryErrorCode,
  type PauseReason,
  type RunEvent,
  type RunRecord,
  type RunState,
  type TransitionResult,
} from '@berrycode/core';
import {
  canonWs,
  ControlPlaneTamperedError,
  execHardenedGit,
  GitWorkspaceEngine,
  listDirtyPaths,
  resolveExternalDbPath,
  runBerrySelftest,
  RunLockedError,
  SqliteStateStore,
  type RunFieldPatch,
} from '@berrycode/engines';
import {
  disposeDsh,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshPluginConfig,
  type DshServiceMap,
} from './dsh-types.js';
import { resolveAgentService } from './capabilities.js';
import {
  buildRunSnapshot,
  type BerrycodeRuntimeState,
  type BerrycodeServiceImpl,
  type SessionRunBinding,
} from './service.js';
import { fenceUntrusted } from './untrusted-fence.js';
import { applyPendingGitUndo, type PendingGitUndoOutcome } from './bridges/firewall-git-undo.js';
import { resetC5IfPositiveTransition } from './v2-tool-gates.js';

export interface StartRunHookArgs {
  readonly runId: string;
  readonly tier: 2 | 3;
  readonly objective: string;
  readonly sessionId: string;
  readonly agent?: DshAgent;
}

export type StartRunHook = (args: StartRunHookArgs) => Promise<void> | void;

export interface CommandHostHooks {
  readonly onAssess?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<string>;
  readonly onExport?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly format: 'md' | 'json' | 'curia';
  }) => Promise<string>;
  readonly onReview?: (args: {
    readonly runId: string | null;
    readonly workspaceRoot: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<string>;
  readonly onResume?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly sessionId: string;
    readonly mode: 'exec' | 'replan';
    readonly agent?: DshAgent;
  }) => Promise<string | void> | string | void;
  /** V2-R03 StartRunHooks: runs for every tier on a successful start (WIP baseline + projection). */
  readonly onStartRun?: StartRunHook;
  /** T3 only: goal driving, called after `onStartRun`. */
  readonly onStartUltracode?: (args: {
    readonly runId: string;
    readonly objective: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<void> | void;
  readonly onPause?: (args: {
    readonly runId: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<void> | void;
  readonly onCancel?: (args: {
    readonly runId: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<void> | void;
  readonly onAbort?: (args: {
    readonly runId: string;
    readonly sessionId: string;
    readonly agent?: DshAgent;
  }) => Promise<void> | void;
  readonly runSelftest?: typeof runBerrySelftest;
}

export interface CommandExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly pid?: number;
  readonly agent?: DshAgent;
}

export interface CommandDeps {
  readonly state: BerrycodeRuntimeState;
  readonly service: BerrycodeServiceImpl;
  readonly config?: DshPluginConfig;
  readonly hooks?: CommandHostHooks;
}

export interface CommandResult {
  readonly ok: boolean;
  readonly text: string;
  readonly code?: BerryErrorCode;
}

type SimpleVerb = 'status' | 'pause' | 'cancel' | 'abort' | 'selftest' | 'assess' | 'review' | 'help';

export type ParsedBerryCommand =
  | {
      readonly kind: 'start';
      readonly tier: 2 | 3;
      readonly objective: string;
      readonly budgetUsd: number | null;
      readonly hours: number | null;
    }
  | { readonly kind: 'amend'; readonly note: string }
  | { readonly kind: 'retire_debt'; readonly noteId: string }
  | { readonly kind: 'resume'; readonly mode: 'exec' | 'replan' }
  | { readonly kind: 'rollback'; readonly ref: string | null }
  | { readonly kind: 'export'; readonly format: 'md' | 'json' | 'curia' }
  | { readonly kind: 'ablate'; readonly mode: 'on' | 'off' | 'toggle' }
  | { readonly kind: 'invalid'; readonly detail: string }
  | { readonly kind: SimpleVerb };

const DEFAULT_LEASE_MS = 30 * 60 * 1000;
const USAGE_HELP =
  'Usage: /berry <objective> | /berry ultracode <objective> [--budget <usd>] [--hours <n>] | ' +
  '/berry <status|amend|retire-debt <noteId>|pause|resume [replan]|cancel|abort|rollback [ref]|' +
  'assess|review|export [--curia|--json]|selftest|ablate [on|off]>';

const SIMPLE_VERBS: ReadonlySet<string> = new Set<SimpleVerb>([
  'status',
  'pause',
  'cancel',
  'abort',
  'selftest',
  'assess',
  'review',
  'help',
]);

const fail = (code: BerryErrorCode, text: string): CommandResult => ({ ok: false, code, text });

const pauseEventFor = (st: RunState, reason: PauseReason): RunEvent =>
  st === 'SCOPING'
    ? { type: 'pause_scoping', reason }
    : st === 'VERIFYING'
      ? { type: 'breaker_or_redline', reason }
      : { type: 'pause_or_stop', reason };

function parseUltracodeArgs(raw: string): ParsedBerryCommand {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let budgetUsd: number | null = null;
  let hours: number | null = null;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const isBudget = tok === '--budget' || tok.startsWith('--budget=');
    const isHours = tok === '--hours' || tok.startsWith('--hours=');
    if (isBudget || isHours) {
      const flag = isBudget ? '--budget' : '--hours';
      const val = tok === flag ? tokens[++i] : tok.slice(flag.length + 1);
      const n = Number(val);
      if (!val || !Number.isFinite(n) || n <= 0) {
        return { kind: 'invalid', detail: `Invalid ${flag} value; expected positive number` };
      }
      if (isBudget) budgetUsd = n;
      else hours = n;
    } else {
      rest.push(tok);
    }
  }
  return { kind: 'start', tier: 3, objective: rest.join(' ').trim(), budgetUsd, hours };
}

function parseAblateMode(tail: string): ParsedBerryCommand {
  const arg = tail.toLowerCase();
  if (!arg) return { kind: 'ablate', mode: 'toggle' };
  if (arg === 'on' || arg === 'off') return { kind: 'ablate', mode: arg };
  return { kind: 'invalid', detail: 'Usage: /berry ablate [on|off]' };
}

const PARSED_VERB_HANDLERS: Readonly<Record<string, (tail: string) => ParsedBerryCommand>> = {
  ultracode: parseUltracodeArgs,
  marathon: parseUltracodeArgs,
  amend: (tail) => ({ kind: 'amend', note: tail }),
  'retire-debt': (tail) => ({ kind: 'retire_debt', noteId: tail.split(/\s+/)[0] ?? '' }),
  resume: (tail) => ({
    kind: 'resume',
    mode: tail.toLowerCase().split(/\s+/)[0] === 'replan' ? 'replan' : 'exec',
  }),
  rollback: (tail) => ({ kind: 'rollback', ref: tail || null }),
  export: (tail) => ({
    kind: 'export',
    format: tail.includes('--curia') ? 'curia' : tail.includes('--json') ? 'json' : 'md',
  }),
  ablate: parseAblateMode,
};

export function parseBerryCommand(input: string): ParsedBerryCommand {
  const trimmed = input.trim();
  if (!trimmed) return { kind: 'help' };
  const ultra = /^\/ultracode(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (ultra) return parseUltracodeArgs(ultra[1] ?? '');

  const berry = /^\/berry(?:\s+([\s\S]*))?$/i.exec(trimmed);
  const body = (berry ? (berry[1] ?? '') : trimmed).trim();
  if (!body) return { kind: 'help' };

  const sp = body.search(/\s/);
  const head = (sp === -1 ? body : body.slice(0, sp)).toLowerCase();
  const tail = sp === -1 ? '' : body.slice(sp + 1).trim();

  if (SIMPLE_VERBS.has(head)) return { kind: head as SimpleVerb };
  const handler = PARSED_VERB_HANDLERS[head];
  if (handler) return handler(tail);
  return { kind: 'start', tier: 2, objective: body, budgetUsd: null, hours: null };
}

async function getStore(
  ws: string,
  state: BerrycodeRuntimeState,
  config: DshPluginConfig | undefined,
  createIfMissing: boolean,
): Promise<SqliteStateStore | null> {
  const existing = state.stores.get(ws);
  if (existing) return existing;
  const gitRes = await execHardenedGit(ws, ['rev-parse', '--git-common-dir']);
  const gitCommonDir =
    gitRes.exitCode === 0 && gitRes.stdout.trim() ? resolve(ws, gitRes.stdout.trim()) : resolve(ws);
  const { dbPath } = resolveExternalDbPath(gitCommonDir, config?.dshHome);
  for (const s of state.stores.values()) {
    if (s.dbPath === dbPath) {
      if (s.assertIntegritySentinel().ok) s.addWorkspaceScope(ws);
      state.stores.set(ws, s);
      return s;
    }
  }
  if (!createIfMissing && !existsSync(dbPath)) return null;
  const store = SqliteStateStore.open({
    gitCommonDir,
    workspaceRoot: ws,
    ...(config?.dshHome ? { dshHome: config.dshHome } : {}),
  });
  state.stores.set(ws, store);
  return store;
}

/**
 * `patch` (e.g. `pauseReason`) joins the SAME transaction as the transition event, so `runs.pause_reason` can never
 * be observed on disk without its matching transition (V2-R3 S1 open-time consistency).
 */
function applyFsmTransition(
  store: SqliteStateStore,
  runId: string,
  ev: RunEvent,
  cleanWorkspace = true,
  meta: Record<string, unknown> = {},
  patch?: RunFieldPatch,
): TransitionResult {
  return store.runInShortTx((tx) => {
    const run = tx.getRun(runId);
    if (!run) return { ok: false, code: 'INVALID_TRANSITION', reason: `Run ${runId} not found` };
    const snap = buildRunSnapshot(
      run,
      tx.listRequirements(runId),
      tx.listUnits(runId),
      tx.listOracles(runId),
      { cleanWorkspace, invariantEvidence: { attestationOk: run.tier < 3 } },
    );
    const res = transitionRun(snap, ev);
    if (res.ok) {
      tx.updateRunState(runId, res.to, res.outcome);
      if (patch) store.updateRunFields(runId, patch);
      tx.appendEvent(
        runId,
        'transition',
        JSON.stringify({
          event: res.event,
          from: res.from,
          to: res.to,
          ...(res.outcome ? { outcome: res.outcome } : {}),
          ...meta,
        }),
      );
    }
    return res;
  });
}

/** W103：PAUSED 的来源状态——最后一条 to=PAUSED 的 transition 事件的 from（跨 resume 不回看旧暂停）。 */
function pausedFrom(store: SqliteStateStore, runId: string): RunState | null {
  const events = store.listEvents(runId);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    try {
      const p = JSON.parse(events[i]!.payloadJson) as Record<string, unknown>;
      if (p.to === 'PAUSED' && typeof p.from === 'string') return p.from as RunState;
      if (p.event === 'resume_exec' || p.event === 'resume_replan') break;
    } catch {
      /* non-JSON payload */
    }
  }
  return null;
}

function computeColdCoverage(store: SqliteStateStore, runId: string) {
  const snap = store.runInShortTx((tx) => ({
    run: tx.getRun(runId),
    requirements: tx.listRequirements(runId),
    units: tx.listUnits(runId),
    oracles: tx.listOracles(runId),
  }));
  return computeRequirementProof(
    snap.requirements,
    snap.units,
    snap.oracles,
    snap.run?.workspaceTreeEpoch ?? 0,
  );
}

function readLatestRun(store: SqliteStateStore, ws: string): RunRecord | null {
  try {
    const c = canonWs(ws);
    const runs = store.listRuns(false);
    return runs.find((r) => canonWs(r.workspaceRoot) === c) ?? runs[0] ?? null;
  } catch {
    return null;
  }
}

function mapStoreErr(err: unknown): CommandResult {
  const code = (err as { code?: unknown } | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof RunLockedError || code === 'RUN_LOCKED_BY_OTHER_SESSION') {
    return fail('RUN_LOCKED_BY_OTHER_SESSION', msg);
  }
  if (err instanceof ControlPlaneTamperedError || code === 'CONTROL_PLANE_TAMPERED') {
    return fail('CONTROL_PLANE_TAMPERED', msg);
  }
  return fail('INVALID_TRANSITION', msg);
}

interface ResolvedExecContext {
  readonly ctx: CommandExecContext;
  readonly deps: CommandDeps;
  readonly rootSessionId: string;
  readonly pid: number;
  readonly binding: SessionRunBinding | undefined;
  readonly ws: string;
  readonly agentOpt: { readonly agent?: DshAgent };
}

async function handleRollback(
  ref: string | null,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  const rev = ref
    ? ref.startsWith('-')
      ? null
      : await execHardenedGit(rc.ctx.workspaceRoot, ['rev-parse', '--verify', `${ref}^{commit}`])
    : undefined;
  if (ref && (!rev || rev.exitCode !== 0 || !rev.stdout.trim())) {
    return fail('GUARD_BLOCKED', `Invalid rollback ref: ${ref}`);
  }
  const targetSha = rev?.stdout.trim() || null;
  const engine = new GitWorkspaceEngine(
    rc.deps.config?.dshHome ? { dshHome: rc.deps.config.dshHome } : {},
  );
  const plan = await engine.snapshotCrashAndRecover(
    rc.ctx.workspaceRoot,
    rc.binding?.runId ?? 'manual',
  );
  if (targetSha) {
    const co = await execHardenedGit(rc.ctx.workspaceRoot, ['checkout', targetSha, '--', '.']);
    if (co.exitCode !== 0) {
      return fail('INFRA_UNHEALTHY', `Rollback checkout failed for ${ref}`);
    }
  }
  const targetSuffix = targetSha
    ? ` targetRef=${ref} restoredSha=${targetSha.slice(0, 12)}`
    : '';
  return {
    ok: true,
    text:
      `Rollback snapshot preserved without moving HEAD: crashRef=${plan.crashRef ?? 'none'} ` +
      `wipFiles=${plan.preservedWipPaths.length}${targetSuffix}`,
  };
}

/** 恢复类命令写前接管已过期/owner 已死的租约；仍被活着的持有者占用时不动（fencing 会拒绝）。 */
function takeoverExpiredLease(
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): CommandResult | undefined {
  if (run.ownerSessionId === rc.rootSessionId) return undefined;
  const stale = run.leaseExpiresAt <= Date.now() || !isOwnerProcessAlive(run.ownerPid);
  // W115：PAUSED 是**已停止**状态，租约 fencing（防执行期僵尸续租写）在这里没有保护对象；
  // 而用户恰恰是在暂停卡住后从新会话自救。此时即使原会话进程还活着也允许接管，
  // 否则「暂停失败 → 新会话被 Workspace locked 挡住」就成了无解死结。
  const paused = run.state === 'PAUSED';
  if (!stale && !paused) return undefined;
  try {
    store.takeoverRunLease(run.runId, rc.rootSessionId, rc.pid, DEFAULT_LEASE_MS, paused ? () => false : undefined);
    return undefined;
  } catch (err) {
    return mapStoreErr(err);
  }
}

/** 起 run 前的准入：控制面哨兵自检 → W114 接管残留 PAUSED。任一不过即返回失败结果。 */
function prepareStartRun(store: SqliteStateStore, rc: ResolvedExecContext): CommandResult | undefined {
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) return fail('CONTROL_PLANE_TAMPERED', sentinel.detail);
  const superseded = supersedeLeftoverPausedRun(store, rc);
  return superseded.ok ? undefined : superseded.res;
}

/**
 * W114：新会话起 run 时，若工作区上只挂着一个 PAUSED 残留，自动收口它再开新的。
 * 修复前：上一个会话的 run 暂停失败/被 stall 后，用户开新会话重来只会撞
 * 「Workspace locked by session X (pid=, run=)」——一个他既看不懂也解不开的锁。
 * 只自动处理 PAUSED（暂停 = 没有在推进的工作）：SCOPING/EXECUTING/VERIFYING 仍严格拒绝实时并发。
 */
function supersedeLeftoverPausedRun(
  store: SqliteStateStore,
  rc: ResolvedExecContext,
): { readonly ok: true } | { readonly ok: false; readonly res: CommandResult } {
  const existing = store.getActiveRun(rc.ctx.workspaceRoot);
  if (!existing || existing.state !== 'PAUSED') return { ok: true };
  try {
    claimOwnershipForAbort(store, existing, rc);
    const aborted = applyFsmTransition(store, existing.runId, { type: 'abort' }, true, {
      reason: 'SUPERSEDED_BY_NEW_RUN',
      supersededBy: rc.rootSessionId,
    });
    if (!aborted.ok) return { ok: false, res: mapStoreErr(new Error(aborted.reason)) };
  } catch (err) {
    // 接管失败就回落到原有的加锁报错，绝不静默吞掉并发保护。
    return { ok: false, res: mapStoreErr(err) };
  }
  for (const [sid, b] of [...rc.deps.state.sessionToRun]) {
    if (b.runId === existing.runId) rc.deps.state.clearSessionRun(sid);
  }
  return { ok: true };
}

/** 租约仍被活着的 owner 持有时先接管，否则 fencing 会拒绝 abort 写入。 */
function claimOwnershipForAbort(store: SqliteStateStore, run: RunRecord, rc: ResolvedExecContext): void {
  const live = run.leaseExpiresAt > Date.now() && isOwnerProcessAlive(run.ownerPid);
  if (!live) return;
  // PAUSED 下允许接管活着的持有者（同 W115）：暂停态没有正在推进的工作可被破坏。
  store.takeoverRunLease(run.runId, rc.rootSessionId, rc.pid, DEFAULT_LEASE_MS, run.state === 'PAUSED' ? () => false : undefined);
}

async function handleStart(
  parsed: Extract<ParsedBerryCommand, { readonly kind: 'start' }>,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  if (!parsed.objective) {
    return fail('GUARD_BLOCKED', 'Objective is required to start a BerryCode run.');
  }
  if (rc.binding && rc.deps.service.getActiveRunSummary(rc.rootSessionId)) {
    return fail('INVALID_TRANSITION', `Session already bound to active run ${rc.binding.runId}.`);
  }
  if (rc.binding) rc.deps.state.clearSessionRun(rc.rootSessionId);
  const store = await getStore(rc.ctx.workspaceRoot, rc.deps.state, rc.deps.config, true);
  if (!store) return fail('INFRA_UNHEALTHY', 'Unable to open BerryCode state store.');
  const ready = prepareStartRun(store, rc);
  if (ready) return ready;

  const head = await execHardenedGit(rc.ctx.workspaceRoot, ['rev-parse', '--verify', 'HEAD']);
  const baseCommitSha =
    head.exitCode === 0 && head.stdout.trim() ? head.stdout.trim() : '0'.repeat(40);
  let run: RunRecord;
  try {
    run = store.createRun({
      runId: `run-${randomUUID().slice(0, 8)}`,
      workspaceRoot: rc.ctx.workspaceRoot,
      ownerSessionId: rc.rootSessionId,
      ownerPid: rc.pid,
      leaseMs: DEFAULT_LEASE_MS,
      tier: parsed.tier,
      // V2-R3 S1：行以 IDLE 落库，start_run transition 在下一事务里把 state 推到 SCOPING；两事务之间崩溃只会留下一个
      // 无事件的 IDLE（终态、惰性、可打开），而不是无 transition 的非 IDLE run（开启期一致性校验会判篡改）。
      state: 'IDLE',
      originalObjective: parsed.objective,
      baseCommitSha,
      maxBudgetUsd: parsed.budgetUsd,
      maxHours: parsed.hours,
    });
    store.runInShortTx((tx) => {
      tx.updateRunState(run.runId, 'SCOPING', null);
      tx.appendEvent(
        run.runId,
        'transition',
        JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING', tier: parsed.tier }),
      );
    });
  } catch (err) {
    return mapStoreErr(err);
  }
  const latched = rc.deps.state.latchSessionRun(
    rc.rootSessionId,
    run.runId,
    rc.ctx.workspaceRoot,
    parsed.tier,
  );
  await rc.deps.hooks?.onStartRun?.({
    runId: run.runId,
    tier: parsed.tier,
    objective: parsed.objective,
    sessionId: rc.rootSessionId,
    ...rc.agentOpt,
  });
  if (parsed.tier === 3) {
    await rc.deps.hooks?.onStartUltracode?.({
      runId: run.runId,
      objective: parsed.objective,
      sessionId: rc.rootSessionId,
      ...rc.agentOpt,
    });
  }
  const limits = [
    parsed.budgetUsd !== null ? `budget=$${parsed.budgetUsd}` : '',
    parsed.hours !== null ? `hours=${parsed.hours}h` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    ok: true,
    text:
      `Started T${parsed.tier} run ${run.runId} (SCOPING) ` +
      `tools=[${latched.latchedTools.join(', ')}]${limits ? ` ${limits}` : ''}: ${parsed.objective}`,
  };
}

function formatRunBudgetStatus(run: RunRecord | null): string {
  if (!run) return 'tokens=0';
  const maxUsd = run.maxBudgetUsd !== null ? `/${run.maxBudgetUsd}` : '';
  const maxHours = run.maxHours !== null ? ` hours=${run.maxHours}` : '';
  return `tokens=${run.spentTokens} usd=${run.spentUsd}${maxUsd}${maxHours}`;
}

function formatActiveRunStatus(
  store: SqliteStateStore,
  sentinel: { readonly ok: boolean; readonly detail?: string },
  summary: ReturnType<BerrycodeServiceImpl['getActiveRunSummary']>,
  run: RunRecord | null,
  activeDebts: number,
  ablatedStr: string,
  state: BerrycodeRuntimeState,
): CommandResult {
  const id = summary?.runId ?? run!.runId;
  const cov =
    summary ??
    (sentinel.ok
      ? computeColdCoverage(store, id)
      : { provenReqs: 0, totalReqs: 0, staleOracles: 0 });
  const pause =
    summary?.pauseReason ??
    (sentinel.ok ? (state.pauseReasons.get(id) ?? null) : 'CONTROL_PLANE_TAMPERED');
  const stateLabel = summary?.state ?? (sentinel.ok ? run!.state : 'PAUSED');
  const sentinelLabel = sentinel.ok ? 'OK' : `TAMPERED(${sentinel.detail})`;
  const tier = summary?.tier ?? run!.tier;
  const rev = summary?.objectiveRevision ?? run!.objectiveRevision;
  const epoch = summary?.workspaceTreeEpoch ?? run!.workspaceTreeEpoch;
  return {
    ok: true,
    text:
      `BerryCode status: run=${id} state=${stateLabel} tier=T${tier} rev=${rev} epoch=${epoch} ` +
      `reqs=${cov.provenReqs}/${cov.totalReqs} staleOracles=${cov.staleOracles} ` +
      `debt=${activeDebts} sentinel=${sentinelLabel} ${formatRunBudgetStatus(run)} ` +
      `pauseReason=${pause ?? 'none'} ablated=${ablatedStr}`,
  };
}

function handleStatus(store: SqliteStateStore | null, rc: ResolvedExecContext): CommandResult {
  const ablatedStr = rc.deps.state.ablated ? 'on' : 'off';
  if (!store) {
    return { ok: true, text: `BerryCode status: IDLE (no active run) | ablated=${ablatedStr}` };
  }
  const sentinel = store.assertIntegritySentinel();
  const summary = rc.binding ? rc.deps.service.getActiveRunSummary(rc.rootSessionId) : null;
  const run = sentinel.ok ? store.getActiveRun(rc.ws) : null;
  const activeDebts = sentinel.ok
    ? store.listLedgerNotes(rc.ws, 'debt').filter((n) => n.status !== 'retired').length
    : 0;
  if (!summary && !run) {
    return {
      ok: true,
      text:
        `BerryCode status: IDLE (no active run) | debt=${activeDebts} | ` +
        `sentinel=${sentinel.ok ? 'OK' : 'TAMPERED'} | ablated=${ablatedStr}`,
    };
  }
  return formatActiveRunStatus(store, sentinel, summary, run, activeDebts, ablatedStr, rc.deps.state);
}

async function handleExport(
  format: 'md' | 'json' | 'curia',
  store: SqliteStateStore,
  run: RunRecord | null,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  const target = run ?? readLatestRun(store, rc.ws);
  if (!target) return fail('INVALID_TRANSITION', 'No run found for /berry export.');
  if (rc.deps.hooks?.onExport) {
    const text = await rc.deps.hooks.onExport({
      runId: target.runId,
      workspaceRoot: rc.ws,
      format,
    });
    return { ok: true, text };
  }
  const snap = store.runInShortTx((tx) => ({
    run: tx.getRun(target.runId),
    requirements: tx.listRequirements(target.runId),
    units: tx.listUnits(target.runId),
    oracles: tx.listOracles(target.runId),
  }));
  if (format === 'json') {
    return { ok: true, text: JSON.stringify(snap, null, 2) };
  }
  const outcomeSuffix = target.outcome ? `/${target.outcome}` : '';
  return {
    ok: true,
    text:
      `# BerryCode Run ${target.runId} (${format})\n` +
      `- State: ${target.state}${outcomeSuffix} (T${target.tier}, rev=${target.objectiveRevision}, epoch=${target.workspaceTreeEpoch})\n` +
      `- Objective: ${target.currentObjective}\n` +
      `- Counts: reqs=${snap.requirements.length}, units=${snap.units.length}, oracles=${snap.oracles.length}`,
  };
}

async function handleResume(
  mode: 'exec' | 'replan',
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  // R5：存活判定复用 store 的 owner 身份规则（pid 被复用 / 租约超出上限都算可接管），不再各自用 pid-only 探测。
  const crashed = run.state !== 'PAUSED' && (run.ownerSessionId !== rc.rootSessionId || store.isLeaseTakeable(run));
  let taken: RunRecord;
  try {
    taken = store.takeoverRunLease(run.runId, rc.rootSessionId, rc.pid, DEFAULT_LEASE_MS);
  } catch (err) {
    return mapStoreErr(err);
  }
  // V2-R3 S2：CONTROL_PLANE_TAMPERED 是已证实的控制面篡改，只能由人类离线处置（`berrycode status` / `berrycode rollback`）
  // 或在本会话 `/berry abort`。inbox 预注册钩子不经过 assertTamperEscapeOnly，所以拒绝必须落在 resume 本身。
  // The persisted row is the authority: the sentinel has been verified OK just before, and the in-memory map may be
  // stale after the offline `berrycode rollback --reanchor` cleared the row.
  const tampered = run.pauseReason === 'CONTROL_PLANE_TAMPERED';
  if (tampered) {
    return fail(
      'CONTROL_PLANE_TAMPERED',
      `Run ${run.runId} is PAUSED(CONTROL_PLANE_TAMPERED): resume is refused. Run \`berrycode status\` / \`berrycode rollback\` offline, ` +
        'or send `/berry abort` to release the session.',
    );
  }
  let origin: RunState | null;
  if (crashed) {
    const s = applyFsmTransition(
      store,
      taken.runId,
      pauseEventFor(taken.state, 'HUMAN_PAUSE'),
      true,
      { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE', recovery: 'RECOVERY' },
      { pauseReason: 'HUMAN_PAUSE' },
    );
    if (!s.ok) return fail(s.code, s.reason);
    origin = run.state;
  } else {
    origin = pausedFrom(store, taken.runId);
  }
  // W103：停在 SCOPING 的 Run 只能回到 SCOPING（重锁计划）；resume_exec 不得绕过 plan_locked 守卫。
  const replan = mode === 'replan' || origin === 'SCOPING';
  const tr = applyFsmTransition(
    store,
    taken.runId,
    { type: replan ? 'resume_replan' : 'resume_exec' },
    true,
    {},
    // Same tx as the resume transition: pause_reason is cleared exactly when the run leaves PAUSED.
    { pauseReason: null },
  );
  if (!tr.ok) return fail(tr.code, tr.reason);
  resetC5IfPositiveTransition(rc.deps.state, taken.runId, tr.event, undefined, taken.workspaceTreeEpoch);
  for (const [sid, b] of rc.deps.state.sessionToRun) {
    if (b.runId === taken.runId && sid !== rc.rootSessionId) {
      rc.deps.state.sessionToRun.delete(sid);
    }
  }
  store.addWorkspaceScope(taken.workspaceRoot);
  rc.deps.state.stores.set(taken.workspaceRoot, store);
  rc.deps.state.latchSessionRun(rc.rootSessionId, taken.runId, taken.workspaceRoot, taken.tier);
  rc.deps.state.pauseReasons.delete(taken.runId);
  rc.deps.state.turnStopInterventions.delete(taken.runId);
  // R4-F7: a commit made inside a flagged dispatch is undone softly (captured HEAD, direct child only) before the run continues.
  const undo = await applyPendingGitUndo(taken.runId, store);
  if (undo && !undo.ok) return fail('CONTROL_PLANE_TAMPERED', undo.text);
  const extra = await rc.deps.hooks?.onResume?.({
    runId: taken.runId,
    workspaceRoot: taken.workspaceRoot,
    sessionId: rc.rootSessionId,
    mode,
    ...rc.agentOpt,
  });
  return { ok: true, text: resumeText(taken.runId, run.state, crashed, tr.to, undo, extra) };
}

function resumeText(
  runId: string,
  fromState: string,
  crashed: boolean,
  to: string,
  undo: PendingGitUndoOutcome | null,
  extra: unknown,
): string {
  const pathStr = crashed ? `${fromState} -> PAUSED -> ${to}` : `PAUSED -> ${to}`;
  const base = `Resumed run ${runId} (${pathStr}).`;
  const undoNote = undo && undo.ok && undo.text ? `\n${undo.text}` : '';
  const extraNote = typeof extra === 'string' && extra ? `\n${extra}` : '';
  return `${base}${undoNote}${extraNote}`;
}

/** §3.2: a close-shaped command may not proceed past in-flight background writers or a pending firewall rollback. */
function inFlightWriterGate(state: BerrycodeRuntimeState, runId: string): CommandResult | null {
  const writers = state.activeBackgroundWriters.get(runId);
  if (writers && writers.size > 0) {
    return fail(
      'BACKGROUND_JOB_ACTIVE',
      `Active background writers block the close: ${[...writers].join(', ')} (wait for them, or /berry pause cancels them)`,
    );
  }
  const pending = state.pendingFirewallRollbacks.get(runId) ?? 0;
  if (pending > 0) return fail('FIREWALL_BLOCKED', `${pending} pending firewall rollback(s) block the close`);
  return null;
}

/** Bounded wait for cancelled jobs to report `job/settled` so the final reconcile sees them gone (abort must not hang). */
const WRITER_DRAIN_MS = 1_500;
const WRITER_DRAIN_TICK_MS = 25;

async function awaitWritersDrained(state: BerrycodeRuntimeState, runId: string): Promise<void> {
  const deadline = Date.now() + WRITER_DRAIN_MS;
  while ((state.activeBackgroundWriters.get(runId)?.size ?? 0) > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WRITER_DRAIN_TICK_MS));
  }
}

/** 进程存活探测（EPERM 表示存在但无权发信号，仍算存活）。 */
function isOwnerProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function handleStopLifecycle(
  kind: 'pause' | 'cancel' | 'abort',
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  // W113：暂停是幂等的——已经 PAUSED 时再点「暂停」应直接成功，而不是抛
  // 「PAUSED 不接受 pause_or_stop」。桌面端仪表盘按钮在投影刷新前重复点击/旧状态渲染都会走到这里，
  // 用户看到的却是看不懂的 FSM 报错。
  if (kind === 'pause' && run.state === 'PAUSED') {
    rc.deps.state.pauseReasons.set(run.runId, 'HUMAN_PAUSE');
    return {
      ok: true,
      text: `Run ${run.runId} is already PAUSED (${run.pauseReason ?? 'HUMAN_PAUSE'}); nothing to do. Use /berry resume to continue or /berry abort to end it.`,
    };
  }
  // cancel is a close: it is gated like berry_step close. abort is the human escape hatch and never is.
  if (kind === 'cancel') {
    const gate = inFlightWriterGate(rc.deps.state, run.runId);
    if (gate) return gate;
  }
  let clean = true;
  if (kind === 'cancel') {
    try {
      clean = (await listDirtyPaths(rc.ws)).every((d) => d.status === '!');
    } catch {
      clean = true;
    }
  }
  // W116/W111：FSM 收尾写入受 run 作用域租约 fencing 约束（租约过期即拒绝，防止僵尸进程续租复活）。
  // 因此恢复类命令必须先显式接管租约——否则一个 owner 进程已死、租约过期的 PAUSED run 会永久锁死
  // 工作区，连 /berry abort 都写不进去（2026-12-02 桌面端实测死锁）。接管只对「已过期或 owner 已死」
  // 的 run 生效；仍被存活持有者以有效租约占用的 run 由 takeoverRunLease 自己拒绝。
  const takeoverFailure = takeoverExpiredLease(store, run, rc);
  if (takeoverFailure) return takeoverFailure;
  const ev: RunEvent = kind === 'pause' ? pauseEventFor(run.state, 'HUMAN_PAUSE') : { type: kind };
  const meta = kind === 'pause' ? { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' } : {};
  const tr = applyFsmTransition(store, run.runId, ev, clean, meta, kind === 'pause' ? { pauseReason: 'HUMAN_PAUSE' } : undefined);
  if (!tr.ok) return fail(tr.code, tr.reason);
  const hookArgs = { runId: run.runId, sessionId: rc.rootSessionId, ...rc.agentOpt };
  if (kind === 'pause') {
    rc.deps.state.pauseReasons.set(run.runId, 'HUMAN_PAUSE');
    await rc.deps.hooks?.onPause?.(hookArgs);
  } else {
    // §3.2 / V2-R4: the hook cancels the run's background writers, so it must run while they are still registered;
    // the release below then reconciles their snapshots and is awaited before the command reports success.
    if (kind === 'cancel') await rc.deps.hooks?.onCancel?.(hookArgs);
    else await rc.deps.hooks?.onAbort?.(hookArgs);
    await awaitWritersDrained(rc.deps.state, run.runId);
    rc.deps.state.clearSessionRun(rc.rootSessionId);
    for (const [sid, b] of [...rc.deps.state.sessionToRun]) {
      if (b.runId === run.runId) rc.deps.state.clearSessionRun(sid);
    }
    await rc.deps.state.awaitRunReleased(run.runId);
  }
  const outcomeSuffix = tr.outcome ? ` (${tr.outcome})` : '';
  return {
    ok: true,
    text: `Transitioned run ${run.runId}: ${tr.from} -> ${tr.to}${outcomeSuffix}.`,
  };
}

async function handleActiveRunCommand(
  parsed: ParsedBerryCommand,
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  if (parsed.kind === 'resume') return handleResume(parsed.mode, store, run, rc);
  if (parsed.kind === 'amend') {
    if (!parsed.note) return fail('GUARD_BLOCKED', 'Usage: /berry amend <new requirement>');
    const tok = rc.deps.state.issueHumanAmendToken(run.runId, parsed.note);
    rc.deps.state.pendingAmendments.set(run.runId, 1);
    store.runInShortTx((tx) => {
      tx.appendEvent(
        run.runId,
        'amendment',
        JSON.stringify({ phase: 'human_authorized', note: parsed.note, issuedAt: tok.issuedAt }),
      );
    });
    return {
      ok: true,
      text: `Human amend token issued for ${run.runId} ("${parsed.note}"). berry_plan(action='amend') is now authorized once.`,
    };
  }
  if (parsed.kind === 'retire_debt') {
    if (!parsed.noteId) return fail('GUARD_BLOCKED', 'Usage: /berry retire-debt <noteId>');
    const exists = store.listLedgerNotes(rc.ws, 'debt').some((n) => n.noteId === parsed.noteId);
    if (!exists) return fail('GUARD_BLOCKED', `Debt note ${parsed.noteId} not found`);
    rc.deps.state.issueHumanDebtRetireToken(run.runId, parsed.noteId);
    store.runInShortTx((tx) => {
      tx.appendEvent(
        run.runId,
        'checkpoint',
        JSON.stringify({ action: 'retire_debt_authorized', noteId: parsed.noteId }),
      );
    });
    return {
      ok: true,
      text: `Human debt-retire token issued for ${parsed.noteId}. berry_recall(action='retire_debt') is now authorized once.`,
    };
  }
  if (parsed.kind === 'pause' || parsed.kind === 'cancel' || parsed.kind === 'abort') {
    return handleStopLifecycle(parsed.kind, store, run, rc);
  }
  if (parsed.kind === 'assess') {
    const text = rc.deps.hooks?.onAssess
      ? await rc.deps.hooks.onAssess({
          runId: run.runId,
          workspaceRoot: rc.ws,
          sessionId: rc.rootSessionId,
          ...rc.agentOpt,
        })
      : `Run ${run.runId} (${run.state}, T${run.tier}) is ready for A5 foreground assessment.`;
    return { ok: true, text };
  }
  return fail('INVALID_TRANSITION', USAGE_HELP);
}

async function handleStatelessCommand(
  parsed: ParsedBerryCommand,
  rc: ResolvedExecContext,
): Promise<CommandResult | null> {
  if (parsed.kind === 'ablate') {
    rc.deps.state.ablated =
      parsed.mode === 'on' ? true : parsed.mode === 'off' ? false : !rc.deps.state.ablated;
    return {
      ok: true,
      text: `BerryCode ablation mode: ${rc.deps.state.ablated ? 'on' : 'off'}.`,
    };
  }
  if (parsed.kind === 'selftest') {
    const r = await (rc.deps.hooks?.runSelftest ?? runBerrySelftest)();
    const fails = r.legs.filter((l) => !l.ok).map((l) => `  #${l.leg} ${l.name}: ${l.detail}`);
    const head = `BerryCode selftest: ${r.ok ? 'PASS' : 'FAIL'} (${r.passed}/${r.total}) in ${r.durationMs}ms`;
    return { ok: r.ok, text: fails.length ? `${head}\n${fails.join('\n')}` : head };
  }
  if (parsed.kind === 'rollback') return handleRollback(parsed.ref, rc);
  if (parsed.kind === 'review') {
    const text = rc.deps.hooks?.onReview
      ? await rc.deps.hooks.onReview({
          runId: rc.binding?.runId ?? null,
          workspaceRoot: rc.ctx.workspaceRoot,
          sessionId: rc.rootSessionId,
          ...rc.agentOpt,
        })
      : `Review ready for ${rc.binding?.runId ?? rc.ctx.workspaceRoot}; attach review hook or run diff-guard/native-analyzers.`;
    return { ok: true, text };
  }
  if (parsed.kind === 'start') return handleStart(parsed, rc);
  return null;
}

export async function executeBerryCommand(
  rawInput: string,
  ctx: CommandExecContext,
  deps: CommandDeps,
): Promise<CommandResult> {
  const parsed = parseBerryCommand(rawInput);
  if (parsed.kind === 'help') return { ok: true, text: USAGE_HELP };
  if (parsed.kind === 'invalid') return fail('GUARD_BLOCKED', parsed.detail);

  const rootSessionId = deps.state.resolveRootSession(ctx.sessionId);
  const binding = deps.state.sessionToRun.get(rootSessionId);
  const rc: ResolvedExecContext = {
    ctx,
    deps,
    rootSessionId,
    pid: ctx.pid ?? process.pid,
    binding,
    ws: binding?.workspaceRoot ?? ctx.workspaceRoot,
    agentOpt: ctx.agent ? { agent: ctx.agent } : {},
  };

  const statelessRes = await handleStatelessCommand(parsed, rc);
  if (statelessRes) return statelessRes;

  const store = await getStore(rc.ws, deps.state, deps.config, false);
  if (parsed.kind === 'status') return handleStatus(store, rc);
  if (!store) return fail('INVALID_TRANSITION', `No active run for /berry ${parsed.kind}.`);

  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) {
    if (parsed.kind === 'abort' && binding) {
      deps.state.clearSessionRun(rootSessionId);
      for (const [sid, b] of [...deps.state.sessionToRun]) {
        if (b.runId === binding.runId) deps.state.clearSessionRun(sid);
      }
      await deps.hooks?.onAbort?.({
        runId: binding.runId,
        sessionId: rootSessionId,
        ...rc.agentOpt,
      });
      return {
        ok: true,
        text:
          `Aborted tampered session binding for ${binding.runId} (Goal released). ` +
          'Run `berrycode status` or `berrycode rollback` offline to inspect/recover.',
      };
    }
    return fail('CONTROL_PLANE_TAMPERED', sentinel.detail);
  }

  const run = binding
    ? store.runInShortTx((tx) => tx.getRun(binding.runId))
    : store.getActiveRun(rc.ws);
  if (parsed.kind === 'export') return handleExport(parsed.format, store, run, rc);
  if (!run || run.state === 'IDLE') {
    return fail('INVALID_TRANSITION', `No active run for /berry ${parsed.kind}.`);
  }
  return handleActiveRunCommand(parsed, store, run, rc);
}

type CommandExecArg = Parameters<Parameters<DshCommandsService['register']>[0]['execute']>[0];

function pickFirstString(values: readonly unknown[], fallback: string): string {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return fallback;
}

function buildCommandHandler(
  cmdCtx: DshContext,
  prefix: string,
  deps: CommandDeps,
): (inv: Record<string, unknown>) => Promise<Record<string, unknown>> {
  return async (inv) => {
    const session = inv.session as
      | { id?: string; cwd?: string; header?: { cwd?: string } }
      | undefined;
    const agent = (
      typeof inv.agent === 'object' && inv.agent !== null ? inv.agent : undefined
    ) as DshAgent | undefined;
    const sessionId = pickFirstString(
      [inv.sessionId, session?.id, agent?.sessionId, agent?.session?.id],
      'default',
    );
    const liveSess = agent?.session ?? session;
    const wdSvc = resolveAgentService<DshServiceMap['workingDirectory']>(cmdCtx, 'workingDirectory', agent);
    const wdCwd = liveSess ? wdSvc?.get?.(liveSess) : undefined;
    const workspaceRoot = pickFirstString(
      [
        inv.cwd,
        wdCwd,
        session?.cwd,
        session?.header?.cwd,
        agent?.workspaceRoot,
        agent?.cwd,
        agent?.session?.cwd,
        agent?.session?.header?.cwd,
      ],
      process.cwd(),
    );
    const raw = pickFirstString([inv.rawInput, inv.input, inv.args], '').trim();
    const fullCmd = raw.startsWith('/') ? raw : raw ? `${prefix} ${raw}` : prefix;
    const res = await executeBerryCommand(
      fullCmd,
      { sessionId, workspaceRoot, ...(agent ? { agent } : {}) },
      deps,
    );
    if (
      res.ok &&
      agent?.session &&
      typeof agent.followup === 'function' &&
      parseBerryCommand(fullCmd).kind === 'start'
    ) {
      await agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              `${fenceUntrusted('command-result', res.text)}\n` +
              'Begin immediately: use berry_plan(lock_plan) then berry_step(claim_unit / submit_unit / close).',
          },
        ],
        source: { kind: 'dsh-berrycode' },
      });
    }
    return {
      kind: res.ok ? 'success' : 'error',
      text: res.text || (res.ok ? 'OK' : 'BerryCode command failed'),
      ok: res.ok,
    };
  };
}

export function registerBerryCommands(
  ctx: DshContext,
  service: BerrycodeServiceImpl,
  state: BerrycodeRuntimeState,
  config?: DshPluginConfig,
  hooks?: CommandHostHooks,
): () => void {
  const disposers: (() => void)[] = [];
  const deps: CommandDeps = {
    state,
    service,
    ...(config ? { config } : {}),
    ...(hooks ? { hooks } : {}),
  };

  if (typeof ctx.inject === 'function') {
    const uninject = ctx.inject(['commands'], (cmdCtx) => {
      const commands = cmdCtx.get?.('commands') ?? cmdCtx.commands;
      if (!commands?.register) return;
      const runWith =
        (prefix: string) =>
        async (execCtx: CommandExecArg, args: string): Promise<string> => {
          const sessionId = execCtx.sessionId ?? execCtx.agent?.sessionId ?? 'default';
          const workspaceRoot =
            execCtx.workspaceRoot ??
            execCtx.agent?.workspaceRoot ??
            execCtx.agent?.cwd ??
            process.cwd();
          const raw = (args || execCtx.args || '').trim();
          const cmdStr = raw.startsWith('/') ? raw : raw ? `${prefix} ${raw}` : prefix;
          const res = await executeBerryCommand(
            cmdStr,
            { sessionId, workspaceRoot, ...(execCtx.agent ? { agent: execCtx.agent } : {}) },
            deps,
          );
          if (execCtx.reply) await execCtx.reply(res.text);
          return res.text;
        };

      const defs = [
        {
          definitionId: 'dsh-berrycode:berry',
          name: 'berry',
          description: 'BerryCode Deep-Track & UltraCode commands',
          usage: USAGE_HELP,
          input: {
            hint: '[<objective>|ultracode|status|amend|assess|pause|resume|export|selftest]',
            attachments: false,
          },
          handler: buildCommandHandler(cmdCtx, '/berry', deps),
          execute: runWith('/berry'),
        },
        {
          definitionId: 'dsh-berrycode:ultracode',
          name: 'ultracode',
          description: 'Start BerryCode T3 UltraCode autonomous run',
          usage: '/ultracode <objective> [--budget <usd>] [--hours <n>]',
          input: { hint: '<objective> [--budget <usd>] [--hours <n>]', attachments: false },
          handler: buildCommandHandler(cmdCtx, '/ultracode', deps),
          execute: runWith('/ultracode'),
        },
      ];
      for (const def of defs) {
        const d = commands.register(def);
        if (d) disposers.push(() => disposeDsh(d));
      }
    });
    if (uninject) disposers.push(() => disposeDsh(uninject));
  }

  let disposed = false;
  return () => {
    if (!disposed) {
      disposed = true;
      while (disposers.length > 0) disposers.pop()?.();
    }
  };
}
