/**
 * Layer 2 单动词命令面（/berry 与 /ultracode）及 Cordis commands 服务注册。
 * 契约依据：docs/ARCHITECTURE.md §7.2 与 .agents/plans/dsh-host/design.md。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allowedEventsFrom,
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
import {
  applyPendingGitUndo,
  loadPendingGitHeadRestore,
  loadPendingGitUndo,
  type PendingGitUndoOutcome,
} from './bridges/firewall-git-undo.js';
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
  'Usage: /berry <objective> | /berry <ultracode|superctx|marathon> <objective> [--budget <usd>] [--hours <n>] | ' +
  '/ultracode <objective> [--budget <usd>] [--hours <n>] (T3 without amplification) | ' +
  '/superctx <objective> [--budget <usd>] [--hours <n>] (T3 with a proven amplification route) | ' +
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
  // /berry superctx is the amplified T3; /berry ultracode and /berry marathon
  // stay valid compatibility spellings for the non-amplified T3.
  superctx: parseUltracodeArgs,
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
  const amplified = /^\/superctx(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (amplified) return parseUltracodeArgs(amplified[1] ?? '');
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

type StoreLookup =
  | { readonly ok: true; readonly store: SqliteStateStore | null }
  | { readonly ok: false; readonly res: CommandResult };

async function getStore(
  ws: string,
  state: BerrycodeRuntimeState,
  config: DshPluginConfig | undefined,
  createIfMissing: boolean,
): Promise<StoreLookup> {
  const existing = state.stores.get(ws);
  if (existing) return { ok: true, store: existing };
  const gitRes = await execHardenedGit(ws, ['rev-parse', '--git-common-dir']);
  const gitCommonDir =
    gitRes.exitCode === 0 && gitRes.stdout.trim() ? resolve(ws, gitRes.stdout.trim()) : resolve(ws);
  const { dbPath } = resolveExternalDbPath(gitCommonDir, config?.dshHome);
  try {
    for (const s of state.stores.values()) {
      if (s.dbPath === dbPath) {
        if (s.assertIntegritySentinel().ok) s.addWorkspaceScope(ws);
        state.stores.set(ws, s);
        return { ok: true, store: s };
      }
    }
    if (!createIfMissing && !existsSync(dbPath)) return { ok: true, store: null };
    const store = SqliteStateStore.open({
      gitCommonDir,
      workspaceRoot: ws,
      ...(config?.dshHome ? { dshHome: config.dshHome } : {}),
    });
    state.stores.set(ws, store);
    return { ok: true, store };
  } catch (err) {
    const mapped = mapStoreErr(err);
    return {
      ok: false,
      res: mapped.code === 'RUN_LOCKED_BY_OTHER_SESSION' ? mapped : fail('CONTROL_PLANE_TAMPERED', mapped.text),
    };
  }
}

export function applyFsmTransition(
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

// W103: state before last PAUSED transition (stops at resume).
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
  if (
    err instanceof ControlPlaneTamperedError ||
    code === 'CONTROL_PLANE_TAMPERED' ||
    code === 'ERR_SQLITE_ERROR' ||
    (typeof code === 'string' && code.startsWith('SQLITE_'))
  ) {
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

/**
 * R14-B：`rc` 是否已经持有 `run`。owner 身份是持久化的（重启后仍在），所以快速路径不能只看内存能力；同理，一个
 * 租主进程仍然存活的 PAUSED Run 不能被「本进程恰好也是 owner」这一事实骗去走「owner 已死」的接管。
 */
function ownsRunNow(store: SqliteStateStore, run: RunRecord, rc: ResolvedExecContext): boolean {
  return run.ownerSessionId === rc.rootSessionId && store.isOwnerProcessLive(run) && run.leaseExpiresAt > Date.now();
}

/** 恢复类命令写前接管已过期/owner 已死的租约。 */
function takeoverExpiredLease(
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): CommandResult | undefined {
  if (ownsRunNow(store, run, rc)) return undefined;
  const paused = run.state === 'PAUSED';
  try {
    store.takeoverRunLease(run.runId, rc.rootSessionId, rc.pid, DEFAULT_LEASE_MS, paused ? () => false : undefined);
    return undefined;
  } catch (err) {
    return mapStoreErr(err);
  }
}

async function prepareStartRun(store: SqliteStateStore, rc: ResolvedExecContext): Promise<CommandResult | undefined> {
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) return fail('CONTROL_PLANE_TAMPERED', sentinel.detail);
  const superseded = await supersedeLeftoverPausedRun(store, rc);
  return superseded.ok ? undefined : superseded.res;
}

