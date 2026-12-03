/**
 * 写前 R1–R4 / PTY / RCE MCP 守卫、无条件 tools/execute O(dirty) 对账与子代理守卫继承（Layer 2）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §4.2 / §6.1。
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import {
  createC5TrackState,
  evaluateWrite,
  normalizePosixPath,
  recordC5FirewallBlock,
  recordC5NoProgress,
  resetC5FirewallOnPositiveProgress,
  sha256Hex,
  type BerryErrorCode,
  type FirewallDecision,
  type FirewallViolationCode,
  type PauseReason,
  type PostDispatchReconcileInput,
  type PostDispatchReconcileResult,
  type PreDispatchSnapshot,
  type WorkspaceGitPort,
} from '@berrycode/core';
import {
  ControlPlaneTamperedError,
  resolveSafePath,
  type SqliteStateStore,
} from '@berrycode/engines';
import { isWeakSandbox, resolveAgentService } from '../capabilities.js';
import {
  dshAgentParentId,
  dshAgentSessionId,
  unwrapDshAgent,
  type DshAgent,
  type DshContext,
  type DshDisposable,
  type DshPreExecuteDecision,
  type DshServiceMap,
  type DshToolExecution,
  type DshToolGuardDecision,
  type DshToolResult,
} from '../dsh-types.js';
import {
  pauseRunInStore,
  type BerrycodeRuntimeState,
  type BerrycodeServiceImpl,
  type SessionRunBinding,
  type WriterScope,
} from '../service.js';
import {
  buildV2StateWritePolicy,
  extractAllTargetPaths,
  mergeGovernanceForbiddenGlobs,
  readOracleLocksViaStore,
  resolveEffectiveShellCwd,
  validateScopingTargetPath,
} from '../v2-enforcement.js';
// reason: SECURITY_GUARD_REGRESSION — binding and reviewer checks moved unchanged to firewall-session-scope.ts.
import { ownsToolExecution, resolveBinding, resolveChildPolicyForExec } from './firewall-session-scope.js';
import { checkDraftRepairWrites } from './draft-repair-gate.js';
import { armDispatchGuard, buildWriteIntent, isCacheToken, isGuardCacheHit, rememberPreDecision, type GuardEvalCacheEntry } from './firewall-exec-identity.js';
import { recordPendingGitHeadRestore, recordPendingGitUndo } from './firewall-git-undo.js';
import { isPendingReadonlyChild } from './workflow-readonly-surface.js';
import {
  detectShellR1,
  expandEnvPath,
  extractResultText,
  joinRaw,
  listBaseCommitFiles,
  checkHardlinkAlias,
  closureCoveredPaths,
  findLockedBaselineDrift,
  foldPath,
  isCaseInsensitiveFs,
  loadClaimLockedBaseline,
  normalizeC5Detail,
  recordRootAgentBinding,
  resolveRootRealpath,
  snapArgs,
  toCanonicalBaseRelPath,
} from './firewall-helpers.js';
import { checkDetachedForegroundJob, checkShellExecution } from './firewall-shell-gates.js';
import { shellPolicyField } from './firewall-shell-policy.js';

import { opaqueWriteDecision } from './firewall-mcp-writes.js';

export { listBaseCommitFiles, toCanonicalBaseRelPath };

export const READ_ONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'list_agents',
  'get_goal',
  'job_list',
  'job_output',
  'structured_output',
  'web_search',
  'web_fetch',
  'ask_user_question',
]);

export const PERSISTENT_PTY_TOOLS: readonly RegExp[] = [
  /(?:^|[^a-z0-9])(?:(?:pty|terminal|tty)(?:[^a-z0-9]|$)|bash[_-]persistent(?:[^a-z0-9]|$))/i,
];

export const HIGH_RISK_RCE_MCP_TOOLS: readonly RegExp[] = [
  /(?:^|[^a-z0-9])(?:js|eval|exec(?:ute)?|run_?code|repl|shell|bash|python|node|script)(?:[^a-z0-9]|$)/i,
];

const isPersistentPtyTool = (n: string): boolean => PERSISTENT_PTY_TOOLS.some((re) => re.test(n));

const isHighRiskRceMcpTool = (n: string): boolean =>
  /^mcp__/i.test(n) && HIGH_RISK_RCE_MCP_TOOLS.some((re) => re.test(n));

// The verb must open the tool-name segment (after the last `__`) and end at `_` or end of name;
// substring hits such as "get" in write_target or "list" in update_blacklist are not read-only.
const SAFE_READ_ONLY_MCP_RE =
  /^mcp__(?:.+__)?(?:read|get|list|search|query|find|fetch|describe|inspect|stat|view|show|status)(?:_[a-z0-9-]+)*$/i;

const NON_FS_CONTROL_TOOLS = new Set(['update_goal', 'create_goal', 'todo_write']);
/** R5：宿主自有的交互式 MCP 别名（capabilities.ts 的 ASK_USER_TOOLS），不是不透明写。 */
const HOST_INTERACTIVE_MCP_TOOLS = new Set(['mcp__hapi__ask_user_question']);

const isReadOnlyToolName = (name: string): boolean =>
  READ_ONLY_TOOL_ALLOWLIST.has(name) ||
  NON_FS_CONTROL_TOOLS.has(name) ||
  HOST_INTERACTIVE_MCP_TOOLS.has(name) ||
  SAFE_READ_ONLY_MCP_RE.test(name);

const isSafeReadOnlyMcp = (name: string): boolean => SAFE_READ_ONLY_MCP_RE.test(name);

const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = /^(?:(?:ba|z|k|c|da|fi|a)?sh|pwsh|powershell|shell|cmd|command)$/i;
const HOST_INTERNAL_TOOLS = new Set(['berry_plan', 'berry_step', 'berry_recall']);
const R1_CODES: ReadonlySet<FirewallViolationCode> = new Set(['R1_CONTROL_PLANE', 'R1_CREDENTIAL']);
const DRIFT_CODES: ReadonlySet<FirewallViolationCode> = new Set(['R2_OUT_OF_LEASE', 'R2_NON_GOAL']);

export const MAX_CONSECUTIVE_FIREWALL_BLOCKS = 6;

const scopeGuidance = (policy: ActiveRunPolicy | null, includeForbidden = true): string => {
  const parts: string[] = [];
  if (policy?.allowedWriteGlobs.length) {
    parts.push(`allowedWriteGlobs=[${policy.allowedWriteGlobs.join(', ')}]`);
  }
  if (includeForbidden && policy?.forbiddenGlobs.length) {
    parts.push(`forbiddenGlobs=[${policy.forbiddenGlobs.join(', ')}]`);
  }
  return parts.length > 0 ? ` (Stay within active scope: ${parts.join('; ')})` : '';
};

const DISPATCHED_SNAPSHOTS_SYMBOL = Symbol.for('dsh-berrycode.dispatchedSnapshots');

type StateWithSnapshots = BerrycodeRuntimeState & {
  [DISPATCHED_SNAPSHOTS_SYMBOL]?: Map<string | symbol, PreDispatchSnapshot>;
};

const getRetainedDispatchedSnapshots = (state: BerrycodeRuntimeState): Map<string | symbol, PreDispatchSnapshot> =>
  ((state as StateWithSnapshots)[DISPATCHED_SNAPSHOTS_SYMBOL] ??= new Map<string | symbol, PreDispatchSnapshot>());

export interface LockedPathsOverride {
  readonly lockedTestPaths?: readonly string[];
  readonly lockedClosurePaths?: readonly string[];
}

export interface FirewallReconcileNotice {
  readonly runId: string;
  readonly tool: string;
  readonly token: string;
  readonly result: PostDispatchReconcileResult;
  readonly invalidatedOracles: readonly string[];
  readonly controlPlaneTampered: boolean;
}

export interface FirewallBridgeDeps {
  readonly state: BerrycodeRuntimeState;
  readonly service?: BerrycodeServiceImpl;
  readonly gitEngine: WorkspaceGitPort;
  readonly ctx?: DshContext;
  readonly dshHome?: string;
  readonly homeDir?: string;
  readonly allowPersistentPtyAsWriter?: boolean;
  readonly listPersistentPtyIds?: () => readonly string[];
  readonly ptyScanned?: Set<string>;
  readonly dispatchedSnapshots?: Map<string | symbol, PreDispatchSnapshot>;
  readonly consecutiveBlocks?: Map<string, number>;
  readonly getLockedPaths?: (runId: string) => LockedPathsOverride;
  readonly onReconciled?: (notice: FirewallReconcileNotice) => void;
  readonly onHostToolSuccess?: (exec: DshToolExecution) => void;
}

