/**
 * Layer 2 宿主工具公共辅助函数与 berry_plan 处理器（由 tools.ts 拆分）。
 * 契约依据：.agents/plans/dsh-host/design.md §2、docs/ARCHITECTURE.md §4–§5 & §7.1。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  describeBehaviouralArgvGap,
  findLockPlanMutationGap,
  globMatches,
  inheritSketchReqIds,
  isArgvPatternValue,
  lockPlanGaps,
  normalizePosixPath,
  sha256Hex,
  splitArgvToken,
  transitionRun,
  truncateUtf8,
  type AssessVerdict,
  type BerryErrorCode,
  type InvariantEvidence,
  type OracleKind,
  type OracleRecord,
  type PauseReason,
  type ReqKind,
  type RequirementRecord,
  type RunRecord,
  type RunSnapshot,
  type TimeoutTier,
  type TransitionResult,
  type UnitKind,
  type WorkUnitRecord,
} from '@berrycode/core';
import {
  computeTestClosureHashes,
  decodeDiffBytes,
  execHardenedGit,
  listDirtyPaths,
  resolveSafePath,
  runArchFitnessCheck,
  runDiffGuard,
  unbornStagedDiff,
  verifyGitControlPlane,
  type SqliteStateStore,
  type UpsertOracleInput,
  type UpsertRequirementInput,
  type UpsertUnitInput,
} from '@berrycode/engines';
import { resolveRootRealpath } from './bridges/firewall-helpers.js';
import { listBaseCommitFiles, toCanonicalBaseRelPath } from './bridges/firewall-post-exec.js';
import { clearRunGapSignature, isHostAttestedWorkflowId } from './bridges/workflow-assess-gate.js';
import type { CommandHostHooks } from './commands.js';
import {
  dshAgentSessionId,
  type DshAgent,
  type DshPluginConfig,
  type DshToolExecution,
  type DshToolResult,
} from './dsh-types.js';
import {
  asRec,
  asStr,
  buildRunSnapshot,
  type BerrycodeRuntimeState,
  type SessionRunBinding,
} from './service.js';
import {
  repoWideLeasesAllowed,
  resetC5IfPositiveTransition,
  validateLockPlanTestsWithDiffGuard,
} from './v2-tool-gates.js';
import { captureBaselineFailureSigs, characterizeOraclesAtLock, markDeferredWave0Oracles } from './v2-oracle-baseline.js';

export interface ToolHostHooks {
  readonly runPreflightWorkflow?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly agent?: DshAgent;
  }) => Promise<{
    readonly ok?: boolean;
    readonly workflowId: string;
    readonly blockingQuestions?: readonly unknown[];
    readonly codebaseSummary?: string;
    readonly autoResolvedDecisions?: readonly {
      readonly topic: string;
      readonly decision: string;
      readonly evidence: string;
    }[];
    readonly errorCode?: BerryErrorCode;
    readonly detail?: string;
  }>;
  readonly runAssessmentWorkflow?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly checkpoint: string;
    readonly agent?: DshAgent;
  }) => Promise<{
    readonly ok: boolean;
    readonly verdict: AssessVerdict;
    readonly workflowId: string;
    readonly paused?: boolean;
    readonly pauseReason?: PauseReason;
    readonly remediationTasks?: readonly unknown[];
    readonly remediationUnitIds?: readonly string[];
    readonly errorCode?: BerryErrorCode;
    readonly detail?: string;
  }>;
  readonly dispatchR2Subagent?: (args: {
    readonly runId: string;
    readonly unitId: string;
    readonly touchedPaths: readonly string[];
    readonly failureSummary: string;
    readonly agent?: DshAgent;
  }) => Promise<{ readonly dispatched: boolean; readonly selection?: string }>;
  readonly onSliceRefined?: (runId: string, sliceId: string) => void;
  readonly onAmended?: (args: {
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly impactedUnitIds: readonly string[];
    readonly affectedSlices: number;
    readonly agent?: DshAgent;
  }) => Promise<{
    readonly ok?: boolean;
    readonly cancelledSubagents: number;
    readonly a3Verdict?: AssessVerdict;
    readonly errorCode?: BerryErrorCode;
    readonly detail?: string;
  }>;
  readonly onUnitVerified?: (
    runId: string,
    unitId: string,
    workspaceRoot: string,
    changedPaths?: readonly string[],
  ) => Promise<void> | void;
  readonly onRunClosed?: (runId: string, agent?: DshAgent) => Promise<void> | void;
  readonly onUnitClaimed?: (
    runId: string,
    unitId: string,
    workspaceRoot: string,
    touchedPaths: readonly string[],
  ) => Promise<string | null> | string | null;
  readonly awaitPendingBoot?: (sessionId: string) => Promise<unknown> | undefined;
  readonly canAskUser?: (agent?: DshAgent) => boolean;
  readonly runAnalyzers?: boolean;
  readonly config?: DshPluginConfig;
  readonly commandDeps?: () => {
    readonly config?: DshPluginConfig;
    readonly hooks?: CommandHostHooks;
  };
  /** 宿主是否没有斜杠命令通道（ACP/headless）。false/缺省 = 有 /berry 命令，不暴露自举入口。 */
  readonly bootstrapPlanTool?: () => boolean;
}

export interface OracleMeta {
  lockedTestPaths: readonly string[];
  lockedClosureHashes: Readonly<Record<string, string>>;
  timeoutTier: TimeoutTier;
  redReceiptSha: string | null;
  cwd?: string;
  runCount: number;
}

export interface RunData {
  readonly run: RunRecord;
  readonly requirements: readonly RequirementRecord[];
  readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[];
}

export interface RunContext extends RunData {
  readonly rootSessionId: string;
  readonly binding: SessionRunBinding;
  readonly store: SqliteStateStore;
}

export interface HostMem {
  readonly oracleMeta: Map<string, OracleMeta>;
  readonly sketchReqIds: Map<string, readonly string[]>;
  readonly attestations: Map<
    string,
    {
      readonly epoch: number;
      readonly ok: boolean;
      readonly workflowId: string;
      readonly verdict: AssessVerdict;
    }
  >;
  readonly ladder: Map<string, { infraRetries: number; flakeIsolations: number }>;
  readonly failSigs: Map<string, string>;
}

const TEST_FILE_ARG_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;
const TEST_INFRA_RE = new RegExp(
  [
    '(?:^|\\/)(?:node_modules|conftest\\.py|pyproject\\.toml|pytest\\.ini|setup\\.cfg|package\\.json',
    '|tsconfig(?:\\.[^/]+)?\\.json|go\\.(?:mod|work)|Cargo\\.toml|pnpm-lock\\.yaml|package-lock\\.json',
    '|yarn\\.lock|(?:vitest|jest)\\.(?:config|setup)\\.[^/]+|setupTests\\.[^/]+',
    '|__tests__|tests?|fixtures?|helpers?)(?:\\/|$)|\\.(?:test|spec)\\.[^/]+$|_test\\.go$',
  ].join(''),
  'i',
);

export const asArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String).filter(Boolean) : [];

export const okRes = (d: Record<string, unknown>): DshToolResult => ({
  isError: false,
  content: JSON.stringify({ ok: true, ...d }),
});

export const errRes = (
  code: BerryErrorCode,
  detail: string,
  extra?: Record<string, unknown>,
): DshToolResult => ({
  isError: true,
  content: JSON.stringify({ ok: false, code, detail, ...(extra ?? {}) }),
});