async function supersedeLeftoverPausedRun(
  store: SqliteStateStore,
  rc: ResolvedExecContext,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly res: CommandResult }> {
  const existing = store.getActiveRun(rc.ctx.workspaceRoot);
  if (!existing || existing.state !== 'PAUSED') return { ok: true };
  if (
    existing.pauseReason === 'CONTROL_PLANE_TAMPERED' ||
    loadPendingGitUndo(store, existing.runId) !== null ||
    loadPendingGitHeadRestore(store, existing.runId) !== null
  ) {
    return {
      ok: false,
      res: fail('CONTROL_PLANE_TAMPERED', `Run ${existing.runId} has tampering or pending git recovery; use /berry resume or /berry abort.`),
    };
  }
  const gate = inFlightWriterGate(rc.deps.state, existing.runId);
  if (gate) return { ok: false, res: gate };
  try {
    claimOwnershipForAbort(store, existing, rc);
    const aborted = applyFsmTransition(store, existing.runId, { type: 'abort' }, true, {
      reason: 'SUPERSEDED_BY_NEW_RUN',
      supersededBy: rc.rootSessionId,
    });
    if (!aborted.ok) return { ok: false, res: mapStoreErr(new Error(aborted.reason)) };
  } catch (err) {
    return { ok: false, res: mapStoreErr(err) };
  }
  await drainAndReleaseRun(
    rc.deps.state,
    existing.runId,
    () => rc.deps.hooks?.onAbort?.({ runId: existing.runId, sessionId: rc.rootSessionId, ...rc.agentOpt }),
  );
  return { ok: true };
}