export interface FirewallPostExecHandle {
  readonly dispatchedSnapshots: Map<string | symbol, PreDispatchSnapshot>;
  readonly dispose: () => void;
}

export interface ActiveRunPolicy {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly store: SqliteStateStore | undefined;
  readonly forbiddenGlobs: readonly string[];
  readonly allowedWriteGlobs: readonly string[];
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosurePaths: readonly string[];
  readonly denyAllWrites: boolean;
  readonly denyBackgroundWriters: boolean;
  readonly scopingNewTestsOnly: boolean;
  readonly denyExistingPaths: ReadonlySet<string>;
  /** Pre-red draft tests editable by the active unit; writes go through the bounded repair gate. */
  readonly draftTestPaths?: readonly string[];
  readonly stateBlockReason?: string;
  readonly tampered?: string;
  readonly noLease?: boolean;
  /** R3：SCOPING 下基线提交清单不可得（git ls-tree 失败 / 无 base sha）——现有文件无法判定，失败关闭。 */
  readonly scopingBaseUnavailable?: boolean;
  /** R3-F4：Run 关闭后的最终对账（IDLE 也执行，任何变更都按 deny-all 判定）。 */
  readonly finalReconcile?: boolean;
}

type MakeBlockFn = (
  reason: string,
  code: BerryErrorCode,
  extra?: Record<string, unknown>,
) => NonNullable<DshToolGuardDecision>;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') &&
  v !== null &&
  typeof (v as { then?: unknown }).then === 'function';

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

const isRealDshExec = (exec: DshToolExecution): boolean =>
  typeof exec.token === 'symbol' || Boolean(exec.agent?.session);

const block = (
  reason: string,
  code: BerryErrorCode,
  extra?: Record<string, unknown>,
  strict = false,
): NonNullable<DshToolGuardDecision> => {
  const info: Record<string, unknown> = {
    name: 'BerrycodeFirewallError',
    code,
    ...(reason ? { reason } : {}),
  };
  if (!strict && extra) Object.assign(info, extra);
  return { reason, info };
};

const makeToolFailure = (
  text: string,
  code: BerryErrorCode,
  strict = false,
): DshToolResult => ({
  isError: true,
  content: strict ? [{ type: 'text' as const, text }] : text,
  error: { message: text, info: { name: 'BerrycodeFirewallError', code } },
});

const SYMBOL_TOKEN_IDS = new Map<symbol, string>();
const SYMBOL_TOKEN_ID_CAP = 1024;
let symbolTokenSeq = 0;

/** Stable per-execution id for symbol tokens; never collapses distinct executions to a constant. */
const symbolTokenId = (tok: symbol): string => {
  const known = SYMBOL_TOKEN_IDS.get(tok);
  if (known) return known;
  symbolTokenSeq += 1;
  const id = `sym:${symbolTokenSeq}`;
  if (SYMBOL_TOKEN_IDS.size >= SYMBOL_TOKEN_ID_CAP) {
    SYMBOL_TOKEN_IDS.delete(SYMBOL_TOKEN_IDS.keys().next().value!);
  }
  SYMBOL_TOKEN_IDS.set(tok, id);
  return id;
};

/** C5 dedup key for one tool execution: callId, then string token, then a stable id per symbol token. */
export function execTokenKey(exec: { readonly callId?: string; readonly token?: string | symbol }): string | undefined {
  const call = nonEmpty(exec.callId);
  if (call) return call;
  if (typeof exec.token === 'string' && exec.token.length > 0) return exec.token;
  return typeof exec.token === 'symbol' ? symbolTokenId(exec.token) : undefined;
}

const execIdStr = (exec: DshToolExecution): string => execTokenKey(exec) ?? `anon:${(symbolTokenSeq += 1)}`;

/** R3-C2：C5 键里的「参数形状」= 参数键集合（不含值），同工具同形状同归一化报错才算同一键。 */
const argsShapeOf = (exec: DshToolExecution): string =>
  Object.keys(exec.arguments ?? {})
    .sort()
    .join(',');

const decisionFromExt = (
  extId: string,
  tool: string,
  res: FirewallDecision,
  strict = false,
): DshToolGuardDecision =>
  res.ok
    ? undefined
    : block(
        res.violations.map((v) => `${v.code}(${v.path}): ${v.detail}`).join('; ') ||
          `Blocked by guard "${extId}"`,
        'FIREWALL_BLOCKED',
        { tool, guardId: extId, violations: res.violations },
        strict,
      );

export function extractTargetPaths(exec: DshToolExecution): readonly string[] {
  return extractAllTargetPaths(exec);
}

const trackBgWriter = (state: BerrycodeRuntimeState, runId: string, id: string): void => {
  const s = state.activeBackgroundWriters.get(runId) ?? new Set<string>();
  s.add(id);
  state.activeBackgroundWriters.set(runId, s);
};

const ptyWriterKey = (exec: DshToolExecution): string => {
  const args = exec.arguments ?? {};
  for (const cand of [args.terminal_id, args.sessionId, args.session_id, args.pty_id, args.id]) {
    const s = nonEmpty(cand);
    if (s) return s;
  }
  return execIdStr(exec);
};

/** Run 启动前也要登记写者：工作区键取自已绑定 Run 或 agent 根目录，未知则 ''（fail-closed 播入所有 Run）。 */
const noteLiveWriter = (state: BerrycodeRuntimeState, exec: DshToolExecution): void => {
  const id = isPersistentPtyTool(exec.name)
    ? `pty:${ptyWriterKey(exec)}`
    : exec.arguments?.run_in_background === true
      ? `bg:${execIdStr(exec)}`
      : null;
  if (!id) return;
  for (const sid of [exec.sessionId, dshAgentSessionId(exec.agent)]) {
    if (!sid) continue;
    const b = state.sessionToRun.get(state.resolveRootSession(sid));
    if (b) {
      state.noteWorkspaceWriter(b.workspaceRoot, id);
      return;
    }
  }
  const fallbackWs =
    exec.agent?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? exec.agent?.cwd ?? exec.cwd;
  state.noteWorkspaceWriter(fallbackWs, id);
};

function extractShellArgv(exec: DshToolExecution): readonly string[] {
  const args = exec.arguments ?? {};
  if (Array.isArray(args.argv)) return args.argv.map(String).filter(Boolean);
  const cmd = nonEmpty(args.command) ?? nonEmpty(args.cmd) ?? nonEmpty(args.script);
  return cmd ? [exec.name === 'pwsh' ? 'pwsh' : 'bash', '-c', cmd] : [];
}

// berry-allow: SECURITY_GUARD_REGRESSION moved to service.pauseRunInStore (shared by stop-gate) — same guards, one home.
const pauseRunWithReason = (
  state: BerrycodeRuntimeState,
  store: SqliteStateStore | undefined,
  runId: string,
  reason: PauseReason,
  detail: string,
): boolean => pauseRunInStore(state, store, runId, reason, { detail });

export function recordFirewallBlock(
  _blocks: Map<string, number> | undefined,
  state: BerrycodeRuntimeState,
  store: SqliteStateStore | undefined,
  runId: string,
  detail: string,
  tokenKey?: string,
  tool = '',
  argsShape?: string,
): string | null {
  const cur = state.c5Tracks.get(runId) ?? createC5TrackState();
  const key = sha256Hex(normalizeC5Detail(detail, tool, argsShape ?? '')).slice(0, 16);
  const res = recordC5FirewallBlock(cur, key, tokenKey);
  state.c5Tracks.set(runId, res.next);
  if (!res.tripped) return null;
  const why = res.budgetExhausted
    ? `run block budget exhausted (${res.next.totalBlocks} blocks, no FSM progress)`
    : `${res.totalCount} consecutive firewall blocks (same=${res.sameCount}, total=${res.totalCount})`;
  const msg = `Paused after ${why}; last: ${detail}`;
  return pauseRunWithReason(state, store, runId, 'C5_DEADLOCK', msg)
    ? `[C5_DEADLOCK] Run ${runId} paused after ${why}. Stop retrying blocked actions and wait for human /berry status, /berry amend, or /berry resume.`
    : null;
}