export function mergeBy<T>(a: readonly T[], b: readonly T[], k: (x: T) => string): T[] {
  const m = new Map<string, T>();
  for (const x of a) m.set(k(x), x);
  for (const x of b) m.set(k(x), x);
  return [...m.values()];
}

export function filterClosureForProd(
  hashes: Readonly<Record<string, string>>,
  lockedTestPaths: readonly string[],
  prodGlobs: readonly string[],
): Record<string, string> {
  const globs = prodGlobs.map((g) => g.replace(/^(?:\.\/)+/, '')).filter(Boolean);
  const locked = new Set(lockedTestPaths.map((p) => normalizePosixPath(p)));
  if (globs.length === 0) return { ...hashes };
  return Object.fromEntries(
    Object.entries(hashes).filter(([p]) => {
      const n = normalizePosixPath(p);
      return locked.has(n) || TEST_INFRA_RE.test(n) || !globs.some((g) => globMatches(g, n));
    }),
  );
}

export async function buildHostGitDiff(
  root: string,
  preDirty?: readonly {
    readonly path: string;
    readonly untracked: boolean;
    readonly status: string;
  }[],
): Promise<string> {
  const [gd, dirty] = await Promise.all([
    execHardenedGit(root, ['diff', 'HEAD']),
    preDirty ?? listDirtyPaths(root),
  ]);
  const parts: string[] = gd.exitCode === 0 && gd.stdout.trim() ? [gd.stdout] : [];
  if (parts.length === 0 && gd.exitCode !== 0) {
    const cd = await execHardenedGit(root, ['diff', '--']);
    if (cd.exitCode === 0 && cd.stdout.trim()) parts.push(cd.stdout);
  }
  // W89-F3：unborn HEAD 不再整体抑制 staged——经 unbornStagedDiff 以既有本地 ref 树为基线只判新增/改后重暂存内容（与 CLI cmdCheck 对齐）。
  if (gd.exitCode !== 0) {
    const us = await unbornStagedDiff(root);
    if (us.trim()) parts.push(us);
  }
  for (const d of dirty) {
    if (!d.untracked || d.status !== '?') continue;
    try {
      const p = resolve(root, d.path);
      const st = lstatSync(p);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const text = decodeDiffBytes(readFileSync(p));
      if (text === null) continue;
      const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
      const body = lines.map((l) => `+${l}`).join('\n');
      parts.push(
        `diff --git a/${d.path} b/${d.path}\n--- /dev/null\n+++ b/${d.path}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
      );
    } catch {
      /* ignore */
    }
  }
  return parts.join('\n');
}

function fileLineCount(p: string): number {
  try {
    if (!lstatSync(p).isFile()) return 0;
    const s = readFileSync(p, 'utf8');
    return s.length === 0 ? 0 : s.replace(/\r?\n$/, '').split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

export function inspectLocFile(
  ws: string,
  scopePath: string,
): { ok: true; loc: number } | { ok: false; reason: string } {
  const safe = resolveSafePath(ws, scopePath);
  if (!safe.insideRepo || safe.nestedSubmodule) {
    return { ok: false, reason: 'escapes repository' };
  }
  try {
    const st = lstatSync(resolve(ws, scopePath));
    return st.isFile()
      ? { ok: true, loc: fileLineCount(safe.resolvedPath) }
      : { ok: false, reason: 'must be a regular file' };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: true, loc: 0 }
      : { ok: false, reason: 'unreadable' };
  }
}

export function evaluateDebtLedger(store: SqliteStateStore, ws: string): boolean {
  let ledgerOk = true;
  const now = Date.now();
  for (const n of store.listLedgerNotes(ws, 'debt')) {
    if (n.status === 'retired') continue;
    const locCheck = n.maxFileLoc != null ? inspectLocFile(ws, n.scopePath) : null;
    const locExceeded = locCheck !== null && (!locCheck.ok || locCheck.loc > n.maxFileLoc!);
    const due = (n.dueAt != null && now >= n.dueAt) || locExceeded;
    if (n.status === 'active' && due) {
      store.upsertLedgerNote(ws, { ...n, status: 'upgrade_due' });
      ledgerOk = false;
    } else if (n.status === 'upgrade_due') {
      if (n.maxFileLoc != null && !due) {
        store.upsertLedgerNote(ws, { ...n, status: 'active' });
      } else {
        ledgerOk = false;
      }
    }
  }
  return ledgerOk;
}

const ARCH_SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', '.git']);
const ARCH_SRC_RE = /\.[cm]?[jt]sx?$/i;

function collectNonGitSourceFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (ARCH_SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) collectNonGitSourceFiles(root, full, out);
    else if (e.isFile() && ARCH_SRC_RE.test(e.name)) out.push(normalizePosixPath(relative(root, full)));
  }
  return out;
}

/** W103：Git 判定以 rev-parse 为准（workspaceRoot 可以是仓内子目录），返回真实仓根或 null（非 Git）。 */
export async function gitTopLevel(root: string): Promise<string | null> {
  const r = await execHardenedGit(root, ['rev-parse', '--show-toplevel']);
  return r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

export async function checkHostGuards(
  root: string,
  changedPaths?: readonly string[],
  fallbackDiff = '',
  store?: SqliteStateStore,
  archMode: 'warn' | 'strict' | 'off' = 'warn',
) {
  const localRoot = resolveSafePath(root, '.').resolvedPath;
  const repoRoot = await gitTopLevel(localRoot);
  const isGitRepo = repoRoot !== null || existsSync(join(localRoot, '.git'));
  const guardRoot = repoRoot ?? localRoot;
  const prefix =
    repoRoot !== null && repoRoot !== localRoot
      ? normalizePosixPath(relative(repoRoot, localRoot))
      : '';
  const toGuard = (p: string): string => {
    const n = normalizePosixPath(p);
    return prefix && !n.startsWith(`${prefix}/`) ? normalizePosixPath(`${prefix}/${n}`) : n;
  };
  const cp = isGitRepo ? await verifyGitControlPlane(guardRoot) : { ok: true as const };
  const dirty = isGitRepo && cp.ok ? await listDirtyPaths(guardRoot) : undefined;
  const dirtyPaths = (dirty ?? [])
    .filter((d) => d.status !== '!' && d.status !== 'R_ORIG')
    .map((d) => normalizePosixPath(d.path));
  const toWs = (p: string): string =>
    prefix && p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : p;
  const resolvedPaths = [...new Set([...dirtyPaths.map(toWs), ...(changedPaths ?? [])])];
  const guardPaths = [...new Set([...dirtyPaths, ...(changedPaths ?? []).map(toGuard)])];
  const diffText = isGitRepo ? (cp.ok ? await buildHostGitDiff(guardRoot, dirty) : '') : fallbackDiff;
  // V2-R10: zero-config findings are `warn` by default (reported, non-blocking); only `error` findings block.
  const archPaths = !isGitRepo && guardPaths.length === 0 && archMode === 'strict' ? collectNonGitSourceFiles(guardRoot) : guardPaths;
  const archAll = runArchFitnessCheck(guardRoot, archPaths, { mode: archMode });
  return {
    repoRoot: guardRoot,
    isGitRepo,
    cp,
    changedPaths: resolvedPaths,
    dg: diffText.trim()
      ? runDiffGuard({ repoRoot: guardRoot, changedPaths: guardPaths, diffText })
      : null,
    arch: archAll.filter((f) => f.severity === 'error'),
    archWarnings: archAll.filter((f) => f.severity !== 'error'),
    ledgerOk: store ? evaluateDebtLedger(store, root) : true,
  };
}

/** W103：物理 diff 由宿主从 Git 观测；null = 非 Git 工作区（保留旧语义），false = 单元写域内零改动。 */
export async function scopedDiffObserved(
  root: string,
  globs: readonly string[],
): Promise<boolean | null> {
  const localRoot = resolveSafePath(root, '.').resolvedPath;
  const repoRoot = await gitTopLevel(localRoot);
  if (repoRoot === null) return null;
  const prefix =
    repoRoot === localRoot ? '' : `${normalizePosixPath(relative(repoRoot, localRoot))}/`;
  const dirty = await listDirtyPaths(repoRoot);
  return dirty.some((d) => {
    if (d.status === '!') return false;
    if (globs.length === 0) return true;
    const normPath = normalizePosixPath(d.path);
    return globs.some((g) => {
      const trimmed = g.replace(/^(?:\.\/)+/, '');
      return globMatches(prefix ? `${prefix}${trimmed}` : trimmed, normPath);
    });
  });
}

export function logEv(
  s: SqliteStateStore,
  id: string,
  k: string,
  p: Record<string, unknown>,
  u: string | null = null,
): void {
  s.runInShortTx((tx) => {
    tx.appendEvent(id, k, JSON.stringify(p), u);
  });
}

export function clearRunMem(mem: HostMem, runId: string): void {
  const p = `${runId}:`;
  for (const m of [mem.oracleMeta, mem.sketchReqIds, mem.failSigs]) {
    for (const k of m.keys()) {
      if (k.startsWith(p)) m.delete(k);
    }
  }
  mem.attestations.delete(runId);
  mem.ladder.delete(runId);
}

export function applyTr(
  s: SqliteStateStore,
  id: string,
  tr: Extract<TransitionResult, { ok: true }>,
  meta: Record<string, unknown> = {},
  u: string | null = null,
): void {
  s.runInShortTx((tx) => {
    tx.updateRunState(id, tr.to, tr.outcome);
    tx.appendEvent(
      id,
      'transition',
      JSON.stringify({
        event: tr.event,
        from: tr.from,
        to: tr.to,
        ...(tr.outcome ? { outcome: tr.outcome } : {}),
        ...meta,
      }),
      u,
    );
  });
}

export function loadRun(s: SqliteStateStore, id: string): RunData | null {
  return s.runInShortTx((tx) => {
    const run = tx.getRun(id);
    if (!run) return null;
    return {
      run,
      requirements: tx.listRequirements(id),
      units: tx.listUnits(id),
      oracles: tx.listOracles(id),
    };
  });
}

function isRunAttested(run: RunRecord, state: BerrycodeRuntimeState, mem: HostMem): boolean {
  if (run.tier < 3) return true;
  const wfId = run.lastAssessWorkflowId ?? '';
  const closeoutOk =
    run.lastAssessVerdict === 'READY_FOR_100PCT_CLOSEOUT' &&
    wfId.length > 0 &&
    !wfId.startsWith('deterministic-') &&
    !wfId.startsWith('local-deterministic-');
  if (!closeoutOk) return false;
  if (isHostAttestedWorkflowId(state, run.runId, wfId)) return true;
  const att = mem.attestations.get(run.runId);
  return Boolean(
    att?.ok &&
      att.epoch >= run.workspaceTreeEpoch &&
      att.workflowId === wfId &&
      att.verdict === 'READY_FOR_100PCT_CLOSEOUT',
  );
}

export function buildSnapshot(
  d: RunData,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  ov: {
    humanAmendAuthorized?: boolean;
    activeUnitHasDiff?: boolean;
    requirements?: readonly RequirementRecord[];
    units?: readonly WorkUnitRecord[];
    oracles?: readonly OracleRecord[];
    invariantEvidence?: Partial<InvariantEvidence>;
  } = {},
): RunSnapshot {
  const { run } = d;
  const units = (ov.units ?? d.units).map((u) => {
    const s = mem.sketchReqIds.get(`${run.runId}:${u.unitId}`);
    return s ? { ...u, sketchReqIds: s } : u;
  });
  const attestationOk = isRunAttested(run, state, mem);
  const hasAssess = run.lastAssessWorkflowId !== null || run.lastAssessVerdict !== null;
  return buildRunSnapshot(run, ov.requirements ?? d.requirements, units, ov.oracles ?? d.oracles, {
    ...(ov.humanAmendAuthorized === undefined ? {} : { humanAmendAuthorized: ov.humanAmendAuthorized }),
    activeUnitHasDiff: ov.activeUnitHasDiff ?? false,
    backgroundWriters: state.activeBackgroundWriters.get(run.runId)?.size ?? 0,
    pendingFirewallRollbacks: state.pendingFirewallRollbacks.get(run.runId) ?? 0,
    pendingAmendments: state.pendingAmendments.get(run.runId) ?? 0,
    lastAssessEpoch: hasAssess ? run.lastAssessEpoch : null,
    invariantEvidence: { ...ov.invariantEvidence, attestationOk },
  });
}

export function resolveRun(
  exec: DshToolExecution,
  state: BerrycodeRuntimeState,
): { readonly ok: true; readonly rc: RunContext } | { readonly ok: false; readonly res: DshToolResult } {
  const raw = exec.sessionId ?? dshAgentSessionId(exec.agent) ?? exec.agent?.id ?? '';
  const rootSessionId = raw ? state.resolveRootSession(raw) : '';
  const binding = rootSessionId ? state.sessionToRun.get(rootSessionId) : undefined;
  const store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
  if (!binding || !store) {
    return { ok: false, res: errRes('GUARD_BLOCKED', 'No active BerryCode run bound to this session') };
  }
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) {
    state.pauseReasons.set(binding.runId, 'CONTROL_PLANE_TAMPERED');
    return { ok: false, res: errRes('CONTROL_PLANE_TAMPERED', sentinel.detail) };
  }
  const data = loadRun(store, binding.runId);
  return data
    ? { ok: true, rc: { rootSessionId, binding, store, ...data } }
    : { ok: false, res: errRes('GUARD_BLOCKED', `Run ${binding.runId} not found`) };
}

export function parseReqs(raw: unknown, rev: number): UpsertRequirementInput[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => {
      const r = asRec(x);
      const st = asStr(r.status);
      if (st && st !== 'active') {
        throw new Error(
          `Requirement status "${st}" is forbidden in lock_plan; only human-authorized amend may supersede`,
        );
      }
      return {
        reqId: asStr(r.reqId),
        kind: (asStr(r.kind) || 'REQ') as ReqKind,
        status: 'active' as const,
        statement: asStr(r.statement),
        revisionIntroduced: typeof r.revisionIntroduced === 'number' ? r.revisionIntroduced : rev,
        forbiddenGlobs: asArr(r.forbiddenGlobs),
      };
    })
    .filter((r) => r.reqId.length > 0);
}

export function parseUnits(
  raw: unknown,
  rev: number,
  parent: string | null = null,
  forceKind?: UnitKind,
): UpsertUnitInput[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x, idx) => {
      const u = asRec(x);
      const isSketch = forceKind === 'task' ? false : Boolean(u.isSketch);
      return {
        unitId: asStr(u.unitId),
        parentId: typeof u.parentId === 'string' ? u.parentId : parent,
        kind: forceKind ?? ((asStr(u.kind) || 'task') as UnitKind),
        seq: typeof u.seq === 'number' ? u.seq : idx + 1,
        wave: typeof u.wave === 'number' ? u.wave : 1,
        isSketch,
        title: asStr(u.title) || asStr(u.unitId),
        scopeSummary: asStr(u.scopeSummary),
        reqIds: asArr(u.reqIds),
        dependsOn: asArr(u.dependsOn),
        allowedWriteGlobs: asArr(u.allowedWriteGlobs),
        revisionBound: rev,
        retryRung: 0,
        status: (isSketch ? 'sketch' : 'pending') as WorkUnitRecord['status'],
        commitSha: null,
      };
    })
    .filter((u) => u.unitId.length > 0);
}

function resolveOracleCwd(root: string, oracleId: string, rawCwd: string): string | undefined {
  if (!rawCwd) return undefined;
  const sc = resolveSafePath(root, rawCwd);
  if (!sc.insideRepo || sc.nestedSubmodule) {
    throw new Error(`Oracle ${oracleId} cwd "${rawCwd}" escapes repository`);
  }
  return normalizePosixPath(rawCwd) || '.';
}

const isNotAFilePath = (lp: string, raw: string): boolean => !lp || lp === '.' || /\0/.test(raw);

/** ` (realpath "<target>")` when the canonical path differs from what was written (symlink, case, normalisation). */
const realpathNote = (c: string | null, lp: string): string =>
  c && c !== normalizePosixPath(lp.replace(/^(?:\.\/)+/, '')) ? ` (realpath "${c}")` : '';

/**
 * V2-R6: every lockedTestPaths entry must canonicalise to a test file or test-infra closure file (SCOPING rule),
 * resolved through realpath of the nearest existing ancestor so that a test-suffixed symlink (`tests/x.test.ts ->
 * ../src/prod.ts`) cannot hide a production file inside the locked closure. Non-behavioural oracles may lock a
 * directory or a not-yet-existing test path (lexical, in-repo); behavioural oracles need an existing file to hash.
 */
function canonicalizeLockedPaths(
  root: string,
  oracleId: string,
  rawLocked: readonly string[],
  behavioral: boolean,
): string[] {
  const realRoot = resolveRootRealpath(root);
  const mapped = rawLocked.map((raw) => {
    const lp = raw.replace(/\/+$/, '');
    if (/[*?]/.test(raw)) {
      throw new Error(`Oracle ${oracleId} lockedTestPath "${raw}" must not contain glob wildcards`);
    }
    if (isNotAFilePath(lp, raw)) {
      throw new Error(`Oracle ${oracleId} lockedTestPath "${raw}" is not a file path`);
    }
    const sc = resolveSafePath(root, lp);
    if (!sc.insideRepo || sc.nestedSubmodule) {
      throw new Error(`Oracle ${oracleId} lockedTestPath "${raw}" escapes repository (realpath of nearest existing ancestor)`);
    }
    const c = toCanonicalBaseRelPath(root, lp);
    if (c && /[*?]/.test(c)) {
      throw new Error(`Oracle ${oracleId} lockedTestPath "${raw}" must not contain glob wildcards`);
    }
    const canonical = c ?? normalizePosixPath(relative(realRoot, sc.resolvedPath));
    // An alias (symlink, case or normalisation variant) may only land on a test-shaped target: a test-suffixed symlink must never
    // smuggle a production file into the locked closure. A production path written out explicitly stays an allowed closure file.
    const alias = canonical !== normalizePosixPath(lp.replace(/^(?:\.\/)+/, ''));
    if (alias && !TEST_INFRA_RE.test(canonical)) {
      throw new Error(
        `Oracle ${oracleId} lockedTestPath "${raw}"${realpathNote(c, lp)} is a symlink or alias to a non-test file and is refused`,
      );
    }
    if (!c && behavioral) {
      throw new Error(
        `Oracle ${oracleId} lockedTestPath "${raw}" must resolve to an existing in-repo file`,
      );
    }
    return canonical;
  });
  return [...new Set(mapped)];
}

/**
 * Canonical form of one path-shaped argv token. With `cwd`, the process resolves it against cwd; a same-named root file
 * is checked as well (ambiguous ⇒ both must be locked). `shown` is the token rewritten relative to the run directory.
 */
function resolveArgvCandidate(
  root: string,
  cwdAbs: string,
  cwd: string | undefined,
  cand: string,
): { readonly canonical: string | null; readonly shown: string | null } {
  const realRoot = resolveRootRealpath(root);
  const rootC = toCanonicalBaseRelPath(root, cand);
  const canonical = cwd ? (toCanonicalBaseRelPath(root, `${cwd}/${cand}`) ?? rootC) : rootC;
  if (!canonical) return { canonical: null, shown: null };
  const shown = cwd ? normalizePosixPath(relative(cwdAbs, resolve(realRoot, canonical))) : canonical;
  return { canonical, shown };
}

/** Path part of an argv token and the split point of its `::name` / `:line[:col]` suffix (-1 when none). */
interface ArgvTokenCtx {
  readonly root: string;
  readonly oracleId: string;
  readonly lockedSet: ReadonlySet<string>;
  readonly cwd: string | undefined;
  readonly cwdAbs: string;
  readonly behavioral: boolean;
}

/** Rewritten argv token (path canonicalised, `::name` / `:line` suffix kept), or null when the token stays as given. */
function canonicalizeArgvToken(tok: string, ctx: ArgvTokenCtx): string | null {
  const { cand, sep } = splitArgvToken(tok);
  const { canonical: c, shown } = resolveArgvCandidate(ctx.root, ctx.cwdAbs, ctx.cwd, cand);
  if (c === null) {
    // Behavioural: a test-suffixed token that does not exist in-repo can never be covered.
    if (ctx.behavioral && TEST_FILE_ARG_RE.test(cand)) throw uncoveredArgvPath(ctx.oracleId, cand);
    return null;
  }
  // Behavioural: every existing file the oracle names must be a locked test path.
  if (ctx.behavioral && !ctx.lockedSet.has(c)) throw uncoveredArgvPath(ctx.oracleId, cand);
  return ctx.lockedSet.has(c) ? rewriteTok(tok, sep, shown ?? c) : null;
}

const rewriteTok = (tok: string, sep: number, shown: string): string => (sep >= 0 ? `${shown}${tok.slice(sep)}` : shown);
const uncoveredArgvPath = (oracleId: string, cand: string): Error =>
  new Error(`Oracle ${oracleId} argv test path "${cand}" is not covered by lockedTestPaths`);

function canonicalizeOracleArgv(
  root: string,
  oracleId: string,
  argv: readonly string[],
  lockedTestPaths: readonly string[],
  cwd: string | undefined,
  behavioral: boolean,
): string[] {
  const canonArgv = [...argv];
  const cwdAbs = resolve(resolveRootRealpath(root), cwd ?? '.');
  // V2-R7: the behavioural argv shape / coverage-direction rules are pure core code (selftest leg 13); only the
  // filesystem facts (canonical file, existing directory) are resolved here against the oracle cwd.
  if (behavioral) {
    const gap = describeBehaviouralArgvGap(argv, lockedTestPaths, {
      cwd,
      resolveFile: (tok) => resolveArgvCandidate(root, cwdAbs, cwd, splitArgvToken(tok).cand).canonical,
      resolveDirectory: (tok) => {
        try {
          // `./pkg/...` (Go package pattern) names the package directory `./pkg`; the result is repo-relative, like locked paths.
          const dir = realpathSync(resolve(cwdAbs, splitArgvToken(tok).cand.replace(/\/\.\.\.$/, '')));
          const rel = normalizePosixPath(relative(resolveRootRealpath(root), dir));
          return statSync(dir).isDirectory() && rel !== '' && !rel.startsWith('../') ? rel : null;
        } catch {
          return null;
        }
      },
    });
    if (gap) throw new Error(`Oracle ${oracleId} ${gap}`);
  }
  if (lockedTestPaths.length === 0) return canonArgv;
  const ctx: ArgvTokenCtx = { root, oracleId, lockedSet: new Set(lockedTestPaths), cwd, cwdAbs, behavioral };
  for (let idx = 1; idx < argv.length; idx += 1) {
    const tok = argv[idx]!;
    if (!tok || tok.startsWith('-') || (isArgvPatternValue(argv, idx) && tok.includes('*'))) continue;
    const rewritten = canonicalizeArgvToken(tok, ctx);
    if (rewritten !== null) canonArgv[idx] = rewritten;
  }
  return canonArgv;
}

export function parseOracles(
  raw: unknown,
  root: string,
  runId: string,
  treeEpoch: number,
  prodGlobs: readonly string[] = [],
): { oracles: UpsertOracleInput[]; metas: [string, OracleMeta][] } {
  if (!Array.isArray(raw)) return { oracles: [], metas: [] };
  const oracles: UpsertOracleInput[] = [];
  const metas: [string, OracleMeta][] = [];

  for (const x of raw) {
    const o = asRec(x);
    const oracleId = asStr(o.oracleId);
    if (!oracleId) continue;
    const kind = (asStr(o.kind) || 'unit') as OracleKind;
    const argv = asArr(o.argv);
    const behavioral = kind === 'unit' || kind === 'integration';
    const cwd = resolveOracleCwd(root, oracleId, asStr(o.cwd));
    const lockedTestPaths = canonicalizeLockedPaths(root, oracleId, asArr(o.lockedTestPaths), behavioral);
    if (behavioral && lockedTestPaths.length === 0) {
      throw new Error(`Behavioral oracle ${oracleId} requires non-empty lockedTestPaths`);
    }
    const canonArgv = canonicalizeOracleArgv(root, oracleId, argv, lockedTestPaths, cwd, behavioral);
    const lockedClosureHashes =
      lockedTestPaths.length > 0
        ? filterClosureForProd(computeTestClosureHashes(root, lockedTestPaths), lockedTestPaths, prodGlobs)
        : {};
    if (behavioral && Object.keys(lockedClosureHashes).length === 0) {
      throw new Error(`Behavioral oracle ${oracleId} produced empty lockedClosureHashes`);
    }
    const timeoutTier = (asStr(o.timeoutTier) || 'fast_30s') as TimeoutTier;
    const mode = asStr(o.mode) === 'characterization' ? ({ mode: 'characterization' } as const) : {};
    metas.push([
      `${runId}:${oracleId}`,
      { lockedTestPaths, lockedClosureHashes, timeoutTier, redReceiptSha: null, ...(cwd ? { cwd } : {}), runCount: 0 },
    ]);
    oracles.push({
      oracleId,
      reqIds: asArr(o.reqIds),
      kind,
      ...mode,
      argv: canonArgv,
      lockedTestPaths,
      lockedClosureHashes,
      timeoutTier,
      redReceiptSha: null,
      ...(cwd ? { cwd } : {}),
      proofStatus: 'unverified',
      dirtyEpoch: treeEpoch,
      provenEpoch: null,
      lastExitCode: null,
    });
  }
  return { oracles, metas };
}

/** Copies lock-time red receipt markers (characterization / deferred) into the in-memory oracle metas. */
function syncMetaRedReceipts(
  metas: readonly [string, OracleMeta][],
  oracles: readonly UpsertOracleInput[],
  runId: string,
): [string, OracleMeta][] {
  const byKey = new Map(oracles.map((o) => [`${runId}:${o.oracleId}`, o.redReceiptSha ?? null]));
  return metas.map(([k, m]) => [k, { ...m, redReceiptSha: byKey.get(k) ?? m.redReceiptSha }]);
}

async function handlePreflightAction(
  exec: DshToolExecution,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  if (run.tier < 3) return errRes('GUARD_BLOCKED', 'preflight is only available for T3 UltraCode runs');
  const res = hooks?.runPreflightWorkflow
    ? await hooks.runPreflightWorkflow({
        runId: run.runId,
        workspaceRoot: binding.workspaceRoot,
        ...(exec.agent ? { agent: exec.agent } : {}),
      })
    : { ok: true as const, workflowId: 'local-preflight', blockingQuestions: [] as readonly unknown[] };

  if (res.ok === false) {
    const code = res.errorCode ?? 'SHELL_WORKFLOW_REJECTED';
    logEv(store, run.runId, 'assessment', {
      phase: 'preflight',
      ok: false,
      workflowId: res.workflowId,
      errorCode: code,
      detail: res.detail ?? '',
    });
    return errRes(code, res.detail ?? 'Preflight workflow rejected', { workflowId: res.workflowId });
  }

  const blockingQuestions = res.blockingQuestions ?? [];
  const blockingQuestionIds = blockingQuestions
    .map((q) => asStr((q as Record<string, unknown>)?.id))
    .filter((id): id is string => id.length > 0);
  const blockingQuestionOptions = Object.fromEntries(
    blockingQuestions
      .map((q) => {
        const r = q as Record<string, unknown>;
        const opts = Array.isArray(r?.options)
          ? r.options.map((o) => asStr((o as Record<string, unknown>)?.label)).filter(Boolean)
          : [];
        return [asStr(r?.id), opts] as const;
      })
      .filter(([id]) => id.length > 0),
  );
  const prev = state.preflightReceipts.get(run.runId);
  const autoResolvedDecisions =
    res.autoResolvedDecisions ??
    (prev?.workflowId === res.workflowId ? prev.autoResolvedDecisions : undefined);
  state.preflightReceipts.set(run.runId, {
    runId: run.runId,
    workflowId: res.workflowId,
    blockingQuestionCount: blockingQuestions.length,
    ...(blockingQuestionIds.length > 0 ? { blockingQuestionIds } : {}),
    ...(Object.keys(blockingQuestionOptions).length > 0 ? { blockingQuestionOptions } : {}),
    ...(autoResolvedDecisions ? { autoResolvedDecisions } : {}),
    completedAt: Date.now(),
  });
  logEv(store, run.runId, 'assessment', {
    phase: 'preflight',
    workflowId: res.workflowId,
    blockingQuestionCount: blockingQuestions.length,
  });
  const headlessNoAskUserTool =
    blockingQuestions.length > 0 && hooks?.canAskUser ? !hooks.canAskUser(exec.agent) : false;
  return okRes({
    action: 'preflight',
    runId: run.runId,
    workflowId: res.workflowId,
    blockingQuestions,
    ...(headlessNoAskUserTool ? { headlessNoAskUserTool: true } : {}),
    ...(res.codebaseSummary !== undefined ? { codebaseSummary: res.codebaseSummary } : {}),
  });
}

function persistAutoResolvedDecisions(
  rc: RunContext,
  decisions: readonly { readonly topic: string; readonly decision: string; readonly evidence: string }[] | undefined,
): number {
  if (!decisions?.length) return 0;
  let count = 0;
  for (const [idx, d] of decisions.entries()) {
    const topic = asStr(d.topic);
    const decision = asStr(d.decision);
    const evidence = asStr(d.evidence);
    if (!topic && !decision) continue;
    rc.store.upsertLedgerNote(rc.binding.workspaceRoot, {
      noteId: `ruling-${sha256Hex(`${rc.run.runId}:${idx}:${topic}:${decision}`).slice(0, 12)}`,
      kind: 'ruling_precedent',
      scopePath: evidence.split(':')[0]?.trim() || '.',
      title: topic || decision,
      summary: truncateUtf8(`${decision}${evidence ? ` (evidence: ${evidence})` : ''}`, 400),
      status: 'active',
    });
    count += 1;
  }
  return count;
}

function validateClarificationGate(
  receipt: NonNullable<ReturnType<BerrycodeRuntimeState['preflightReceipts']['get']>>,
  answers: readonly { readonly questionId: string; readonly answer: string }[],
  clarsCount: number,
  interactiveAsk: boolean,
): { readonly legacy: boolean; readonly headlessDefaultClar: boolean; readonly errorDetail: string | null } {
  const answeredIds = new Set(answers.map((a) => a.questionId));
  const legacy =
    receipt.blockingQuestionCount > 0 &&
    new Set(receipt.blockingQuestionIds ?? []).size !== receipt.blockingQuestionCount;
  const missing = legacy
    ? []
    : (receipt.blockingQuestionIds ?? []).filter((id) => !answeredIds.has(id));
  const headlessDefaultClar =
    !interactiveAsk && receipt.blockingQuestionCount > 0 && answers.length === 0;
  const blocked = interactiveAsk
    ? (legacy ? answers.length === 0 : missing.length > 0) || clarsCount === 0
    : clarsCount === 0;

  if (receipt.blockingQuestionCount <= 0 || !blocked) {
    return { legacy, headlessDefaultClar, errorDetail: null };
  }
  const missingLabel = legacy ? 'any one human answer; legacy receipt' : missing.join(', ') || 'all';
  const errorDetail = interactiveAsk
    ? 'Blocking preflight questions require host-recorded human clarification answers ' +
      `(unanswered: ${missingLabel})`
    : 'No ask_user_question tool in headless profile; ' +
      'pass explicit Recommended default CLAR-* items in record_clarification(items)';
  return { legacy, headlessDefaultClar, errorDetail };
}

function handleRecordClarificationAction(
  args: Record<string, unknown>,
  exec: DshToolExecution,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  hooks?: ToolHostHooks,
): DshToolResult {
  const { run, store } = rc;
  const receipt = state.preflightReceipts.get(run.runId);
  if (!receipt) return errRes('GUARD_BLOCKED', 'preflight must complete before record_clarification');

  const rawItems = Array.isArray(args.items) ? args.items.map(asRec) : [];
  const clars: UpsertRequirementInput[] = rawItems
    .map((i, idx) => {
      const id = asStr(i.reqId) || `CLAR-${idx + 1}`;
      return {
        reqId: id.startsWith('CLAR-') ? id : `CLAR-${id}`,
        kind: 'CLAR' as const,
        status: 'active' as const,
        statement: asStr(i.statement),
        revisionIntroduced: run.objectiveRevision,
      };
    })
    .filter((c) => c.statement.length > 0);

  const interactiveAsk = hooks?.canAskUser ? hooks.canAskUser(exec.agent) : true;
  const answers = state.clarificationAnswers.get(run.runId) ?? [];
  const gate = validateClarificationGate(receipt, answers, clars.length, interactiveAsk);
  if (gate.errorDetail) return errRes('GUARD_BLOCKED', gate.errorDetail);

  if (clars.length > 0) store.upsertRequirements(run.runId, clars);
  const autoResolvedCount =
    receipt.blockingQuestionCount === 0
      ? persistAutoResolvedDecisions(rc, receipt.autoResolvedDecisions)
      : 0;
  store.updateRunFields(run.runId, { ultracodeClarified: true });
  logEv(store, run.runId, 'assessment', {
    phase: 'clarification',
    clarifiedCount: clars.length,
    autoResolvedCount,
    ...(gate.legacy ? { legacyReceipt: true } : {}),
    ...(gate.headlessDefaultClar ? { mode: 'headless_recommended_defaults' } : {}),
  });
  return okRes({
    action: 'record_clarification',
    runId: run.runId,
    clarifiedCount: clars.length,
    autoResolvedCount,
    ultracodeClarified: true,
    ...(gate.legacy ? { legacyReceipt: true } : {}),
    ...(gate.headlessDefaultClar ? { mode: 'headless_recommended_defaults' } : {}),
  });
}

async function prepareLockOracles(
  run: RunRecord,
  repoRoot: string,
  parsed: { oracles: UpsertOracleInput[]; metas: [string, OracleMeta][] },
  allUnits: readonly WorkUnitRecord[],
  config: DshPluginConfig | undefined,
): Promise<
  | { readonly ok: true; readonly oracles: UpsertOracleInput[]; readonly metas: [string, OracleMeta][] }
  | { readonly ok: false; readonly res: DshToolResult }
> {
  const baseline = await characterizeOraclesAtLock({ runId: run.runId, repoRoot, oracles: parsed.oracles, config });
  if (!baseline.ok) return { ok: false, res: errRes('GUARD_BLOCKED', baseline.reason) };
  const oracles = await captureBaselineFailureSigs({
    runId: run.runId,
    repoRoot,
    baseCommitSha: run.baseCommitSha,
    oracles: markDeferredWave0Oracles(baseline.oracles, allUnits),
    units: allUnits,
    config,
  });
  return { ok: true, oracles, metas: syncMetaRedReceipts(parsed.metas, oracles, run.runId) };
}

async function handleLockPlanAction(
  args: Record<string, unknown>,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const reqs = parseReqs(args.reqs, run.objectiveRevision);
  const units = inheritSketchReqIds(parseUnits(args.units, run.objectiveRevision), rc.units, mem.sketchReqIds, run.runId);
  const lockCfg = hooks?.config ?? hooks?.commandDeps?.()?.config;
  // R8: repo-wide leases block before anything is parsed / characterised / persisted (whole batch, nothing written).
  const wideErr = repoWideScopeError(units, repoWideLeasesAllowed(lockCfg));
  if (wideErr) return wideErr;
  const allUnits = mergeBy(rc.units, units, (u) => u.unitId);
  const prodGlobs = allUnits.filter((u) => u.status !== 'retired').flatMap((u) => u.allowedWriteGlobs);
  const parsed = parseOracles(
    args.oracles,
    binding.workspaceRoot,
    run.runId,
    run.workspaceTreeEpoch,
    prodGlobs,
  );
  const dbMeta = store.getOracleMetaMap(run.runId);
  const mutGap = findLockPlanMutationGap({
    existingReqs: rc.requirements,
    existingUnits: rc.units,
    existingOracles: rc.oracles.map((o) => ({
      ...o,
      lockedTestPaths: dbMeta.get(o.oracleId)?.lockedTestPaths ?? mem.oracleMeta.get(`${run.runId}:${o.oracleId}`)?.lockedTestPaths ?? [],
    })),
    incomingReqs: reqs,
    incomingUnits: units,
    incomingOracles: parsed.oracles,
  });
  if (mutGap) return errRes('GUARD_BLOCKED', mutGap);
  const testGuardErr = validateLockPlanTestsWithDiffGuard(
    binding.workspaceRoot,
    parsed.oracles,
    listBaseCommitFiles(binding.workspaceRoot, run.baseCommitSha),
  );
  if (testGuardErr) return errRes('FIREWALL_BLOCKED', testGuardErr);
  const prep = await prepareLockOracles(run, binding.workspaceRoot, parsed, allUnits, lockCfg);
  if (!prep.ok) return prep.res;
  const { oracles, metas } = prep;

  const cand = buildSnapshot(rc, state, mem, {
    requirements: mergeBy(rc.requirements, reqs, (r) => r.reqId),
    units: allUnits,
    oracles: mergeBy(rc.oracles, oracles, (o) => o.oracleId),
  });
  const tr = transitionRun(cand, { type: 'plan_locked' });
  if (!tr.ok) return errRes(tr.code, tr.reason, { gaps: lockPlanGaps(cand) });

  for (const [k, v] of metas) mem.oracleMeta.set(k, v);
  if (reqs.length > 0) store.upsertRequirements(run.runId, reqs);
  if (units.length > 0) store.upsertUnits(run.runId, units);
  if (oracles.length > 0) store.upsertOracles(run.runId, oracles);
  for (const u of units) {
    mem.failSigs.delete(`${run.runId}:${u.unitId}`);
    if (u.isSketch) {
      mem.sketchReqIds.set(`${run.runId}:${u.unitId}`, [...(u.sketchReqIds?.length ? u.sketchReqIds : u.reqIds)]);
    }
  }
  applyTr(store, run.runId, tr, { sliceId: asStr(args.sliceId) || null });
  resetC5IfPositiveTransition(state, run.runId, tr.event, undefined, run.workspaceTreeEpoch);
  state.turnStopInterventions.delete(run.runId);
  state.pendingAmendments.delete(run.runId);
  return okRes({
    action: 'lock_plan',
    runId: run.runId,
    state: tr.to,
    reqsUpserted: reqs.length,
    unitsUpserted: units.length,
    oraclesUpserted: oracles.length,
    ...repoWideScopeWarning(units),
  });
}

/** 仓级 glob（剥离 `./` 前缀后恰为 double-star、slash-star、bare star 或 double-star-slash-star）：租约等于整仓。 */
const REPO_WIDE_GLOB_RE = /^(?:\*\*|\/\*|\*|\*\*\/\*)$/;

export interface RepoWideScopeWarning {
  readonly code: 'REPO_WIDE_WRITE_SCOPE';
  readonly unitIds: readonly string[];
  readonly globs: readonly string[];
  readonly detail: string;
}

type ScopedUnit = { readonly unitId: string; readonly allowedWriteGlobs: readonly string[] };

/** `[unitId, repo-wide globs]` per unit that carries at least one bare repo-wide glob. */
function repoWideUnits(units: readonly ScopedUnit[]): [string, string[]][] {
  return units
    .map(
      (u): [string, string[]] => [
        u.unitId,
        u.allowedWriteGlobs.filter((g) => REPO_WIDE_GLOB_RE.test(g.replace(/^(?:\.\/)+/, ''))),
      ],
    )
    .filter(([, wide]) => wide.length > 0);
}

/**
 * R8（lead 产品裁决）：仓级写租约阻断。`lock_plan` / `refine_sketch` 对 `allowedWriteGlobs` 含裸仓级 glob 的 unit 一律以
 * `REPO_WIDE_WRITE_SCOPE` 拒绝（整批不落库），除非配置 `allowRepoWideLeases: true`（默认 false，见 core `config.ts`）。
 * 返回 null 表示放行。
 */
export function repoWideScopeError(units: readonly ScopedUnit[], allow: boolean): DshToolResult | null {
  const wide = repoWideUnits(units);
  if (allow || wide.length === 0) return null;
  const unitIds = wide.map(([id]) => id);
  const globs = [...new Set(wide.flatMap(([, g]) => g))];
  return errRes('REPO_WIDE_WRITE_SCOPE', REPO_WIDE_DETAIL, { unitIds, globs });
}

const REPO_WIDE_DETAIL =
  'allowedWriteGlobs is repo-wide for the listed units: the lease would cover the whole repository ' +
  '(minus locked tests/closure, forbidden globs and governance paths). Narrow it to the directories/files the unit ' +
  'actually writes, or set plugin config allowRepoWideLeases: true to allow repo-wide leases.';

/**
 * R7：`allowedWriteGlobs` 自放大。V2-R04 只要求 task 写域非空，R7 因此只产出非阻断 `scopeWarning`；R8 起仓级 glob 默认在
 * `repoWideScopeError` 阻断，本警告只在 `allowRepoWideLeases: true` 时出现（语义：让模型与人类看见该租约实际等于整仓）。
 */
export function repoWideScopeWarning(units: readonly ScopedUnit[]): {
  readonly scopeWarning: RepoWideScopeWarning;
} | Record<never, never> {
  const wide = repoWideUnits(units);
  if (wide.length === 0) return {};
  return {
    scopeWarning: {
      code: 'REPO_WIDE_WRITE_SCOPE',
      unitIds: wide.map(([id]) => id),
      globs: [...new Set(wide.flatMap(([, g]) => g))],
      detail:
        'allowedWriteGlobs is repo-wide for the listed units: the lease covers the whole repository ' +
        '(minus locked tests/closure, forbidden globs and governance paths). Prefer explicit directories/files.',
    },
  };
}

function findUnclosedPrecedingSlice(
  units: readonly WorkUnitRecord[],
  slice: WorkUnitRecord,
): WorkUnitRecord | undefined {
  return units.find((u) => {
    if (u.kind !== 'slice' || u.unitId === slice.unitId) return false;
    if (u.status === 'done' || u.status === 'retired') return false;
    if (!u.isSketch) return true;
    if (u.seq !== slice.seq) return u.seq < slice.seq;
    if (u.wave !== slice.wave) return u.wave < slice.wave;
    return u.unitId < slice.unitId;
  });
}

function validateRefineSketchSlice(
  rc: RunContext,
  sliceId: string,
  args: Record<string, unknown>,
  lockCfg: DshPluginConfig | undefined,
):
  | { readonly ok: true; readonly slice: WorkUnitRecord; readonly tasks: UpsertUnitInput[] }
  | { readonly ok: false; readonly res: DshToolResult } {
  if (rc.run.state !== 'SCOPING') {
    return { ok: false, res: errRes('GUARD_BLOCKED', `refine_sketch requires SCOPING state (current: ${rc.run.state})`) };
  }
  const slice = rc.units.find((u) => u.unitId === sliceId && u.kind === 'slice' && u.isSketch);
  if (!slice) return { ok: false, res: errRes('GUARD_BLOCKED', `Sketch slice ${sliceId || '(empty)'} not found`) };
  const prevSlice = rc.run.tier >= 3 ? findUnclosedPrecedingSlice(rc.units, slice) : undefined;
  if (prevSlice) {
    return { ok: false, res: errRes('GUARD_BLOCKED', `Preceding slice ${prevSlice.unitId} must pass A1 slice_closeout before refining ${sliceId}`) };
  }
  const tasks = parseUnits(args.tasks, rc.run.objectiveRevision, sliceId, 'task').map((t) => ({ ...t, isSketch: false }));
  if (tasks.length === 0) return { ok: false, res: errRes('GUARD_BLOCKED', `refine_sketch requires non-empty tasks for slice ${sliceId}`) };
  const emptyGlob = tasks.find((t) => t.allowedWriteGlobs.length === 0);
  if (emptyGlob) {
    return { ok: false, res: errRes('GUARD_BLOCKED', `EMPTY_ALLOWED_WRITE_GLOBS: task ${emptyGlob.unitId} requires non-empty allowedWriteGlobs`) };
  }
  const wideErr = repoWideScopeError(tasks, repoWideLeasesAllowed(lockCfg));
  if (wideErr) return { ok: false, res: wideErr };
  const existingU = new Set(rc.units.map((u) => u.unitId));
  const dupU = tasks.find((t) => existingU.has(t.unitId));
  if (dupU) return { ok: false, res: errRes('GUARD_BLOCKED', `refine_sketch cannot overwrite existing unit ${dupU.unitId}`) };
  return { ok: true, slice, tasks };
}

async function handleRefineSketchAction(
  args: Record<string, unknown>,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  const sliceId = asStr(args.sliceId);
  const lockCfg = hooks?.config ?? hooks?.commandDeps?.()?.config;
  const check = validateRefineSketchSlice(rc, sliceId, args, lockCfg);
  if (!check.ok) return check.res;
  const { slice, tasks } = check;

  const prodGlobs = mergeBy(rc.units, tasks, (u) => u.unitId)
    .filter((u) => u.status !== 'retired')
    .flatMap((u) => u.allowedWriteGlobs);
  const parsed = parseOracles(
    args.oracles,
    binding.workspaceRoot,
    run.runId,
    run.workspaceTreeEpoch,
    prodGlobs,
  );
  const existingO = new Set(rc.oracles.map((o) => o.oracleId));
  const dupO = parsed.oracles.find((o) => existingO.has(o.oracleId));
  if (dupO) return errRes('GUARD_BLOCKED', `refine_sketch cannot overwrite existing oracle ${dupO.oracleId}`);
  const baseFiles = listBaseCommitFiles(binding.workspaceRoot, run.baseCommitSha);
  const testGuardErr = validateLockPlanTestsWithDiffGuard(binding.workspaceRoot, parsed.oracles, baseFiles);
  if (testGuardErr) return errRes('FIREWALL_BLOCKED', testGuardErr);

  const sketchReqs = mem.sketchReqIds.get(`${run.runId}:${sliceId}`) ?? (slice.sketchReqIds?.length ? slice.sketchReqIds : slice.reqIds);
  const refined = new Set([...asArr(args.reqIds), ...tasks.flatMap((t) => t.reqIds)]);
  const missing = sketchReqs.filter((id) => !refined.has(id));
  if (missing.length > 0) {
    return errRes(
      'GUARD_BLOCKED',
      `Refined slice ${sliceId} dropped sketch requirements: ${missing.join(', ')}`,
      { missingReqIds: missing },
    );
  }
  const covered = new Set(
    [...rc.oracles, ...parsed.oracles]
      .filter((o) => o.proofStatus !== 'retired' && (o.kind === 'unit' || o.kind === 'integration'))
      .flatMap((o) => o.reqIds),
  );
  const uncovered = [...refined].filter((id) => !covered.has(id));
  if (uncovered.length > 0) {
    return errRes(
      'GUARD_BLOCKED',
      `Refined slice ${sliceId} missing behavioral oracle coverage: ${uncovered.join(', ')}`,
      { uncoveredReqIds: uncovered },
    );
  }
  const refinedSlice = { ...slice, isSketch: false, reqIds: [...refined], status: slice.status === 'sketch' ? 'pending' as const : slice.status };
  const prep = await prepareLockOracles(run, binding.workspaceRoot, parsed, mergeBy(rc.units, [refinedSlice, ...tasks], (u) => u.unitId), lockCfg);
  if (!prep.ok) return prep.res;
  const { oracles, metas } = prep;

  for (const [k, v] of metas) mem.oracleMeta.set(k, v);
  mem.sketchReqIds.set(`${run.runId}:${sliceId}`, [...sketchReqs]);
  store.upsertUnits(run.runId, [refinedSlice, ...tasks]);
  if (oracles.length > 0) store.upsertOracles(run.runId, oracles);
  logEv(store, run.runId, 'checkpoint', { action: 'refine_sketch', sliceId, tasksUpserted: tasks.length });
  state.turnStopInterventions.delete(run.runId);
  hooks?.onSliceRefined?.(run.runId, sliceId);
  return okRes({
    action: 'refine_sketch',
    runId: run.runId,
    sliceId,
    tasksUpserted: tasks.length,
    oraclesUpserted: oracles.length,
    ...repoWideScopeWarning(tasks),
  });
}

async function handleAmendAction(
  args: Record<string, unknown>,
  exec: DshToolExecution,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const { run, store, binding } = rc;
  if (!state.consumeHumanAmendToken(run.runId)) {
    return errRes(
      'GUARD_BLOCKED',
      'amend 仅允许由人类 /berry amend 签发一次性令牌触发，禁止模型自调',
    );
  }
  let tr: TransitionResult | null = null;
  if (run.state !== 'SCOPING') {
    const ev =
      run.state === 'PAUSED'
        ? ({ type: 'resume_replan' } as const)
        : ({ type: 'amend_or_refine', mode: 'amend' } as const);
    tr = transitionRun(buildSnapshot(rc, state, mem, { humanAmendAuthorized: true }), ev);
    if (!tr.ok) return errRes(tr.code, tr.reason);
    resetC5IfPositiveTransition(state, run.runId, tr.event, undefined, run.workspaceTreeEpoch);
  }
  const addedReqs = parseReqs(args.addedReqs, run.objectiveRevision + 1).map(
    ({ reqId, kind, statement, forbiddenGlobs }) => ({
      reqId,
      kind,
      statement,
      ...(forbiddenGlobs ? { forbiddenGlobs } : {}),
    }),
  );
  const impactedUnitIds = asArr(args.impactedUnitIds);
  const reconciled = store.reconcileAmendment({
    runId: run.runId,
    newObjective: asStr(args.newObjective) || run.currentObjective,
    supersededReqIds: asArr(args.supersededReqIds),
    addedReqs,
    impactedUnitIds,
  });
  clearRunGapSignature(state, run.runId);
  if (tr?.ok) {
    applyTr(store, run.runId, tr);
    state.pauseReasons.delete(run.runId);
  }
  const affectedSlices = new Set(
    impactedUnitIds.map((id) => rc.units.find((u) => u.unitId === id)?.parentId ?? id),
  ).size;
  const amended = hooks?.onAmended
    ? await hooks.onAmended({
        runId: run.runId,
        workspaceRoot: binding.workspaceRoot,
        impactedUnitIds,
        affectedSlices,
        ...(exec.agent ? { agent: exec.agent } : {}),
      })
    : undefined;
  const nextState = loadRun(store, run.runId)?.run.state ?? 'SCOPING';
  if (amended?.ok === false) {
    return errRes(
      amended.errorCode ?? 'SHELL_WORKFLOW_REJECTED',
      amended.detail ?? 'Amendment assessment rejected',
      {
        action: 'amend',
        runId: run.runId,
        state: nextState,
        ...reconciled,
        cancelledSubagents: amended.cancelledSubagents,
        ...(amended.a3Verdict ? { a3Verdict: amended.a3Verdict } : {}),
      },
    );
  }
  return okRes({
    action: 'amend',
    runId: run.runId,
    state: nextState,
    ...reconciled,
    ...(amended
      ? {
          cancelledSubagents: amended.cancelledSubagents,
          ...(amended.a3Verdict ? { a3Verdict: amended.a3Verdict } : {}),
        }
      : {}),
  });
}

export async function handlePlan(
  args: Record<string, unknown>,
  exec: DshToolExecution,
  rc: RunContext,
  state: BerrycodeRuntimeState,
  mem: HostMem,
  hooks?: ToolHostHooks,
): Promise<DshToolResult> {
  const action = asStr(args.action);
  if (action === 'preflight') return handlePreflightAction(exec, rc, state, hooks);
  if (action === 'record_clarification') {
    return handleRecordClarificationAction(args, exec, rc, state, hooks);
  }
  if (action === 'lock_plan') return handleLockPlanAction(args, rc, state, mem, hooks);
  if (action === 'refine_sketch') return handleRefineSketchAction(args, rc, state, mem, hooks);
  if (action === 'amend') return handleAmendAction(args, exec, rc, state, mem, hooks);
  return errRes('GUARD_BLOCKED', `Unknown berry_plan action: ${action}`);
}