function claimOwnershipForAbort(store: SqliteStateStore, run: RunRecord, rc: ResolvedExecContext): void {
  if (ownsRunNow(store, run, rc)) return;
  store.takeoverRunLease(
    run.runId,
    rc.rootSessionId,
    rc.pid,
    DEFAULT_LEASE_MS,
    run.state === 'PAUSED' ? () => false : undefined,
  );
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
  const storeRes = await getStore(rc.ctx.workspaceRoot, rc.deps.state, rc.deps.config, true);
  if (!storeRes.ok) return storeRes.res;
  const store = storeRes.store;
  if (!store) return fail('INFRA_UNHEALTHY', 'Unable to open BerryCode state store.');
  const ready = await prepareStartRun(store, rc);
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
  recordRootAgentSession(rc);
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

function recordRootAgentSession(rc: ResolvedExecContext): void {
  const aid = rc.agentOpt.agent?.id;
  if (aid && aid !== rc.rootSessionId) {
    rc.deps.state.childToRootSession.set(aid, rc.rootSessionId);
  }
}

function evictOtherRunSessions(state: BerrycodeRuntimeState, runId: string, keepSid: string): void {
  const evicted = new Set<string>();
  for (const [sid, b] of [...state.sessionToRun]) {
    if (b.runId === runId && sid !== keepSid) {
      state.sessionToRun.delete(sid);
      evicted.add(sid);
    }
  }
  if (evicted.size === 0) return;
  for (const [k, v] of [...state.childToRootSession]) {
    if (!evicted.has(v)) continue;
    if (k === keepSid) state.childToRootSession.delete(k);
    else state.childToRootSession.set(k, keepSid);
  }
}

async function handleResume(
  mode: 'exec' | 'replan',
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  // V2-R3 S2: refuse tampered resume before lease takeover.
  const tampered = run.pauseReason === 'CONTROL_PLANE_TAMPERED';
  if (tampered) {
    return fail(
      'CONTROL_PLANE_TAMPERED',
      `Run ${run.runId} is PAUSED(CONTROL_PLANE_TAMPERED): resume is refused. Run \`berrycode status\` / \`berrycode rollback\` offline, ` +
        'or send `/berry abort` to release the session.',
    );
  }
  const crashed = run.state !== 'PAUSED' && (run.ownerSessionId !== rc.rootSessionId || store.isLeaseTakeable(run));
  let taken: RunRecord;
  try {
    taken = store.takeoverRunLease(run.runId, rc.rootSessionId, rc.pid, DEFAULT_LEASE_MS);
  } catch (err) {
    return mapStoreErr(err);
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
  // W103: SCOPING pause can only resume_replan.
  const replan = mode === 'replan' || origin === 'SCOPING';
  const tr = applyFsmTransition(
    store,
    taken.runId,
    { type: replan ? 'resume_replan' : 'resume_exec' },
    true,
    {},
    { pauseReason: null },
  );
  if (!tr.ok) return fail(tr.code, tr.reason);
  resetC5IfPositiveTransition(rc.deps.state, taken.runId, tr.event, undefined, taken.workspaceTreeEpoch);
  evictOtherRunSessions(rc.deps.state, taken.runId, rc.rootSessionId);
  store.addWorkspaceScope(taken.workspaceRoot);
  rc.deps.state.stores.set(taken.workspaceRoot, store);
  rc.deps.state.latchSessionRun(rc.rootSessionId, taken.runId, taken.workspaceRoot, taken.tier);
  recordRootAgentSession(rc);
  rc.deps.state.pauseReasons.delete(taken.runId);
  rc.deps.state.turnStopInterventions.delete(taken.runId);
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

export function inFlightWriterGate(state: BerrycodeRuntimeState, runId: string): CommandResult | null {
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

const WRITER_DRAIN_MS = 1_500;
const WRITER_DRAIN_TICK_MS = 25;

export async function awaitWritersDrained(state: BerrycodeRuntimeState, runId: string): Promise<void> {
  const deadline = Date.now() + WRITER_DRAIN_MS;
  while ((state.activeBackgroundWriters.get(runId)?.size ?? 0) > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WRITER_DRAIN_TICK_MS));
  }
}

export async function isWorkspaceCleanForCancel(ws: string): Promise<boolean> {
  try {
    return (await listDirtyPaths(ws)).every((d) => d.status === '!');
  } catch {
    return true;
  }
}

export async function drainAndReleaseRun(
  state: BerrycodeRuntimeState,
  runId: string,
  hook?: () => Promise<void> | void,
  extraSid?: string,
): Promise<void> {
  await hook?.();
  await awaitWritersDrained(state, runId);
  if (extraSid) state.clearSessionRun(extraSid);
  for (const [sid, b] of [...state.sessionToRun]) {
    if (b.runId === runId) state.clearSessionRun(sid);
  }
  await state.awaitRunReleased(runId);
}

function handleIdempotentPaused(run: RunRecord, state: BerrycodeRuntimeState): CommandResult {
  const reason = run.pauseReason ?? state.pauseReasons.get(run.runId) ?? 'HUMAN_PAUSE';
  state.pauseReasons.set(run.runId, reason);
  if (reason === 'CONTROL_PLANE_TAMPERED') {
    return fail(
      'CONTROL_PLANE_TAMPERED',
      `Run ${run.runId} is PAUSED(CONTROL_PLANE_TAMPERED): run \`berrycode status\` / \`berrycode rollback\` offline, or \`/berry abort\`.`,
    );
  }
  return {
    ok: true,
    text: `Run ${run.runId} is already PAUSED (${reason}); nothing to do. Use /berry resume to continue or /berry abort to end it.`,
  };
}

async function precheckCancel(run: RunRecord, rc: ResolvedExecContext): Promise<CommandResult | null> {
  const gate = inFlightWriterGate(rc.deps.state, run.runId);
  if (gate) return gate;
  if (!(await isWorkspaceCleanForCancel(rc.ws))) {
    return fail('GUARD_BLOCKED', '存在未回滚脏变更，先回滚再 cancel');
  }
  return null;
}

export function checkStopEvent(run: RunRecord, ev: RunEvent): CommandResult | null {
  if (allowedEventsFrom(run.state).includes(ev.type)) return null;
  return fail('INVALID_TRANSITION', `${run.state} 不接受 ${ev.type}；可用：${allowedEventsFrom(run.state).join(', ')}`);
}

async function handleStopLifecycle(
  kind: 'pause' | 'cancel' | 'abort',
  store: SqliteStateStore,
  run: RunRecord,
  rc: ResolvedExecContext,
): Promise<CommandResult> {
  if (kind === 'pause' && run.state === 'PAUSED') return handleIdempotentPaused(run, rc.deps.state);
  const ev: RunEvent = kind === 'pause' ? pauseEventFor(run.state, 'HUMAN_PAUSE') : { type: kind };
  const blockedEv = checkStopEvent(run, ev);
  if (blockedEv) return blockedEv;
  if (kind === 'cancel') {
    const blocked = await precheckCancel(run, rc);
    if (blocked) return blocked;
  }
  const takeoverFailure = takeoverExpiredLease(store, run, rc);
  if (takeoverFailure) return takeoverFailure;
  const meta = kind === 'pause' ? { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' } : {};
  let tr: TransitionResult;
  try {
    tr = applyFsmTransition(
      store,
      run.runId,
      ev,
      true,
      meta,
      kind === 'pause' ? { pauseReason: 'HUMAN_PAUSE' } : undefined,
    );
  } catch (err) {
    return mapStoreErr(err);
  }
  if (!tr.ok) return fail(tr.code, tr.reason);
  const hookArgs = { runId: run.runId, sessionId: rc.rootSessionId, ...rc.agentOpt };
  if (kind === 'pause') {
    rc.deps.state.pauseReasons.set(run.runId, 'HUMAN_PAUSE');
    await rc.deps.hooks?.onPause?.(hookArgs);
  } else {
    const h = kind === 'cancel' ? rc.deps.hooks?.onCancel : rc.deps.hooks?.onAbort;
    await drainAndReleaseRun(rc.deps.state, run.runId, () => h?.(hookArgs), rc.rootSessionId);
  }
  const outcomeSuffix = tr.outcome ? ` (${tr.outcome})` : '';
  return { ok: true, text: `Transitioned run ${run.runId}: ${tr.from} -> ${tr.to}${outcomeSuffix}.` };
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

function resolveExecContext(ctx: CommandExecContext, deps: CommandDeps): ResolvedExecContext {
  const rootSessionId = deps.state.resolveRootSession(ctx.sessionId);
  const binding = deps.state.sessionToRun.get(rootSessionId);
  return {
    ctx,
    deps,
    rootSessionId,
    pid: ctx.pid ?? process.pid,
    binding,
    ws: binding?.workspaceRoot ?? ctx.workspaceRoot,
    agentOpt: ctx.agent ? { agent: ctx.agent } : {},
  };
}

export async function startBerryRun(
  parsed: Extract<ParsedBerryCommand, { readonly kind: 'start' }>,
  ctx: CommandExecContext,
  deps: CommandDeps,
): Promise<CommandResult> {
  return handleStart(parsed, resolveExecContext(ctx, deps));
}

export async function executeBerryCommand(
  rawInput: string,
  ctx: CommandExecContext,
  deps: CommandDeps,
): Promise<CommandResult> {
  const parsed = parseBerryCommand(rawInput);
  if (parsed.kind === 'help') return { ok: true, text: USAGE_HELP };
  if (parsed.kind === 'invalid') return fail('GUARD_BLOCKED', parsed.detail);

  const rc = resolveExecContext(ctx, deps);
  const { binding, rootSessionId } = rc;

  const statelessRes = await handleStatelessCommand(parsed, rc);
  if (statelessRes) return statelessRes;

  const storeRes = await getStore(rc.ws, deps.state, deps.config, false);
  if (!storeRes.ok) return storeRes.res;
  const store = storeRes.store;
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
              'Begin with berry_plan(preflight) using berry-scope. Resolve any waiting clarification before lock_plan and execution.',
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
/** v3.1.0 swapped the two T3 names: `/ultracode` now starts T3 without
 * context amplification. A caller who still expects the amplified mode would
 * otherwise be silently downgraded, so a successful bare `/ultracode` start
 * says which command carries amplification. */
const RENAMED_ULTRACODE_NOTICE =
  'Note: since v3.1.0 `/ultracode` starts T3 WITHOUT context amplification; `/superctx` is the amplified mode.';

function appendRenameNotice(prefix: string, text: string): string {
  if (prefix !== '/ultracode') return text;
  return text.includes('/superctx') ? text : `${text}\n\n${RENAMED_ULTRACODE_NOTICE}`;
}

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
          const text = appendRenameNotice(prefix, res.text);
          if (execCtx.reply) await execCtx.reply(text);
          return text;
        };

      const defs = [
        {
          definitionId: 'dsh-berrycode:berry',
          name: 'berry',
          description: 'BerryCode Deep-Track & UltraCode commands',
          usage: USAGE_HELP,
          input: {
            hint: '[<objective>|ultracode|superctx|status|amend|assess|pause|resume|export|selftest]',
            attachments: false,
          },
          handler: buildCommandHandler(cmdCtx, '/berry', deps),
          execute: runWith('/berry'),
        },
        {
          definitionId: 'dsh-berrycode:ultracode',
          name: 'ultracode',
          description: 'Start BerryCode T3 autonomous run without context amplification',
          usage: '/ultracode <objective> [--budget <usd>] [--hours <n>]',
          input: { hint: '<objective> [--budget <usd>] [--hours <n>]', attachments: false },
          handler: buildCommandHandler(cmdCtx, '/ultracode', deps),
          execute: runWith('/ultracode'),
        },
        {
          definitionId: 'dsh-berrycode:superctx',
          name: 'superctx',
          description: 'Start BerryCode T3 autonomous run with a proven context amplification route',
          usage: '/superctx <objective> [--budget <usd>] [--hours <n>]',
          input: { hint: '<objective> [--budget <usd>] [--hours <n>]', attachments: false },
          handler: buildCommandHandler(cmdCtx, '/superctx', deps),
          execute: runWith('/superctx'),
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