const pauseRunTampered = (
  state: BerrycodeRuntimeState,
  store: SqliteStateStore | undefined,
  runId: string,
  detail: string,
): void => {
  pauseRunWithReason(state, store, runId, 'CONTROL_PLANE_TAMPERED', detail);
};

function buildStoredRunPolicy(
  deps: FirewallBridgeDeps,
  binding: Pick<SessionRunBinding, 'runId' | 'workspaceRoot'>,
  store: SqliteStateStore,
  ov: LockedPathsOverride | undefined,
  allowIdle = false,
  checkBaselineDrift = true,
): ActiveRunPolicy | null {
  const snap = store.runInShortTx((tx) => ({
    run: tx.getRun(binding.runId),
    requirements: tx.listRequirements(binding.runId),
    units: tx.listUnits(binding.runId),
    oracles: tx.listOracles(binding.runId),
  }));
  if (!snap.run || (snap.run.state === 'IDLE' && !allowIdle)) return null;

  const forbiddenGlobs = snap.requirements
    .filter((r) => r.status === 'active')
    .flatMap((r) => r.forbiddenGlobs ?? []);
  const liveUnits = snap.units.filter((u) => u.status !== 'retired');
  const activeUnit = snap.run.activeUnitId
    ? liveUnits.find((u) => u.unitId === snap.run?.activeUnitId)
    : undefined;
  const baseFiles = listBaseCommitFiles(binding.workspaceRoot, snap.run.baseCommitSha);
  const locks = readOracleLocksViaStore({
    store,
    runId: binding.runId,
    oracles: snap.oracles,
    repoRoot: binding.workspaceRoot,
    baseFiles,
    ...(ov?.lockedTestPaths ? { overrideLockedTests: ov.lockedTestPaths } : {}),
    ...(ov?.lockedClosurePaths ? { overrideLockedClosure: ov.lockedClosurePaths } : {}),
    ...(activeUnit?.reqIds ? { activeUnitReqIds: activeUnit.reqIds } : {}),
    toCanonicalRel: toCanonicalBaseRelPath,
  });
  const stPol = buildV2StateWritePolicy({
    state: snap.run.state,
    activeUnit,
    pauseReason: snap.run.pauseReason ?? deps.state.pauseReasons.get(binding.runId) ?? null,
    draftTestPaths: locks.draftTestPaths,
  });
  const denyExisting = new Set<string>([
    ...(baseFiles ?? []),
    ...(deps.state.runWipBaselines.get(binding.runId) ?? []),
    ...locks.lockedTestPaths,
    ...locks.lockedClosurePaths,
  ]);
  // R3-F3：claim_unit 持久化的锁定文件 sha256 基线；在两次派发之间（分离守护进程 / 人工）被改即控制面篡改，失败关闭。
  const claimBaseline = loadClaimLockedBaseline(store, binding.runId);
  // berry_step / berry_plan 自带 submit 时的闭包哈希与 W103 TOCTOU 验证（可恢复），宿主工具不在写前判定里以 CONTROL_PLANE_TAMPERED 抢占。
  const covered = closureCoveredPaths(store.getOracleMetaMap(binding.runId));
  const drifted = claimBaseline && checkBaselineDrift ? findLockedBaselineDrift(binding.workspaceRoot, claimBaseline, covered) : [];
  if (drifted.length > 0) {
    const msg = `locked file${drifted.length > 1 ? 's' : ''} changed outside a wrapped dispatch since claim_unit: ${drifted.slice(0, 5).join(', ')}`;
    pauseRunTampered(deps.state, store, binding.runId, msg);
    return tamperedPolicy(binding, store, msg);
  }
  return {
    runId: binding.runId,
    workspaceRoot: binding.workspaceRoot,
    store,
    forbiddenGlobs,
    allowedWriteGlobs: stPol.allowedWriteGlobs,
    lockedTestPaths: locks.lockedTestPaths,
    lockedClosurePaths: locks.lockedClosurePaths,
    denyAllWrites: stPol.denyAllWrites,
    denyBackgroundWriters: stPol.denyBackgroundWriters,
    scopingNewTestsOnly: stPol.scopingNewTestsOnly,
    denyExistingPaths: denyExisting,
    draftTestPaths: locks.draftTestPaths,
    ...(stPol.scopingNewTestsOnly && baseFiles === null ? { scopingBaseUnavailable: true } : {}),
    ...(stPol.reason ? { stateBlockReason: stPol.reason } : {}),
    ...(stPol.mode === 'executing_no_lease' ? { noLease: true } : {}),
  };
}

function tamperedPolicy(
  binding: Pick<SessionRunBinding, 'runId' | 'workspaceRoot'>,
  store: SqliteStateStore,
  msg: string,
): ActiveRunPolicy {
  return {
    runId: binding.runId,
    workspaceRoot: binding.workspaceRoot,
    store,
    forbiddenGlobs: [],
    allowedWriteGlobs: [],
    lockedTestPaths: [],
    lockedClosurePaths: [],
    denyAllWrites: true,
    denyBackgroundWriters: true,
    scopingNewTestsOnly: false,
    denyExistingPaths: new Set(),
    tampered: msg,
  };
}

function loadActiveRunPolicy(
  deps: FirewallBridgeDeps,
  exec: DshToolExecution,
): ActiveRunPolicy | null {
  const binding = resolveBinding(deps.state, exec);
  if (!binding || binding.tier < 2) return null;
  const store = deps.state.stores.get(binding.workspaceRoot);
  const ov = deps.getLockedPaths?.(binding.runId);
  if (!store) {
    return {
      runId: binding.runId,
      workspaceRoot: binding.workspaceRoot,
      store: undefined,
      forbiddenGlobs: mergeGovernanceForbiddenGlobs([]),
      allowedWriteGlobs: [],
      lockedTestPaths: ov?.lockedTestPaths ?? [],
      lockedClosurePaths: ov?.lockedClosurePaths ?? [],
      denyAllWrites: false,
      denyBackgroundWriters: false,
      scopingNewTestsOnly: false,
      denyExistingPaths: new Set(),
    };
  }
  try {
    return buildStoredRunPolicy(deps, binding, store, ov, false, !HOST_INTERNAL_TOOLS.has(exec.name));
  } catch (err) {
    const isTamper =
      err instanceof ControlPlaneTamperedError ||
      (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
    if (isTamper) {
      const msg = err instanceof Error ? err.message : String(err);
      pauseRunTampered(deps.state, store, binding.runId, msg);
      return tamperedPolicy(binding, store, msg);
    }
    throw err;
  }
}

function scanPersistentPtyWriters(activePolicy: ActiveRunPolicy, deps: FirewallBridgeDeps): void {
  if (!deps.listPersistentPtyIds || !deps.ptyScanned) return;
  if (deps.ptyScanned.has(activePolicy.runId)) return;
  deps.ptyScanned.add(activePolicy.runId);
  for (const id of deps.listPersistentPtyIds()) {
    trackBgWriter(deps.state, activePolicy.runId, `pty:${id}`);
  }
}

function checkActivePolicyRestrictions(
  exec: DshToolExecution,
  activePolicy: ActiveRunPolicy,
  deps: FirewallBridgeDeps,
  mkBlock: MakeBlockFn,
): DshToolGuardDecision {
  if (activePolicy.tampered && !READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) {
    return mkBlock(activePolicy.tampered, 'CONTROL_PLANE_TAMPERED', { tool: exec.name });
  }
  if (isHighRiskRceMcpTool(exec.name)) {
    return mkBlock(`High-risk RCE MCP tool "${exec.name}" is blocked during an active Run`, 'FIREWALL_BLOCKED', {
      tool: exec.name,
    });
  }
  scanPersistentPtyWriters(activePolicy, deps);
  if (isPersistentPtyTool(exec.name)) {
    if (!deps.allowPersistentPtyAsWriter) {
      return mkBlock(`Persistent PTY tool "${exec.name}" is blocked during an active Run`, 'FIREWALL_BLOCKED', {
        tool: exec.name,
      });
    }
    trackBgWriter(deps.state, activePolicy.runId, `pty:${ptyWriterKey(exec)}`);
  }
  if (/(?:^|__)update_goal$/.test(exec.name) && exec.arguments?.action === 'complete') {
    return mkBlock(
      'Cannot mark goal complete while a Berrycode Run is active; use berry_step(close)',
      'GUARD_BLOCKED',
      { tool: exec.name },
    );
  }
  if (activePolicy.denyBackgroundWriters && exec.arguments?.run_in_background === true) {
    return mkBlock(
      `Background execution forbidden in current state (${activePolicy.stateBlockReason ?? 'restricted'})`,
      'FIREWALL_BLOCKED',
      { tool: exec.name },
    );
  }
  // berry-allow: SECURITY_GUARD_REGRESSION MCP opaque-write / shell-arg gates moved to firewall-mcp-writes.ts — same checks, one home.
  const opaque = opaqueWriteDecision(exec, activePolicy, isReadOnlyToolName, extractTargetPaths, mkBlock);
  if (opaque) return opaque;
  return undefined;
}

interface PathCheckContext {
  readonly exec: DshToolExecution;
  readonly activePolicy: ActiveRunPolicy | null;
  readonly isReadOnly: boolean;
  readonly needsBoundaryCheck: boolean;
  readonly homeDir: string;
  readonly dshHome: string;
  readonly realHomeDir: string;
  readonly realDshHome: string;
  readonly realRepoRoot: string;
  readonly rawBase: string;
  readonly mkBlock: MakeBlockFn;
}

function checkReadOnlyParentR1(
  raw: string,
  resolvedTarget: string,
  c: PathCheckContext,
): DshToolGuardDecision {
  if (!c.isReadOnly && c.activePolicy !== null) return undefined;
  const r1Roots = [
    `${c.realDshHome}/berrycode`,
    `${c.realHomeDir}/.ssh`,
    `${c.realHomeDir}/.aws`,
    `${c.realHomeDir}/.oppo-agent`,
    c.realHomeDir,
  ];
  const prefix = resolvedTarget === '/' ? '/' : `${resolvedTarget}/`;
  if (!r1Roots.some((p) => p === resolvedTarget || p.startsWith(prefix))) return undefined;
  return c.mkBlock(
    `R1_RESTRICTED_PARENT(${raw} -> ${resolvedTarget}): directory contains an R1-protected root`,
    'FIREWALL_BLOCKED',
    { tool: c.exec.name, violationCode: 'R1_CONTROL_PLANE' },
  );
}

function checkLeaseAndScopingRules(
  raw: string,
  resolvedTarget: string,
  safe: ReturnType<typeof resolveSafePath> | null,
  c: PathCheckContext,
): DshToolGuardDecision {
  const isMutatingUserTool = !c.isReadOnly && !HOST_INTERNAL_TOOLS.has(c.exec.name);
  if (c.activePolicy?.noLease && isMutatingUserTool) {
    return c.mkBlock(
      'R2_OUT_OF_LEASE: no active unit lease; call berry_step(claim_unit) before writing',
      'FIREWALL_BLOCKED',
      {
        tool: c.exec.name,
        policy: 'R2_OUT_OF_LEASE',
        violations: [{ code: 'R2_OUT_OF_LEASE', path: resolvedTarget, detail: 'no active unit lease' }],
      },
    );
  }
  if (c.activePolicy?.scopingBaseUnavailable && isMutatingUserTool && WRITE_TOOLS.has(c.exec.name)) {
    return c.mkBlock(
      'R2_OUT_OF_LEASE: SCOPING base-commit file listing unavailable; cannot prove the target is a new test file (fail closed)',
      'FIREWALL_BLOCKED',
      { tool: c.exec.name, policy: 'R2_OUT_OF_LEASE', violations: [{ code: 'R2_OUT_OF_LEASE', path: resolvedTarget, detail: 'base listing unavailable' }] },
    );
  }
  if (c.activePolicy?.scopingNewTestsOnly && isMutatingUserTool && WRITE_TOOLS.has(c.exec.name)) {
    const scopingErr = validateScopingTargetPath(
      resolvedTarget,
      c.realRepoRoot,
      c.activePolicy.denyExistingPaths,
    );
    if (scopingErr) {
      return c.mkBlock(`R2_OUT_OF_LEASE: ${scopingErr}`, 'FIREWALL_BLOCKED', {
        tool: c.exec.name,
        policy: 'R2_OUT_OF_LEASE',
        violations: [{ code: 'R2_OUT_OF_LEASE', path: resolvedTarget, detail: scopingErr }],
      });
    }
  }
  if (safe && (!safe.insideRepo || safe.nestedSubmodule)) {
    const msg = safe.nestedSubmodule
      ? `R2_ESCAPE(${raw}): nested git submodule boundary`
      : `R2_ESCAPE(${raw} -> ${resolvedTarget})`;
    return c.mkBlock(msg, 'FIREWALL_BLOCKED', {
      tool: c.exec.name,
      violationCode: 'R2_ESCAPE',
    });
  }
  return undefined;
}

/**
 * R3-F5：大小写不敏感文件系统（APFS / NTFS）上，锁定 / 禁区 / 允许域比较用 NFC + 大小写折叠形态再跑一遍，
 * 只采纳 R4_LOCKED_TEST / R2_NON_GOAL / R2_OUT_OF_LEASE（R1 已各自小写比较；R2_ESCAPE 两侧同步折叠无增量）。
 */
function foldedLockViolations(resolvedTarget: string, c: PathCheckContext): FirewallDecision['violations'] {
  if (!c.activePolicy) return [];
  const fw = evaluateWrite(
    { paths: [foldPath(resolvedTarget)], tool: c.exec.name },
    {
      repoRoot: foldPath(c.realRepoRoot),
      dshHome: foldPath(c.realDshHome),
      homeDir: foldPath(c.realHomeDir),
      lockedTestPaths: c.activePolicy.lockedTestPaths.map(foldPath),
      lockedClosurePaths: c.activePolicy.lockedClosurePaths.map(foldPath),
      forbiddenGlobs: c.activePolicy.forbiddenGlobs.map(foldPath),
      ...(c.activePolicy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: c.activePolicy.allowedWriteGlobs.map(foldPath) } : {}),
    },
  );
  return fw.violations.filter((v) => v.code === 'R4_LOCKED_TEST' || v.code === 'R2_NON_GOAL');
}

/** R3-F2：仓外文件的硬链接别名（经 bash `ln` 进仓再用 write 改写）。 */
function hardlinkAliasDecision(raw: string, resolvedTarget: string, c: PathCheckContext): DshToolGuardDecision {
  const alias = checkHardlinkAlias(c.realRepoRoot, resolvedTarget);
  if (!alias) return undefined;
  return c.mkBlock(
    `R4_HARDLINK_ALIAS(${raw} -> ${alias.rel}): target is a hard link (nlink=${alias.nlink}) to a file outside the base tree`,
    'FIREWALL_BLOCKED',
    { tool: c.exec.name, violations: [{ code: 'R4_HARDLINK', path: resolvedTarget, detail: 'hard-link alias outside base tree' }] },
  );
}

function evaluateSingleTargetPath(
  raw: string,
  c: PathCheckContext,
): { readonly resolvedTarget: string; readonly decision: DshToolGuardDecision } {
  const expanded = expandEnvPath(raw, c.homeDir, c.dshHome);
  const absTarget = path.isAbsolute(expanded) ? expanded : joinRaw(c.rawBase, expanded);
  const safe = c.needsBoundaryCheck ? resolveSafePath(c.realRepoRoot, absTarget) : null;
  let resolvedTarget = safe?.resolvedPath ?? '';
  if (!safe) {
    try {
      resolvedTarget = normalizePosixPath(realpathSync(absTarget).replace(/\\/g, '/'));
    } catch {
      resolvedTarget = resolveSafePath(c.realRepoRoot, absTarget).resolvedPath;
    }
  }

  const parentDecision = checkReadOnlyParentR1(raw, resolvedTarget, c);
  if (parentDecision) return { resolvedTarget, decision: parentDecision };
  const aliasDecision = c.isReadOnly ? undefined : hardlinkAliasDecision(raw, resolvedTarget, c);
  if (aliasDecision) return { resolvedTarget, decision: aliasDecision };

  const fw = evaluateWrite(
    { paths: [resolvedTarget], tool: c.exec.name },
    {
      repoRoot: c.realRepoRoot,
      dshHome: c.realDshHome,
      homeDir: c.realHomeDir,
      lockedTestPaths: c.activePolicy?.lockedTestPaths ?? [],
      lockedClosurePaths: c.activePolicy?.lockedClosurePaths ?? [],
      forbiddenGlobs: c.activePolicy?.forbiddenGlobs ?? [],
      ...(c.activePolicy && c.activePolicy.allowedWriteGlobs.length > 0
        ? { allowedWriteGlobs: c.activePolicy.allowedWriteGlobs }
        : {}),
      ...(c.activePolicy?.denyAllWrites && !c.isReadOnly ? { denyAllWrites: true } : {}),
    },
  );
  const violations = writeViolationsFor(fw, resolvedTarget, c);
  const violationDecision = violations.length > 0 ? writeViolationDecision(violations, c) : undefined;
  if (violationDecision) return { resolvedTarget, decision: violationDecision };
  return { resolvedTarget, decision: checkLeaseAndScopingRules(raw, resolvedTarget, safe, c) };
}

/** 与本次写相关的违规：无边界检查时只看 R1；否则全部，并在大小写不敏感文件系统上并入折叠比较命中。 */
function writeViolationsFor(fw: FirewallDecision, resolvedTarget: string, c: PathCheckContext): FirewallDecision['violations'] {
  const relevant = c.needsBoundaryCheck ? fw.violations : fw.violations.filter((v) => R1_CODES.has(v.code));
  // R5: the folded re-check is for write targets only — forbidden/locked zones are write zones, reads stay R1-only on every filesystem.
  const folded = c.needsBoundaryCheck && relevant.length === 0 && isCaseInsensitiveFs(c.realRepoRoot) ? foldedLockViolations(resolvedTarget, c) : [];
  return [...relevant, ...folded];
}

function writeViolationDecision(all: FirewallDecision['violations'], c: PathCheckContext): DshToolGuardDecision {
  const details = all.map((v) => `${v.code}(${v.path}): ${v.detail}`).join('; ');
  const guide = all.some((v) => DRIFT_CODES.has(v.code)) ? scopeGuidance(c.activePolicy) : '';
  return c.mkBlock(`${details}${guide}`, 'FIREWALL_BLOCKED', { tool: c.exec.name, violations: all });
}

function firstNonEmptyStr(values: readonly (string | undefined)[]): string | undefined {
  for (const v of values) {
    if (v) return v;
  }
  return undefined;
}

function resolveExecutionRoots(
  exec: DshToolExecution,
  activePolicy: ActiveRunPolicy | null,
  deps: FirewallBridgeDeps,
) {
  const homeDir = deps.homeDir ?? process.env.HOME ?? homedir();
  const dshHome = deps.dshHome ?? process.env.DSH_HOME ?? path.join(homeDir, '.dsh');
  const wdCtx = deps.ctx ?? exec.agent?.ctx;
  const wdSvc = wdCtx ? resolveAgentService<DshServiceMap['workingDirectory']>(wdCtx, 'workingDirectory', exec.agent) : undefined;
  const wdCwd = exec.agent?.session ? wdSvc?.get?.(exec.agent.session) : undefined;
  const rawRepoRoot =
    firstNonEmptyStr([
      activePolicy?.workspaceRoot,
      exec.agent?.session?.header?.cwd,
      exec.agent?.workspaceRoot,
      exec.cwd,
      exec.agent?.cwd,
    ]) ?? process.cwd();
  const realRepoRoot = resolveRootRealpath(rawRepoRoot);
  const baseDir =
    firstNonEmptyStr([wdCwd, exec.cwd, exec.agent?.session?.header?.cwd, exec.agent?.cwd]) ??
    realRepoRoot;
  return { homeDir, dshHome, wdCwd, realRepoRoot, baseDir };
}

function evaluateCoreSync(exec: DshToolExecution, deps: FirewallBridgeDeps) {
  const strict = isRealDshExec(exec);
  const mkBlock: MakeBlockFn = (r, c, e) => block(r, c, e, strict);
  const out = (
    decision: DshToolGuardDecision,
    activePolicy: ActiveRunPolicy | null = null,
    resolvedPaths: readonly string[] = [],
  ) => ({ decision, activePolicy, resolvedPaths });

  if (deps.state.ablated || !ownsToolExecution(exec, deps.state)) return out(undefined);
  recordRootAgentBinding(deps.state, exec.agent, exec.sessionId);
  if (
    resolveChildPolicyForExec(exec, deps.state) === 'readonly' &&
    !READ_ONLY_TOOL_ALLOWLIST.has(exec.name)
  ) {
    return out(
      mkBlock(`Read-only subagent cannot invoke tool "${exec.name}"`, 'FIREWALL_BLOCKED', {
        tool: exec.name,
        policy: 'readonly',
      }),
    );
  }

  const activePolicy = loadActiveRunPolicy(deps, exec);
  if (activePolicy) {
    const restriction = checkActivePolicyRestrictions(exec, activePolicy, deps, mkBlock);
    if (restriction) return out(restriction, activePolicy);
  }

  const { homeDir, dshHome, wdCwd, realRepoRoot, baseDir } = resolveExecutionRoots(
    exec,
    activePolicy,
    deps,
  );
  const { effectiveCwd: shellCwd } = resolveEffectiveShellCwd(
    exec,
    wdCwd,
    realRepoRoot,
    homeDir,
    dshHome,
  );

  if (SHELL_TOOLS.test(exec.name)) {
    // berry-allow: SECURITY_GUARD_REGRESSION shell gates (R1 / R2_ESCAPE / R4-G2 / evaluateShell) moved to firewall-shell-gates.ts — same checks, one home.
    const shellDecision = checkShellExecution(
      {
        exec,
        argv: extractShellArgv(exec),
        activeRun: activePolicy !== null,
        weakSandbox: isWeakSandbox(exec.agent, deps.ctx),
        homeDir,
        dshHome,
        shellCwd,
        realRepoRoot,
        ...shellPolicyField(activePolicy),
      },
      mkBlock,
    );
    if (shellDecision) return out(shellDecision, activePolicy);
  }

  const rawPaths = extractTargetPaths(exec);
  // R5：段锚定的只读 MCP 工具（`mcp__x__read_file`）与内置只读工具同等对待——只做 R1 检查，不被租约 / 范围规则误伤。
  const isReadOnly = READ_ONLY_TOOL_ALLOWLIST.has(exec.name) || isSafeReadOnlyMcp(exec.name);
  const resolvedPaths: string[] = [];
  if (rawPaths.length > 0 && (WRITE_TOOLS.has(exec.name) || activePolicy !== null || isReadOnly)) {
    const checkCtx: PathCheckContext = {
      exec,
      activePolicy,
      isReadOnly,
      needsBoundaryCheck: Boolean(activePolicy && !isReadOnly && !HOST_INTERNAL_TOOLS.has(exec.name)),
      homeDir,
      dshHome,
      realHomeDir: resolveRootRealpath(homeDir),
      realDshHome: resolveRootRealpath(dshHome),
      realRepoRoot,
      rawBase: path.isAbsolute(baseDir) ? baseDir : joinRaw(realRepoRoot, baseDir),
      mkBlock,
    };
    for (const raw of rawPaths) {
      const { resolvedTarget, decision } = evaluateSingleTargetPath(raw, checkCtx);
      resolvedPaths.push(resolvedTarget);
      if (decision) return out(decision, activePolicy, resolvedPaths);
    }
  }
  return out(checkDraftRepairWrites(exec, activePolicy, resolvedPaths, mkBlock), activePolicy, resolvedPaths);
}

const GUARD_EVAL_CACHE = new Map<string | symbol, GuardEvalCacheEntry>();

export function evaluateToolGuard(
  exec: DshToolExecution,
  deps: FirewallBridgeDeps,
): DshToolGuardDecision {
  const tok = isCacheToken(exec.token) ? exec.token : null;
  if (tok !== null) GUARD_EVAL_CACHE.delete(tok);
  const { decision, activePolicy, resolvedPaths } = evaluateCoreSync(exec, deps);
  if (decision || !activePolicy || READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return decision;
  const guards = deps.service?.getGuards() ?? [];
  const argsSnap = tok !== null && guards.length > 0 ? snapArgs(exec.arguments) : null;
  const strict = isRealDshExec(exec);
  const intent = buildWriteIntent(exec, resolvedPaths);
  const results = new Map<object, FirewallDecision | Promise<FirewallDecision>>();

  for (const guard of guards) {
    const res = guard.evaluate(intent);
    results.set(guard, res);
    if (isThenable(res)) {
      Promise.resolve(res).then(undefined, () => undefined);
      continue;
    }
    const ext = decisionFromExt(guard.id, exec.name, res, strict);
    if (ext) return ext;
  }
  if (tok !== null && argsSnap !== null) {
    if (GUARD_EVAL_CACHE.size >= 64) {
      GUARD_EVAL_CACHE.delete(GUARD_EVAL_CACHE.keys().next().value!);
    }
    GUARD_EVAL_CACHE.set(tok, {
      runId: activePolicy.runId,
      tool: exec.name,
      pathsKey: resolvedPaths.join('\0'),
      args: exec.arguments,
      argsSnap,
      results,
    });
  }
  return undefined;
}

export async function evaluateToolPreExecute(
  exec: DshToolExecution,
  deps: FirewallBridgeDeps,
): Promise<DshPreExecuteDecision> {
  const tok = isCacheToken(exec.token) ? exec.token : null;
  const cached = tok !== null ? GUARD_EVAL_CACHE.get(tok) : undefined;
  if (cached && tok !== null) GUARD_EVAL_CACHE.delete(tok);

  const { decision, activePolicy, resolvedPaths } = evaluateCoreSync(exec, deps);
  if (decision) return { kind: 'deny', ...decision };
  if (!activePolicy || READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return undefined;
  const linkGate = await checkEscapingSymlinksForWriter(deps, activePolicy, exec);
  if (linkGate) return { kind: 'deny', ...linkGate };

  const strict = isRealDshExec(exec);
  const intent = buildWriteIntent(exec, resolvedPaths);
  const argsSnap = cached ? snapArgs(exec.arguments) : null;
  const cacheHit = cached ? isGuardCacheHit(cached, activePolicy.runId, exec, resolvedPaths, argsSnap) : false;
  const prior = cacheHit && cached ? cached.results : undefined;

  for (const guard of deps.service?.getGuards() ?? []) {
    const pending = prior?.has(guard) ? prior.get(guard)! : guard.evaluate(intent);
    const ext = decisionFromExt(guard.id, exec.name, await pending, strict);
    if (ext) return { kind: 'deny', ...ext };
  }
  return undefined;
}

function handleFailedReconcile(
  exec: DshToolExecution,
  policy: ActiveRunPolicy,
  reconcile: PostDispatchReconcileResult,
  deps: FirewallBridgeDeps,
): string {
  try {
    policy.store?.runInShortTx((tx) =>
      tx.appendEvent(
        policy.runId,
        'firewall_block',
        JSON.stringify({
          tool: exec.name,
          rolledBackPaths: reconcile.rolledBackPaths,
          detail: reconcile.detail ?? '',
        }),
      ),
    );
  } catch {
    /* ignore */
  }
  const rb =
    reconcile.rolledBackPaths.length > 0
      ? ` | rolledBack: ${reconcile.rolledBackPaths.join(', ')}`
      : '';
  const baseErr =
    `[${reconcile.violationCode ?? 'FIREWALL_BLOCKED'}] ` +
    `${reconcile.detail ?? 'Unauthorized workspace mutation rolled back'}${rb}${scopeGuidance(policy, false)}`;
  const c5 = recordFirewallBlock(
    deps.consecutiveBlocks,
    deps.state,
    policy.store,
    policy.runId,
    baseErr,
    execIdStr(exec),
    exec.name,
    argsShapeOf(exec),
  );
  return c5 ? `${c5} (${baseErr})` : baseErr;
}

/**
 * V2-R07 no-progress track: identical (tool, normalizedArgsHash, workspaceTreeEpoch, resultErrorHash)
 * error results trip C5_DEADLOCK. Only error results count; any legitimate write bumps the epoch and resets.
 */
function recordNoProgressResult(
  exec: DshToolExecution,
  policy: ActiveRunPolicy,
  result: DshToolResult,
  deps: FirewallBridgeDeps,
): string | null {
  if (!policy.store) return null;
  const epoch = policy.store.runInShortTx((tx) => tx.getRun(policy.runId))?.workspaceTreeEpoch ?? 0;
  const argsHash = sha256Hex(snapArgs(exec.arguments) ?? String(exec.arguments)).slice(0, 16);
  const errHash = sha256Hex(extractResultText(result.content).slice(0, 4096)).slice(0, 16);
  const key = `${exec.name}:${argsHash}:${epoch}:${errHash}`;
  const res = recordC5NoProgress(deps.state.c5Tracks.get(policy.runId) ?? createC5TrackState(epoch), key, epoch);
  deps.state.c5Tracks.set(policy.runId, res.next);
  if (!res.tripped) return null;
  const msg = `Paused after ${res.count} identical failing ${exec.name} results with no workspace progress (epoch ${epoch})`;
  return pauseRunWithReason(deps.state, policy.store, policy.runId, 'C5_DEADLOCK', msg)
    ? `[C5_DEADLOCK] Run ${policy.runId} paused: ${msg}. Stop retrying and wait for human /berry status, /berry amend, or /berry resume.`
    : null;
}

function trackBackgroundSnapshot(deps: FirewallBridgeDeps, policy: ActiveRunPolicy, exec: DshToolExecution, preSnap: PreDispatchSnapshot): void {
  if (exec.arguments?.run_in_background !== true) return;
  const bgId = `bg:${execIdStr(exec)}`;
  trackBgWriter(deps.state, policy.runId, bgId);
  deps.state.bgJobSnapshots.set(bgId, { runId: policy.runId, workspaceRoot: policy.workspaceRoot, snapshot: preSnap });
}

/** State write-lock flags for post-dispatch reconcile: deny-all, or the SCOPING new-test-file allowlist. */
function stateLockReconcileFlags(policy: ActiveRunPolicy): Partial<PostDispatchReconcileInput> {
  if (policy.denyAllWrites || policy.finalReconcile) return { denyAllWrites: true };
  if (!policy.scopingNewTestsOnly) return {};
  const existing = policy.denyExistingPaths.size > 0 ? { denyExistingPaths: [...policy.denyExistingPaths] } : {};
  return { ...existing, scopingNewTestsOnly: true };
}

async function reconcileDispatchedTool(
  exec: DshToolExecution,
  policy: ActiveRunPolicy,
  snap: PreDispatchSnapshot,
  allLockedPaths: readonly string[],
  didThrow: boolean,
  deps: FirewallBridgeDeps,
): Promise<{ readonly postErr: string | null; readonly postCode: BerryErrorCode }> {
  const reconcile = await deps.gitEngine.reconcilePostDispatch({
    repoRoot: policy.workspaceRoot,
    snapshot: snap,
    forbiddenGlobs: policy.forbiddenGlobs,
    ...(policy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: policy.allowedWriteGlobs } : {}),
    ...stateLockReconcileFlags(policy),
    lockedPaths: allLockedPaths,
  });
  const sentinel = policy.store ? policy.store.assertIntegritySentinel() : ({ ok: true } as const);
  const tampered = reconcile.controlPlaneTampered || !sentinel.ok;
  // W103：未恢复的冲突现场/回滚失败形成未决计数，供 FSM 的 unit_ready / close 同权拦截。
  const stuck =
    !reconcile.ok && /(?:rollback failed|conflict-state preserved)/.test(reconcile.detail ?? '');
  const nextPending = stuck ? (deps.state.pendingFirewallRollbacks.get(policy.runId) ?? 0) + 1 : 0;
  deps.state.pendingFirewallRollbacks.set(policy.runId, nextPending);

  let invalidatedOracles: readonly string[] = [];
  let postErr: string | null = null;
  let postCode: BerryErrorCode = 'FIREWALL_BLOCKED';

  if (tampered) {
    const detail = !sentinel.ok ? sentinel.detail : (reconcile.detail ?? 'Git control plane tampered');
    pauseRunTampered(deps.state, policy.store, policy.runId, detail);
    // F7：派发内 commit 带走锁定 / 禁区改动 → 记 pending_git_undo（人工 reanchor 后由 handleResume 守卫式撤销）。
    const undo = await recordPendingGitUndo(policy.store, deps, policy.runId, policy.workspaceRoot, snap.mirrorId, allLockedPaths, policy.forbiddenGlobs);
    // R7：HEAD 被移到非直接子提交（reset --hard <other> / rebase）且 F7 未命中 → 只记 `pending_git_head_restore`，HEAD 不自动搬回。
    const headRestore = undo ? null : await recordPendingGitHeadRestore(policy.store, deps, policy.runId, policy.workspaceRoot, snap.mirrorId);
    postErr = `[CONTROL_PLANE_TAMPERED] ${detail}${undo ? ` | pending git undo: ${undo.reason}` : ''}` +
      (headRestore ? ` | pending git head restore: ${headRestore.reason}` : '');
    postCode = 'CONTROL_PLANE_TAMPERED';
  } else if (!reconcile.ok) {
    postErr = handleFailedReconcile(exec, policy, reconcile, deps);
  } else {
    if (!didThrow && reconcile.changedPaths.length > 0) {
      const curTrack = deps.state.c5Tracks.get(policy.runId);
      if (curTrack) {
        deps.state.c5Tracks.set(policy.runId, resetC5FirewallOnPositiveProgress(curTrack));
      }
    }
    if (reconcile.changedPaths.length > 0 && policy.store) {
      invalidatedOracles = policy.store.invalidateOraclesByPaths(
        policy.runId,
        reconcile.changedPaths,
      );
    }
  }

  deps.onReconciled?.({
    runId: policy.runId,
    tool: exec.name,
    token: execIdStr(exec),
    result: reconcile,
    invalidatedOracles,
    controlPlaneTampered: tampered,
  });
  return { postErr, postCode };
}

/**
 * tools/execute 是无条件层（不经 pre-execute 的调用也在这里）：§3.2 禁后台写者的状态拒绝 `run_in_background`（R4-G4），
 * 前台 shell 不得派发活过本次派发的进程（R4-G2）。返回即应直接回给模型的失败结果。
 */
const dispatchGateFailure = (exec: DshToolExecution, policy: ActiveRunPolicy): DshToolResult | undefined => {
  if (policy.denyBackgroundWriters && exec.arguments?.run_in_background === true) {
    return makeToolFailure(
      `[FIREWALL_BLOCKED] Background execution forbidden in current state (${policy.stateBlockReason ?? 'restricted'})`,
      'FIREWALL_BLOCKED',
      isRealDshExec(exec),
    );
  }
  if (!SHELL_TOOLS.test(exec.name)) return undefined;
  const gate = checkDetachedForegroundJob(exec, true, extractShellArgv(exec), (r, c, e) => block(r, c, e, isRealDshExec(exec)));
  return gate ? makeToolFailure(gate.reason ?? 'R2_OUT_OF_LEASE', 'FIREWALL_BLOCKED', isRealDshExec(exec)) : undefined;
};

export async function wrapToolExecution(
  exec: DshToolExecution,
  next: () => Promise<DshToolResult>,
  deps: FirewallBridgeDeps,
): Promise<DshToolResult> {
  if (deps.state.ablated) return next();
  recordRootAgentBinding(deps.state, exec.agent, exec.sessionId);
  if (HOST_INTERNAL_TOOLS.has(exec.name)) {
    const res = await next();
    if (!res?.isError) deps.onHostToolSuccess?.(exec);
    return res;
  }
  if (READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return next();
  noteLiveWriter(deps.state, exec);
  if (!ownsToolExecution(exec, deps.state)) return next();
  return dispatchManagedTool(exec, next, deps);
}

async function dispatchManagedTool(
  exec: DshToolExecution,
  next: () => Promise<DshToolResult>,
  deps: FirewallBridgeDeps,
): Promise<DshToolResult> {
  // V2-R6：写前身份判定（与监听器顺序无关）+ 执行身份锁死，见 firewall-exec-identity.ts。
  const guard = armDispatchGuard(
    exec,
    (e) => evaluateCoreSync(e, deps).decision,
    (reason, code) => makeToolFailure(reason, code, isRealDshExec(exec)),
  );
  if (guard.failure) return guard.failure;
  const policy = loadActiveRunPolicy(deps, exec);
  if (!policy) return guard.dispatch(next);
  if (policy.tampered) {
    return makeToolFailure(
      `[CONTROL_PLANE_TAMPERED] ${policy.tampered}`,
      'CONTROL_PLANE_TAMPERED',
      isRealDshExec(exec),
    );
  }
  const linkGate = await checkEscapingSymlinksForWriter(deps, policy, exec);
  if (linkGate) return makeToolFailure(linkGate.reason ?? 'R2_ESCAPE', 'FIREWALL_BLOCKED', isRealDshExec(exec));
  // tools/execute 是无条件层：未经 pre-execute 直达的 shell 同样不得派发活过本次派发的前台写者。
  const gateFailure = dispatchGateFailure(exec, policy);
  if (gateFailure) return gateFailure;
  const snapshots = deps.dispatchedSnapshots ?? getRetainedDispatchedSnapshots(deps.state);
  const allLockedPaths = [...new Set([...policy.lockedTestPaths, ...policy.lockedClosurePaths])];
  const preSnap = await deps.gitEngine.capturePreDispatchSnapshot(
    policy.workspaceRoot,
    allLockedPaths,
  );
  snapshots.set(exec.token, preSnap);
  trackBackgroundSnapshot(deps, policy, exec, preSnap);

  let result: DshToolResult | undefined;
  let thrown: unknown;
  let didThrow = false;
  let postErr: string | null = null;
  let postCode: BerryErrorCode = 'FIREWALL_BLOCKED';
  try {
    result = await guard.dispatch(next);
  } catch (err) {
    thrown = err;
    didThrow = true;
  } finally {
    const snap = snapshots.get(exec.token);
    if (snap) {
      snapshots.delete(exec.token);
      const outcome = await reconcileDispatchedTool(
        exec,
        policy,
        snap,
        allLockedPaths,
        didThrow,
        deps,
      );
      postErr = outcome.postErr;
      postCode = outcome.postCode;
    }
  }
  if (didThrow) throw thrown;
  if (!postErr && result?.isError) {
    const c5 = recordNoProgressResult(exec, policy, result, deps);
    if (c5) return makeToolFailure(`${c5}\n${extractResultText(result.content)}`, 'FIREWALL_BLOCKED', isRealDshExec(exec));
  }
  if (!postErr) return result as DshToolResult;
  const prevErr = result?.isError ? extractResultText(result.content) : '';
  return makeToolFailure(
    prevErr ? `${postErr}\n${prevErr}` : postErr,
    postCode,
    isRealDshExec(exec),
  );
}

/** 宿主侧可选端口：GitWorkspaceEngine.listEscapingSymlinks；其它实现（测试替身）未提供则由对账侧兜底。 */
interface EscapingSymlinkPort {
  listEscapingSymlinks?(repoRoot: string): Promise<readonly string[]>;
}

const isShellOrBackgroundWriter = (exec: DshToolExecution): boolean =>
  SHELL_TOOLS.test(exec.name) || (exec.arguments?.run_in_background === true && !isReadOnlyToolName(exec.name));

/**
 * R3-F1：仓内存在 realpath 出仓 / 进控制平面的符号链接（预存，如克隆带来的 mode 120000）时，
 * shell 与后台写者失败关闭——词法判定看不见它们经链接落盘的写入，对账也看不到（链接与仓外路径都不在变更集）。
 */
async function checkEscapingSymlinksForWriter(
  deps: FirewallBridgeDeps,
  policy: ActiveRunPolicy,
  exec: DshToolExecution,
): Promise<DshToolGuardDecision | undefined> {
  if (!isShellOrBackgroundWriter(exec)) return undefined;
  const engine = deps.gitEngine as EscapingSymlinkPort;
  if (typeof engine.listEscapingSymlinks !== 'function') return undefined;
  let links: readonly string[];
  let scanErr = '';
  try {
    links = await engine.listEscapingSymlinks(policy.workspaceRoot);
  } catch (err) {
    links = [];
    scanErr = err instanceof Error ? err.message : String(err);
  }
  if (links.length === 0 && !scanErr) return undefined;
  const detail = scanErr
    ? `R2_SYMLINK_ESCAPE: ${scanErr}`
    : `R2_SYMLINK_ESCAPE: workspace contains symlinks resolving outside the repo or into the control plane ` +
      `(${links.slice(0, 5).join(', ')}${links.length > 5 ? `, +${links.length - 5} more` : ''}); ` +
      'shell/background writers are blocked until they are removed';
  return block(detail, 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: 'R2_ESCAPE' });
}

function loadSettlePolicy(
  deps: FirewallBridgeDeps,
  entry: { readonly runId: string; readonly workspaceRoot: string },
): ActiveRunPolicy | null {
  const store = deps.state.stores.get(entry.workspaceRoot);
  if (!store) return null;
  try {
    // R3-F4：Run 已 IDLE 也要做最终对账——分离守护进程在 settle 之后落盘的改动不能成为下一次 Run 的基线。
    const policy = buildStoredRunPolicy(deps, entry, store, deps.getLockedPaths?.(entry.runId), true, false);
    if (!policy) return null;
    if (policy.tampered) return policy;
    return { ...policy, denyAllWrites: true, finalReconcile: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pauseRunTampered(deps.state, store, entry.runId, msg);
    return null;
  }
}

async function settleOneBackgroundJob(deps: FirewallBridgeDeps, key: string): Promise<void> {
  const entry = deps.state.bgJobSnapshots.get(key);
  if (!entry) return;
  deps.state.bgJobSnapshots.delete(key);
  const policy = loadSettlePolicy(deps, entry);
  if (!policy) return;
  const locked = [...new Set([...policy.lockedTestPaths, ...policy.lockedClosurePaths, ...entry.snapshot.protectedPaths])];
  const exec: DshToolExecution = { token: key, callId: key, name: 'job/settled', arguments: {} };
  await reconcileDispatchedTool(exec, policy, entry.snapshot, locked, false, deps);
}

/**
 * job/settled 写后对账（V2-R04）：与前台同一完整策略（forbidden + 治理 globs、锁定测试与闭包、状态写锁、
 * 篡改哨兵、C5、未决回滚）。写者在对账结束前保持登记，期间 unit_ready / close 被 BACKGROUND_JOB_ACTIVE 拦截。
 */
export async function settleBackgroundJobs(
  deps: FirewallBridgeDeps,
  keys: readonly string[],
  scope?: WriterScope,
): Promise<void> {
  // V2-R4 item 4: a scoped settle never touches another run's snapshot (neither reconcile nor plain-writer release).
  const scoped = keys.filter((k) => {
    const entry = deps.state.bgJobSnapshots.get(k);
    return !entry || !scope || entry.runId === scope.runId;
  });
  const pending = scoped.filter((k) => deps.state.bgJobSnapshots.has(k));
  deps.state.settleWriters(
    scoped.filter((k) => !pending.includes(k)),
    scope,
  );
  await Promise.all(pending.map((key) => settleAndRelease(deps, key, scope)));
}

async function settleAndRelease(deps: FirewallBridgeDeps, key: string, scope?: WriterScope): Promise<void> {
  const runId = deps.state.bgJobSnapshots.get(key)?.runId ?? '';
  try {
    await settleOneBackgroundJob(deps, key);
  } catch {
    // Fail closed: keep the writer registered and latch a pending rollback so unit_ready / close stay blocked.
    deps.state.pendingFirewallRollbacks.set(runId, (deps.state.pendingFirewallRollbacks.get(runId) ?? 0) + 1);
    return;
  }
  deps.state.settleWriters([key], scope);
}

function resolveChildRootSession(
  ctx: DshContext,
  state: BerrycodeRuntimeState,
  child: DshAgent,
): string | null {
  const parentId = dshAgentParentId(child);
  if (!parentId) return null;
  const direct = state.resolveRootSession(parentId);
  if (state.sessionToRun.has(direct)) return direct;
  const parentSession = dshAgentSessionId((ctx.get?.('agents') ?? ctx.agents)?.get?.(parentId));
  if (!parentSession) return null;
  const root = state.resolveRootSession(parentSession);
  return state.sessionToRun.has(root) ? root : null;
}

export function attachFirewallPostExecBridge(
  ctx: DshContext,
  deps: FirewallBridgeDeps,
): FirewallPostExecHandle {
  const dispatchedSnapshots =
    deps.dispatchedSnapshots ?? getRetainedDispatchedSnapshots(deps.state);
  const consecutiveBlocks = new Map<string, number>();
  const ptyScanned = new Set<string>();
  const wiredDeps: FirewallBridgeDeps = {
    ...deps,
    ctx,
    dispatchedSnapshots,
    consecutiveBlocks,
    ptyScanned,
  };
  const offReleaser = deps.state.registerRunReleaser(async (rid, keys) => {
    // F4：Run 释放前用与 job/settled 相同的完整策略对账其快照；仍残留快照或写者 = 无法对账（→ CONTROL_PLANE_TAMPERED）。
    await settleBackgroundJobs(wiredDeps, keys);
    const leftovers = [...wiredDeps.state.bgJobSnapshots.values()].some((v) => v.runId === rid);
    return !leftovers && (wiredDeps.state.activeBackgroundWriters.get(rid)?.size ?? 0) === 0;
  });
  const disposers: DshDisposable[] = [
    offReleaser,
    deps.state.onRunCleared((rid) => {
      consecutiveBlocks.delete(rid);
      ptyScanned.delete(rid);
    }),
  ];

  const toolsSvc = ctx.tools ?? ctx.get?.('tools');
  if (toolsSvc?.guard) {
    disposers.push(toolsSvc.guard((exec) => evaluateToolGuard(exec, wiredDeps)));
  }

  disposers.push(
    ctx.on(
      'tools/pre-execute',
      async (exec, next) => {
        if (!ownsToolExecution(exec, wiredDeps.state)) return next?.();
        const pre = await evaluateToolPreExecute(exec, wiredDeps);
        const binding = resolveBinding(wiredDeps.state, exec);
        if (pre && binding && binding.tier >= 2 && pre.info?.code === 'FIREWALL_BLOCKED') {
          const c5 = recordFirewallBlock(
            consecutiveBlocks,
            wiredDeps.state,
            wiredDeps.state.stores.get(binding.workspaceRoot),
            binding.runId,
            pre.reason,
            execIdStr(exec),
            exec.name,
            argsShapeOf(exec),
          );
          return c5 ? { kind: 'deny', reason: `${c5} (${pre.reason})`, info: pre.info } : pre;
        }
        rememberPreDecision(exec, pre);
        return pre ?? (await next?.());
      },
      { prepend: true },
    ),
  );

  disposers.push(ctx.on('tools/execute', (exec, next) => wrapToolExecution(exec, next, wiredDeps)));

  disposers.push(
    ctx.on('agent/created', (raw) => {
      const child = unwrapDshAgent(raw);
      if (!child) return;
      const rootSession = resolveChildRootSession(ctx, wiredDeps.state, child);
      if (!rootSession) return;
      const childSid = dshAgentSessionId(child);
      const parentId = dshAgentParentId(child);
      wiredDeps.state.childToRootSession.set(child.id, rootSession);
      if (childSid) {
        wiredDeps.state.childAgentToSession.set(child.id, childSid);
        if (childSid !== child.id) wiredDeps.state.childToRootSession.set(childSid, rootSession);
      }
      const existing =
        wiredDeps.state.childPolicies.get(child.id) ??
        (childSid ? wiredDeps.state.childPolicies.get(childSid) : undefined);
      const inherited =
        existing ??
        ((parentId && wiredDeps.state.childPolicies.get(parentId) === 'readonly') || isPendingReadonlyChild(wiredDeps.state, child)
          ? 'readonly'
          : 'r1_r4');
      wiredDeps.state.childPolicies.set(child.id, inherited);
      if (childSid && childSid !== child.id) wiredDeps.state.childPolicies.set(childSid, inherited);
      const childTools = child.ctx?.tools ?? child.ctx?.get?.('tools');
      if (childTools?.guard) {
        disposers.push(
          childTools.guard((exec) =>
            evaluateToolGuard(exec.agent ? exec : { ...exec, agent: child }, wiredDeps),
          ),
        );
      }
    }),
  );

  return {
    dispatchedSnapshots,
    dispose: () => {
      for (const d of disposers.splice(0)) {
        if (typeof d === 'function') d();
      }
      consecutiveBlocks.clear();
    },
  };
}
