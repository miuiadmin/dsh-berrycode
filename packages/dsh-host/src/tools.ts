/**
 * 三大单向锁存宿主工具（berry_plan / berry_step / berry_recall）（Layer 2）。
 * 契约依据：.agents/plans/dsh-host/design.md §2、docs/ARCHITECTURE.md §4–§5 & §7.1。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  computeDownstreamBlocked, computeInvariants, globMatches, lockPlanGaps, normalizePosixPath, reduceFailureRung, sha256Hex, shouldRecordRedReceipt, transitionRun, truncateUtf8,
  type AssessVerdict, type BerryErrorCode, type FailureCategory, type InPlaceOracleInput, type InvariantEvidence, type LedgerNote, type OracleExecutionReceipt, type OracleKind, type OracleRecord, type PauseReason, type ReqKind, type RequirementRecord, type RunRecord, type RunSnapshot, type TimeoutTier, type TransitionResult, type UnitKind, type WorkUnitRecord,
} from '@berrycode/core';
import {
  computeTestClosureHashes, computeWorktreeDigest, ControlPlaneTamperedError, decodeDiffBytes, execHardenedGit, listDirtyPaths, resolveSafePath, runArchFitnessCheck, runDiffGuard, runFlakyProbes, runNativeAnalyzers, runOracleInPlace, unbornStagedDiff, verifyGitControlPlane,
  type SqliteStateStore, type UpsertOracleInput, type UpsertRequirementInput, type UpsertUnitInput,
} from '@berrycode/engines';
import { listBaseCommitFiles, toCanonicalBaseRelPath } from './bridges/firewall-post-exec.js';
import { clearRunGapSignature, isHostAttestedWorkflowId } from './bridges/workflow-assess-gate.js';
import { dshAgentSessionId, unwrapDshAgent, type DshAgent, type DshContext, type DshToolDefinition, type DshToolExecution, type DshToolResult } from './dsh-types.js';
import { asRec, asStr, buildRunSnapshot, type BerrycodeRuntimeState, type BerrycodeServiceImpl, type SessionRunBinding } from './service.js';
import { executeBerryCommand } from './commands.js';
export interface ToolHostHooks {
  readonly runPreflightWorkflow?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly agent?: DshAgent }) => Promise<{ readonly ok?: boolean; readonly workflowId: string; readonly blockingQuestions?: readonly unknown[]; readonly codebaseSummary?: string; readonly autoResolvedDecisions?: readonly { readonly topic: string; readonly decision: string; readonly evidence: string }[]; readonly errorCode?: BerryErrorCode; readonly detail?: string }>;
  readonly runAssessmentWorkflow?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly checkpoint: string; readonly agent?: DshAgent }) => Promise<{ readonly ok: boolean; readonly verdict: AssessVerdict; readonly workflowId: string; readonly paused?: boolean; readonly pauseReason?: PauseReason; readonly remediationTasks?: readonly unknown[]; readonly remediationUnitIds?: readonly string[]; readonly errorCode?: BerryErrorCode; readonly detail?: string }>;
  readonly dispatchR2Subagent?: (args: { readonly runId: string; readonly unitId: string; readonly touchedPaths: readonly string[]; readonly failureSummary: string; readonly agent?: DshAgent }) => Promise<{ readonly dispatched: boolean; readonly selection?: string }>;
  readonly onSliceRefined?: (runId: string, sliceId: string) => void;
  readonly onAmended?: (args: { readonly runId: string; readonly workspaceRoot: string; readonly impactedUnitIds: readonly string[]; readonly affectedSlices: number; readonly agent?: DshAgent }) => Promise<{ readonly ok?: boolean; readonly cancelledSubagents: number; readonly a3Verdict?: AssessVerdict; readonly errorCode?: BerryErrorCode; readonly detail?: string }>;
  readonly onUnitVerified?: (runId: string, unitId: string, workspaceRoot: string, changedPaths?: readonly string[]) => Promise<void> | void;
  readonly onRunClosed?: (runId: string) => void;
  readonly awaitPendingBoot?: (sessionId: string) => Promise<unknown> | undefined;
  readonly canAskUser?: (agent?: DshAgent) => boolean;
  readonly runAnalyzers?: boolean;
  readonly commandDeps?: () => { readonly config?: import('./dsh-types.js').DshPluginConfig };
  /** 宿主是否没有斜杠命令通道（ACP/headless）。false/缺省 = 有 /berry 命令，不暴露自举入口。 */
  readonly bootstrapPlanTool?: () => boolean;
}
interface OracleMeta { lockedTestPaths: readonly string[]; lockedClosureHashes: Readonly<Record<string, string>>; timeoutTier: TimeoutTier; redReceiptSha: string | null; cwd?: string; runCount: number; }
interface RunData { readonly run: RunRecord; readonly requirements: readonly RequirementRecord[]; readonly units: readonly WorkUnitRecord[]; readonly oracles: readonly OracleRecord[]; }
interface RunContext extends RunData { readonly rootSessionId: string; readonly binding: SessionRunBinding; readonly store: SqliteStateStore; }
interface HostMem { readonly oracleMeta: Map<string, OracleMeta>; readonly sketchReqIds: Map<string, readonly string[]>; readonly attestations: Map<string, { readonly epoch: number; readonly ok: boolean; readonly workflowId: string; readonly verdict: AssessVerdict }>; readonly ladder: Map<string, { infraRetries: number; flakeIsolations: number }>; readonly failSigs: Map<string, string>; }
const RECALL_CAP = 1536;
const SYNTAX_ERR_RE = /\b(?:SyntaxError|IndentationError|TS\d{4}|Cannot find module)\b/i;
const TEST_FILE_ARG_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;
const asArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const okRes = (d: Record<string, unknown>): DshToolResult => ({ isError: false, content: JSON.stringify({ ok: true, ...d }) });
const errRes = (code: BerryErrorCode, detail: string, extra?: Record<string, unknown>): DshToolResult => ({ isError: true, content: JSON.stringify({ ok: false, code, detail, ...(extra ?? {}) }) });
const mergeBy = <T>(a: readonly T[], b: readonly T[], k: (x: T) => string): T[] => { const m = new Map<string, T>(); for (const x of a) m.set(k(x), x); for (const x of b) m.set(k(x), x); return [...m.values()]; };
const shaFile = (root: string, rel: string): string => { const p = join(root, rel); if (existsSync(p)) { try { return createHash('sha256').update(readFileSync(p)).digest('hex'); } catch { /* fallback */ } } return sha256Hex(rel); };
const computeGitTreeDigest = (repoRoot: string): Promise<string> => computeWorktreeDigest(repoRoot, false, true).catch(() => '');
export async function buildHostGitDiff(root: string, preDirty?: readonly { readonly path: string; readonly untracked: boolean; readonly status: string }[]): Promise<string> {
  const [gd, dirty] = await Promise.all([execHardenedGit(root, ['diff', 'HEAD']), preDirty ?? listDirtyPaths(root)]);
  const parts: string[] = gd.exitCode === 0 && gd.stdout.trim() ? [gd.stdout] : [];
  if (parts.length === 0 && gd.exitCode !== 0) { const cd = await execHardenedGit(root, ['diff', '--']); if (cd.exitCode === 0 && cd.stdout.trim()) parts.push(cd.stdout); }
  // W89-F3：unborn HEAD 不再整体抑制 staged——经 unbornStagedDiff 以既有本地 ref 树为基线只判新增/改后重暂存内容（与 CLI cmdCheck 对齐）。
  if (gd.exitCode !== 0) { const us = await unbornStagedDiff(root); if (us.trim()) parts.push(us); }
  for (const d of dirty) {
    if (!d.untracked || d.status !== '?') continue;
    try { const p = resolve(root, d.path), st = lstatSync(p); if (!st.isFile() || st.size > 2 * 1024 * 1024) continue; const text = decodeDiffBytes(readFileSync(p)); if (text === null) continue; const lines = text.replace(/\r?\n$/, '').split(/\r?\n/); parts.push(`diff --git a/${d.path} b/${d.path}\n--- /dev/null\n+++ b/${d.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`); } catch { /* ignore */ }
  }
  return parts.join('\n');
}
const fileLineCount = (p: string): number => { try { if (!lstatSync(p).isFile()) return 0; const s = readFileSync(p, 'utf8'); return s.length === 0 ? 0 : s.replace(/\r?\n$/, '').split(/\r?\n/).length; } catch { return 0; } };
function inspectLocFile(ws: string, scopePath: string): { ok: true; loc: number } | { ok: false; reason: string } {
  const safe = resolveSafePath(ws, scopePath);
  if (!safe.insideRepo || safe.nestedSubmodule) return { ok: false, reason: 'escapes repository' };
  try { const st = lstatSync(resolve(ws, scopePath)); return st.isFile() ? { ok: true, loc: fileLineCount(safe.resolvedPath) } : { ok: false, reason: 'must be a regular file' }; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, loc: 0 } : { ok: false, reason: 'unreadable' }; }
}
function evaluateDebtLedger(store: SqliteStateStore, ws: string): boolean {
  let ledgerOk = true; const now = Date.now();
  for (const n of store.listLedgerNotes(ws, 'debt')) {
    if (n.status === 'retired') continue;
    const locCheck = n.maxFileLoc != null ? inspectLocFile(ws, n.scopePath) : null;
    const locExceeded = locCheck !== null && (!locCheck.ok || locCheck.loc > n.maxFileLoc!);
    const due = (n.dueAt != null && now >= n.dueAt) || locExceeded;
    if (n.status === 'active' && due) { store.upsertLedgerNote(ws, { ...n, status: 'upgrade_due' }); ledgerOk = false; }
    else if (n.status === 'upgrade_due') { if (n.maxFileLoc != null && !due) store.upsertLedgerNote(ws, { ...n, status: 'active' }); else ledgerOk = false; }
  }
  return ledgerOk;
}
/** W103：Git 判定以 rev-parse 为准（workspaceRoot 可以是仓内子目录），返回真实仓根或 null（非 Git）。 */
async function gitTopLevel(root: string): Promise<string | null> {
  const r = await execHardenedGit(root, ['rev-parse', '--show-toplevel']); return r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}
async function checkHostGuards(root: string, changedPaths?: readonly string[], fallbackDiff = '', store?: SqliteStateStore) {
  const localRoot = resolveSafePath(root, '.').resolvedPath, repoRoot = await gitTopLevel(localRoot), isGitRepo = repoRoot !== null || existsSync(join(localRoot, '.git')), guardRoot = repoRoot ?? localRoot;
  const prefix = repoRoot !== null && repoRoot !== localRoot ? normalizePosixPath(relative(repoRoot, localRoot)) : '';
  const toGuard = (p: string): string => { const n = normalizePosixPath(p); return prefix && !n.startsWith(`${prefix}/`) ? normalizePosixPath(`${prefix}/${n}`) : n; };
  const cp = isGitRepo ? await verifyGitControlPlane(guardRoot) : { ok: true as const }, dirty = isGitRepo && cp.ok ? await listDirtyPaths(guardRoot) : undefined;
  const dirtyPaths = (dirty ?? []).filter((d) => d.status !== '!' && d.status !== 'R_ORIG').map((d) => normalizePosixPath(d.path));
  const toWs = (p: string): string => (prefix && p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : p), resolvedPaths = [...new Set([...dirtyPaths.map(toWs), ...(changedPaths ?? [])])];
  const guardPaths = [...new Set([...dirtyPaths, ...(changedPaths ?? []).map(toGuard)])];
  const diffText = isGitRepo ? (cp.ok ? await buildHostGitDiff(guardRoot, dirty) : '') : fallbackDiff;
  return { repoRoot: guardRoot, isGitRepo, cp, changedPaths: resolvedPaths, dg: diffText.trim() ? runDiffGuard({ repoRoot: guardRoot, changedPaths: guardPaths, diffText }) : null, arch: runArchFitnessCheck(guardRoot, guardPaths), ledgerOk: store ? evaluateDebtLedger(store, root) : true };
}
/** W103：物理 diff 由宿主从 Git 观测；null = 非 Git 工作区（保留旧语义），false = 单元写域内零改动。 */
async function scopedDiffObserved(root: string, globs: readonly string[]): Promise<boolean | null> {
  const localRoot = resolveSafePath(root, '.').resolvedPath, repoRoot = await gitTopLevel(localRoot), prefix = repoRoot === null || repoRoot === localRoot ? '' : `${normalizePosixPath(relative(repoRoot, localRoot))}/`; if (repoRoot === null) return null;
  // 目标产物存在（如 TDD RED 探针提交既有 stub）或写域内存在真实 diff 均可推进；两者皆无则失败关闭。
  return (await listDirtyPaths(repoRoot)).some((d) => d.status !== '!' && (globs.length === 0 || globs.some((g) => globMatches(prefix ? `${prefix}${g.replace(/^(?:\.\/)+/, '')}` : g.replace(/^(?:\.\/)+/, ''), normalizePosixPath(d.path))))) || globs.some((g) => { const n = g.replace(/^(?:\.\/)+/, ''), i = n.search(/[*?[{}]/), base = (i < 0 ? n : n.slice(0, i)).replace(/\/+$/, ''); return existsSync(resolve(root, base || '.')); });
}
const logEv = (s: SqliteStateStore, id: string, k: string, p: Record<string, unknown>, u: string | null = null): void => { s.runInShortTx((tx) => { tx.appendEvent(id, k, JSON.stringify(p), u); }); };
function clearRunMem(mem: HostMem, runId: string): void {
  const p = `${runId}:`;
  for (const m of [mem.oracleMeta, mem.sketchReqIds, mem.failSigs]) for (const k of m.keys()) if (k.startsWith(p)) m.delete(k);
  mem.attestations.delete(runId); mem.ladder.delete(runId);
}
const applyTr = (s: SqliteStateStore, id: string, tr: Extract<TransitionResult, { ok: true }>, meta: Record<string, unknown> = {}, u: string | null = null): void => {
  s.runInShortTx((tx) => { tx.updateRunState(id, tr.to, tr.outcome); tx.appendEvent(id, 'transition', JSON.stringify({ event: tr.event, from: tr.from, to: tr.to, ...(tr.outcome ? { outcome: tr.outcome } : {}), ...meta }), u); });
};
const loadRun = (s: SqliteStateStore, id: string): RunData | null => s.runInShortTx((tx) => { const run = tx.getRun(id); return run ? { run, requirements: tx.listRequirements(id), units: tx.listUnits(id), oracles: tx.listOracles(id) } : null; });
function buildSnapshot(d: RunData, state: BerrycodeRuntimeState, mem: HostMem, ov: { humanAmendAuthorized?: boolean; activeUnitHasDiff?: boolean; requirements?: readonly RequirementRecord[]; units?: readonly WorkUnitRecord[]; oracles?: readonly OracleRecord[]; invariantEvidence?: Partial<InvariantEvidence> } = {}): RunSnapshot {
  const { run } = d;
  const units = (ov.units ?? d.units).map((u) => { const s = mem.sketchReqIds.get(`${run.runId}:${u.unitId}`); return s ? { ...u, sketchReqIds: s } : u; });
  const wfId = run.lastAssessWorkflowId ?? '', att = mem.attestations.get(run.runId);
  const closeoutOk = run.lastAssessVerdict === 'READY_FOR_100PCT_CLOSEOUT' && wfId.length > 0 && !wfId.startsWith('deterministic-') && !wfId.startsWith('local-deterministic-');
  const attestationOk = run.tier < 3 ? true : closeoutOk && (isHostAttestedWorkflowId(state, run.runId, wfId) || Boolean(att?.ok && att.epoch >= run.workspaceTreeEpoch && att.workflowId === wfId && att.verdict === 'READY_FOR_100PCT_CLOSEOUT'));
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
function resolveRun(exec: DshToolExecution, state: BerrycodeRuntimeState): { readonly ok: true; readonly rc: RunContext } | { readonly ok: false; readonly res: DshToolResult } {
  const raw = exec.sessionId ?? dshAgentSessionId(exec.agent) ?? exec.agent?.id ?? '', rootSessionId = raw ? state.resolveRootSession(raw) : '';
  const binding = rootSessionId ? state.sessionToRun.get(rootSessionId) : undefined, store = binding ? state.stores.get(binding.workspaceRoot) : undefined;
  if (!binding || !store) return { ok: false, res: errRes('GUARD_BLOCKED', 'No active BerryCode run bound to this session') };
  const sentinel = store.assertIntegritySentinel();
  if (!sentinel.ok) { state.pauseReasons.set(binding.runId, 'CONTROL_PLANE_TAMPERED'); return { ok: false, res: errRes('CONTROL_PLANE_TAMPERED', sentinel.detail) }; }
  const data = loadRun(store, binding.runId);
  return data ? { ok: true, rc: { rootSessionId, binding, store, ...data } } : { ok: false, res: errRes('GUARD_BLOCKED', `Run ${binding.runId} not found`) };
}
function parseReqs(raw: unknown, rev: number): UpsertRequirementInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => {
    const r = asRec(x); const st = asStr(r.status);
    if (st && st !== 'active') throw new Error(`Requirement status "${st}" is forbidden in lock_plan; only human-authorized amend may supersede`);
    return { reqId: asStr(r.reqId), kind: (asStr(r.kind) || 'REQ') as ReqKind, status: 'active' as const, statement: asStr(r.statement), revisionIntroduced: typeof r.revisionIntroduced === 'number' ? r.revisionIntroduced : rev, forbiddenGlobs: asArr(r.forbiddenGlobs) };
  }).filter((r) => r.reqId.length > 0);
}
function parseUnits(raw: unknown, rev: number, parent: string | null = null, forceKind?: UnitKind): UpsertUnitInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x, idx) => {
    const u = asRec(x); const isSketch = forceKind === 'task' ? false : Boolean(u.isSketch);
    return {
      unitId: asStr(u.unitId), parentId: typeof u.parentId === 'string' ? u.parentId : parent, kind: forceKind ?? ((asStr(u.kind) || 'task') as UnitKind),
      seq: typeof u.seq === 'number' ? u.seq : idx + 1, wave: typeof u.wave === 'number' ? u.wave : 1, isSketch,
      title: asStr(u.title) || asStr(u.unitId), scopeSummary: asStr(u.scopeSummary), reqIds: asArr(u.reqIds), dependsOn: asArr(u.dependsOn),
      allowedWriteGlobs: asArr(u.allowedWriteGlobs), revisionBound: rev, retryRung: 0,
      status: (isSketch ? 'sketch' : 'pending') as WorkUnitRecord['status'], commitSha: null,
    };
  }).filter((u) => u.unitId.length > 0);
}
const TEST_INFRA_RE = /(?:^|\/)(?:node_modules|conftest\.py|pyproject\.toml|pytest\.ini|setup\.cfg|package\.json|tsconfig(?:\.[^/]+)?\.json|go\.(?:mod|work)|Cargo\.toml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|(?:vitest|jest)\.(?:config|setup)\.[^/]+|setupTests\.[^/]+|__tests__|tests?|fixtures?|helpers?)(?:\/|$)|\.(?:test|spec)\.[^/]+$|_test\.go$/i;
const filterClosureForProd = (hashes: Readonly<Record<string, string>>, lockedTestPaths: readonly string[], prodGlobs: readonly string[]): Record<string, string> => {
  const globs = prodGlobs.map((g) => g.replace(/^(?:\.\/)+/, '')).filter(Boolean), locked = new Set(lockedTestPaths.map((p) => normalizePosixPath(p)));
  return globs.length === 0 ? { ...hashes } : Object.fromEntries(Object.entries(hashes).filter(([p]) => { const n = normalizePosixPath(p); return locked.has(n) || TEST_INFRA_RE.test(n) || !globs.some((g) => globMatches(g, n)); }));
};
const inferOracleCwd = (root: string, argv: readonly string[], locked: readonly string[]): string | undefined => {
  const bin = (argv[0] ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '', marker = bin === 'go' ? 'go.mod' : bin === 'cargo' ? 'Cargo.toml' : (bin === 'python' || bin === 'python3') && argv[1] === '-m' && argv[2] === 'unittest' ? 'pyproject.toml' : null;
  if (!marker || existsSync(join(root, marker)) || (bin === 'go' && existsSync(join(root, 'go.work'))) || locked.length === 0) return undefined;
  for (let d = normalizePosixPath(locked[0]!).split('/').slice(0, -1); d.length > 0; d.pop()) { const rel = d.join('/'); if (existsSync(join(root, rel, marker)) || (bin === 'go' && existsSync(join(root, rel, 'go.work'))) || (marker === 'pyproject.toml' && existsSync(join(root, rel, 'tests')))) return rel; }
  return undefined;
};
const mergeReceipts = (a: OracleExecutionReceipt, b: OracleExecutionReceipt): OracleExecutionReceipt => ({ ...b, ok: a.ok && b.ok, exitCode: b.ok ? (a.exitCode ?? b.exitCode) : b.exitCode, durationMs: a.durationMs + b.durationMs, passedCount: a.passedCount || b.passedCount, failedCount: a.failedCount + b.failedCount, skippedCount: a.skippedCount + b.skippedCount, coveredPaths: [...new Set([...a.coveredPaths, ...b.coveredPaths])].sort(), v8DiffCoverage: b.v8DiffCoverage ?? a.v8DiffCoverage, summary: a.summary && b.summary ? `${a.summary} | ${b.summary}` : (b.summary || a.summary) });
function parseOracles(raw: unknown, root: string, runId: string, treeEpoch: number, prodGlobs: readonly string[] = []): { oracles: UpsertOracleInput[]; metas: [string, OracleMeta][] } {
  if (!Array.isArray(raw)) return { oracles: [], metas: [] };
  const inRepoFile = (p: string): string | null => toCanonicalBaseRelPath(root, p);
  const oracles: UpsertOracleInput[] = []; const metas: [string, OracleMeta][] = [];
  for (const x of raw) {
    const o = asRec(x); const oracleId = asStr(o.oracleId); if (!oracleId) continue;
    const kind = (asStr(o.kind) || 'unit') as OracleKind; const argv = asArr(o.argv); const rawLocked = asArr(o.lockedTestPaths); const behavioral = kind === 'unit' || kind === 'integration';
    const rawCwd = asStr(o.cwd), cwd = rawCwd ? (() => { const sc = resolveSafePath(root, rawCwd); if (!sc.insideRepo || sc.nestedSubmodule) throw new Error(`Oracle ${oracleId} cwd "${rawCwd}" escapes repository`); return normalizePosixPath(rawCwd) || '.'; })() : undefined;
    const lockedTestPaths = [...new Set(rawLocked.map((lp) => {
      if (/[*?]/.test(lp)) throw new Error(`Oracle ${oracleId} lockedTestPath "${lp}" must not contain glob wildcards`);
      const c = inRepoFile(lp); if (c && /[*?]/.test(c)) throw new Error(`Oracle ${oracleId} lockedTestPath "${lp}" must not contain glob wildcards`);
      if (c) return c; if (behavioral) throw new Error(`Oracle ${oracleId} lockedTestPath "${lp}" must resolve to an existing in-repo file`); return normalizePosixPath(lp);
    }))];
    if (behavioral && lockedTestPaths.length === 0) throw new Error(`Behavioral oracle ${oracleId} requires non-empty lockedTestPaths`);
    const canonArgv = [...argv];
    if (lockedTestPaths.length > 0) {
      const lockedSet = new Set(lockedTestPaths);
      for (let idx = 1; idx < argv.length; idx += 1) {
        const tok = argv[idx]!; if (!tok || tok.startsWith('-') || ((argv[idx - 1] === '-p' || argv[idx - 1] === '--pattern') && tok.includes('*'))) continue;
        const dcol = tok.indexOf('::'), sep = dcol >= 0 ? dcol : tok.search(/:\d+(?::\d+)?$/), cand = sep >= 0 ? tok.slice(0, sep) : tok, rootC = inRepoFile(cand), c = rootC ?? (cwd ? inRepoFile(`${cwd}/${cand}`) : null);
        if (behavioral && (c || TEST_FILE_ARG_RE.test(cand)) && (!c || !lockedSet.has(c))) throw new Error(`Oracle ${oracleId} argv test path "${cand}" is not covered by lockedTestPaths`);
        if (rootC && lockedSet.has(rootC)) canonArgv[idx] = sep >= 0 ? `${rootC}${tok.slice(sep)}` : rootC;
      }
    }
    const lockedClosureHashes = lockedTestPaths.length > 0 ? filterClosureForProd(computeTestClosureHashes(root, lockedTestPaths), lockedTestPaths, prodGlobs) : {};
    if (behavioral && Object.keys(lockedClosureHashes).length === 0) throw new Error(`Behavioral oracle ${oracleId} produced empty lockedClosureHashes`);
    const timeoutTier = (asStr(o.timeoutTier) || 'fast_30s') as TimeoutTier;
    metas.push([`${runId}:${oracleId}`, { lockedTestPaths, lockedClosureHashes, timeoutTier, redReceiptSha: null, ...(cwd ? { cwd } : {}), runCount: 0 }]);
    oracles.push({ oracleId, reqIds: asArr(o.reqIds), kind, argv: canonArgv, lockedTestPaths, lockedClosureHashes, timeoutTier, redReceiptSha: null, ...(cwd ? { cwd } : {}), proofStatus: 'unverified', dirtyEpoch: treeEpoch, provenEpoch: null, lastExitCode: null });
  }
  return { oracles, metas };
}
async function handlePlan(args: Record<string, unknown>, exec: DshToolExecution, rc: RunContext, state: BerrycodeRuntimeState, mem: HostMem, hooks?: ToolHostHooks): Promise<DshToolResult> {
  const { run, store, binding } = rc; const action = asStr(args.action);
  if (action === 'preflight') {
    if (run.tier < 3) return errRes('GUARD_BLOCKED', 'preflight is only available for T3 UltraCode runs');
    const res = hooks?.runPreflightWorkflow
      ? await hooks.runPreflightWorkflow({ runId: run.runId, workspaceRoot: binding.workspaceRoot, ...(exec.agent ? { agent: exec.agent } : {}) })
      : { ok: true as const, workflowId: 'local-preflight', blockingQuestions: [] as readonly unknown[] };
    if (res.ok === false) {
      const code = res.errorCode ?? 'SHELL_WORKFLOW_REJECTED'; logEv(store, run.runId, 'assessment', { phase: 'preflight', ok: false, workflowId: res.workflowId, errorCode: code, detail: res.detail ?? '' });
      return errRes(code, res.detail ?? 'Preflight workflow rejected', { workflowId: res.workflowId });
    }
    const blockingQuestions = res.blockingQuestions ?? [];
    const blockingQuestionIds = blockingQuestions.map((q) => asStr((q as Record<string, unknown>)?.id)).filter((id): id is string => id.length > 0);
    const blockingQuestionOptions = Object.fromEntries(blockingQuestions.map((q) => { const r = q as Record<string, unknown>; return [asStr(r?.id), Array.isArray(r?.options) ? r.options.map((o) => asStr((o as Record<string, unknown>)?.label)).filter(Boolean) : []] as const; }).filter(([id]) => id.length > 0));
    const prev = state.preflightReceipts.get(run.runId);
    const autoResolvedDecisions = res.autoResolvedDecisions ?? (prev?.workflowId === res.workflowId ? prev.autoResolvedDecisions : undefined);
    state.preflightReceipts.set(run.runId, { runId: run.runId, workflowId: res.workflowId, blockingQuestionCount: blockingQuestions.length, ...(blockingQuestionIds.length > 0 ? { blockingQuestionIds } : {}), ...(Object.keys(blockingQuestionOptions).length > 0 ? { blockingQuestionOptions } : {}), ...(autoResolvedDecisions ? { autoResolvedDecisions } : {}), completedAt: Date.now() });
    logEv(store, run.runId, 'assessment', { phase: 'preflight', workflowId: res.workflowId, blockingQuestionCount: blockingQuestions.length });
    const headlessNoAskUserTool = blockingQuestions.length > 0 && hooks?.canAskUser ? !hooks.canAskUser(exec.agent) : false;
    return okRes({ action, runId: run.runId, workflowId: res.workflowId, blockingQuestions, ...(headlessNoAskUserTool ? { headlessNoAskUserTool: true } : {}), ...(res.codebaseSummary !== undefined ? { codebaseSummary: res.codebaseSummary } : {}) });
  }
  if (action === 'record_clarification') {
    const receipt = state.preflightReceipts.get(run.runId);
    if (!receipt) return errRes('GUARD_BLOCKED', 'preflight must complete before record_clarification');
    const rawItems = Array.isArray(args.items) ? args.items.map(asRec) : [];
    const clars: UpsertRequirementInput[] = rawItems.map((i, idx) => { const id = asStr(i.reqId) || `CLAR-${idx + 1}`; return { reqId: id.startsWith('CLAR-') ? id : `CLAR-${id}`, kind: 'CLAR' as const, status: 'active' as const, statement: asStr(i.statement), revisionIntroduced: run.objectiveRevision }; }).filter((c) => c.statement.length > 0);
    const interactiveAsk = hooks?.canAskUser ? hooks.canAskUser(exec.agent) : true;
    const answers = state.clarificationAnswers.get(run.runId) ?? [], answeredIds = new Set(answers.map((a) => a.questionId));
    const legacy = receipt.blockingQuestionCount > 0 && new Set(receipt.blockingQuestionIds ?? []).size !== receipt.blockingQuestionCount;
    const missing = legacy ? [] : (receipt.blockingQuestionIds ?? []).filter((id) => !answeredIds.has(id));
    const headlessDefaultClar = !interactiveAsk && receipt.blockingQuestionCount > 0 && answers.length === 0;
    const blocked = interactiveAsk ? (legacy ? answers.length === 0 : missing.length > 0) || clars.length === 0 : clars.length === 0;
    if (receipt.blockingQuestionCount > 0 && blocked) {
      return errRes('GUARD_BLOCKED', interactiveAsk ? `Blocking preflight questions require host-recorded human clarification answers (unanswered: ${legacy ? 'any one human answer; legacy receipt' : missing.join(', ') || 'all'})` : 'No ask_user_question tool in headless profile; pass explicit Recommended default CLAR-* items in record_clarification(items)');
    }
    if (clars.length > 0) store.upsertRequirements(run.runId, clars);
    let autoResolvedCount = 0;
    if (receipt.blockingQuestionCount === 0 && receipt.autoResolvedDecisions?.length) {
      for (const [idx, d] of receipt.autoResolvedDecisions.entries()) {
        const topic = asStr(d.topic); const decision = asStr(d.decision); const evidence = asStr(d.evidence);
        if (!topic && !decision) continue;
        store.upsertLedgerNote(binding.workspaceRoot, { noteId: `ruling-${sha256Hex(`${run.runId}:${idx}:${topic}:${decision}`).slice(0, 12)}`, kind: 'ruling_precedent', scopePath: evidence.split(':')[0]?.trim() || '.', title: topic || decision, summary: truncateUtf8(`${decision}${evidence ? ` (evidence: ${evidence})` : ''}`, 400), status: 'active' });
        autoResolvedCount += 1;
      }
    }
    store.updateRunFields(run.runId, { ultracodeClarified: true });
    logEv(store, run.runId, 'assessment', { phase: 'clarification', clarifiedCount: clars.length, autoResolvedCount, ...(legacy ? { legacyReceipt: true } : {}), ...(headlessDefaultClar ? { mode: 'headless_recommended_defaults' } : {}) });
    return okRes({ action, runId: run.runId, clarifiedCount: clars.length, autoResolvedCount, ultracodeClarified: true, ...(legacy ? { legacyReceipt: true } : {}), ...(headlessDefaultClar ? { mode: 'headless_recommended_defaults' } : {}) });
  }
  if (action === 'lock_plan') {
    const reqs = parseReqs(args.reqs, run.objectiveRevision); const units = parseUnits(args.units, run.objectiveRevision);
    const allUnits = mergeBy(rc.units, units, (u) => u.unitId);
    const prodGlobs = allUnits.filter((u) => u.status !== 'retired').flatMap((u) => u.allowedWriteGlobs);
    const { oracles, metas } = parseOracles(args.oracles, binding.workspaceRoot, run.runId, run.workspaceTreeEpoch, prodGlobs);
    const cand = buildSnapshot(rc, state, mem, { requirements: mergeBy(rc.requirements, reqs, (r) => r.reqId), units: allUnits, oracles: mergeBy(rc.oracles, oracles, (o) => o.oracleId) });
    const tr = transitionRun(cand, { type: 'plan_locked' });
    if (!tr.ok) return errRes(tr.code, tr.reason, { gaps: lockPlanGaps(cand) });
    for (const [k, v] of metas) mem.oracleMeta.set(k, v);
    if (reqs.length > 0) store.upsertRequirements(run.runId, reqs);
    if (units.length > 0) store.upsertUnits(run.runId, units);
    if (oracles.length > 0) store.upsertOracles(run.runId, oracles);
    for (const u of units) { mem.failSigs.delete(`${run.runId}:${u.unitId}`); if (u.isSketch) mem.sketchReqIds.set(`${run.runId}:${u.unitId}`, [...u.reqIds]); }
    applyTr(store, run.runId, tr, { sliceId: asStr(args.sliceId) || null }); state.turnStopInterventions.delete(run.runId); state.pendingAmendments.delete(run.runId);
    return okRes({ action, runId: run.runId, state: tr.to, reqsUpserted: reqs.length, unitsUpserted: units.length, oraclesUpserted: oracles.length });
  }
  if (action === 'refine_sketch') {
    if (run.state !== 'SCOPING') return errRes('GUARD_BLOCKED', `refine_sketch requires SCOPING state (current: ${run.state})`);
    const sliceId = asStr(args.sliceId); const slice = rc.units.find((u) => u.unitId === sliceId && u.kind === 'slice' && u.isSketch);
    if (!slice) return errRes('GUARD_BLOCKED', `Sketch slice ${sliceId || '(empty)'} not found`);
    const prevSlice = run.tier >= 3 ? rc.units.find((u) => u.kind === 'slice' && u.unitId !== slice.unitId && u.status !== 'done' && u.status !== 'retired' && (!u.isSketch || u.seq < slice.seq || (u.seq === slice.seq && (u.wave < slice.wave || (u.wave === slice.wave && u.unitId < slice.unitId))))) : undefined;
    if (prevSlice) return errRes('GUARD_BLOCKED', `Preceding slice ${prevSlice.unitId} must pass A1 slice_closeout before refining ${sliceId}`);
    const tasks = parseUnits(args.tasks, run.objectiveRevision, sliceId, 'task').map((t) => ({ ...t, isSketch: false }));
    if (tasks.length === 0) return errRes('GUARD_BLOCKED', `refine_sketch requires non-empty tasks for slice ${sliceId}`);
    const existingU = new Set(rc.units.map((u) => u.unitId)); const dupU = tasks.find((t) => existingU.has(t.unitId));
    if (dupU) return errRes('GUARD_BLOCKED', `refine_sketch cannot overwrite existing unit ${dupU.unitId}`);
    const prodGlobs = mergeBy(rc.units, tasks, (u) => u.unitId).filter((u) => u.status !== 'retired').flatMap((u) => u.allowedWriteGlobs);
    const { oracles, metas } = parseOracles(args.oracles, binding.workspaceRoot, run.runId, run.workspaceTreeEpoch, prodGlobs);
    const existingO = new Set(rc.oracles.map((o) => o.oracleId)); const dupO = oracles.find((o) => existingO.has(o.oracleId));
    if (dupO) return errRes('GUARD_BLOCKED', `refine_sketch cannot overwrite existing oracle ${dupO.oracleId}`);
    const sketchReqs = mem.sketchReqIds.get(`${run.runId}:${sliceId}`) ?? slice.reqIds;
    const refined = new Set([...asArr(args.reqIds), ...tasks.flatMap((t) => t.reqIds)]);
    const missing = sketchReqs.filter((id) => !refined.has(id));
    if (missing.length > 0) return errRes('GUARD_BLOCKED', `Refined slice ${sliceId} dropped sketch requirements: ${missing.join(', ')}`, { missingReqIds: missing });
    const covered = new Set([...rc.oracles, ...oracles].filter((o) => o.proofStatus !== 'retired' && (o.kind === 'unit' || o.kind === 'integration')).flatMap((o) => o.reqIds));
    const uncovered = [...refined].filter((id) => !covered.has(id));
    if (uncovered.length > 0) return errRes('GUARD_BLOCKED', `Refined slice ${sliceId} missing behavioral oracle coverage: ${uncovered.join(', ')}`, { uncoveredReqIds: uncovered });
    for (const [k, v] of metas) mem.oracleMeta.set(k, v);
    mem.sketchReqIds.set(`${run.runId}:${sliceId}`, [...sketchReqs]);
    store.upsertUnits(run.runId, [{ ...slice, isSketch: false, reqIds: [...refined], status: slice.status === 'sketch' ? 'pending' : slice.status }, ...tasks]);
    if (oracles.length > 0) store.upsertOracles(run.runId, oracles);
    logEv(store, run.runId, 'checkpoint', { action, sliceId, tasksUpserted: tasks.length }); state.turnStopInterventions.delete(run.runId); hooks?.onSliceRefined?.(run.runId, sliceId);
    return okRes({ action, runId: run.runId, sliceId, tasksUpserted: tasks.length, oraclesUpserted: oracles.length });
  }
  if (action === 'amend') {
    if (!state.consumeHumanAmendToken(run.runId)) return errRes('GUARD_BLOCKED', 'amend 仅允许由人类 /berry amend 签发一次性令牌触发，禁止模型自调');
    let tr: TransitionResult | null = null;
    if (run.state !== 'SCOPING') {
      tr = transitionRun(buildSnapshot(rc, state, mem, { humanAmendAuthorized: true }), run.state === 'PAUSED' ? { type: 'resume_replan' } : { type: 'amend_or_refine', mode: 'amend' });
      if (!tr.ok) return errRes(tr.code, tr.reason);
    }
    const addedReqs = parseReqs(args.addedReqs, run.objectiveRevision + 1).map(({ reqId, kind, statement, forbiddenGlobs }) => ({ reqId, kind, statement, ...(forbiddenGlobs ? { forbiddenGlobs } : {}) }));
    const impactedUnitIds = asArr(args.impactedUnitIds);
    const reconciled = store.reconcileAmendment({ runId: run.runId, newObjective: asStr(args.newObjective) || run.currentObjective, supersededReqIds: asArr(args.supersededReqIds), addedReqs, impactedUnitIds });
    clearRunGapSignature(state, run.runId);
    if (tr?.ok) { applyTr(store, run.runId, tr); state.pauseReasons.delete(run.runId); }
    const affectedSlices = new Set(impactedUnitIds.map((id) => rc.units.find((u) => u.unitId === id)?.parentId ?? id)).size;
    const amended = hooks?.onAmended ? await hooks.onAmended({ runId: run.runId, workspaceRoot: binding.workspaceRoot, impactedUnitIds, affectedSlices, ...(exec.agent ? { agent: exec.agent } : {}) }) : undefined;
    const nextState = loadRun(store, run.runId)?.run.state ?? 'SCOPING';
    if (amended?.ok === false) return errRes(amended.errorCode ?? 'SHELL_WORKFLOW_REJECTED', amended.detail ?? 'Amendment assessment rejected', { action, runId: run.runId, state: nextState, ...reconciled, cancelledSubagents: amended.cancelledSubagents, ...(amended.a3Verdict ? { a3Verdict: amended.a3Verdict } : {}) });
    return okRes({ action, runId: run.runId, state: nextState, ...reconciled, ...(amended ? { cancelledSubagents: amended.cancelledSubagents, ...(amended.a3Verdict ? { a3Verdict: amended.a3Verdict } : {}) } : {}) });
  }
  return errRes('GUARD_BLOCKED', `Unknown berry_plan action: ${action}`);
}
async function runVerification(args: Record<string, unknown>, rc: RunContext, unit: WorkUnitRecord, service: BerrycodeServiceImpl, mem: HostMem, hooks?: ToolHostHooks): Promise<{ failCode: BerryErrorCode | null; failCat: FailureCategory; failDetail: string; failedOracleId?: string; receipts: OracleExecutionReceipt[]; changedPaths: readonly string[]; isGitRepo: boolean }> {
  const { run, store, binding } = rc; const explicitPaths = Array.isArray(args.changedPaths) ? asArr(args.changedPaths) : undefined; const receipts: OracleExecutionReceipt[] = [];
  const { isGitRepo, cp, changedPaths, dg, arch } = await checkHostGuards(binding.workspaceRoot, explicitPaths, typeof args.diffText === 'string' ? args.diffText : '');
  const scopeDirty = unit.allowedWriteGlobs.length > 0 ? changedPaths.filter((p) => unit.allowedWriteGlobs.some((g) => globMatches(g.replace(/^(?:\.\/)+/, ''), p))) : changedPaths;
  const unitPaths = [...new Set([...(scopeDirty.length > 0 ? scopeDirty : changedPaths), ...(explicitPaths ?? [])])];
  if (!cp.ok) return { failCode: 'CONTROL_PLANE_TAMPERED', failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: cp.detail ?? 'Git control plane tampered', receipts, changedPaths: unitPaths, isGitRepo };
  if (dg && !dg.ok) return { failCode: 'FIREWALL_BLOCKED', failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: dg.findings.map((f) => `${f.ruleId}@${f.path}:${f.line ?? 0} ${f.message}`).join('; '), receipts, changedPaths: unitPaths, isGitRepo };
  if (arch.length > 0) return { failCode: 'ORACLE_FAILED', failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: arch.map((f) => `${f.analyzer}@${f.path}:${f.line ?? 0} ${f.message}`).join('; '), receipts, changedPaths: unitPaths, isGitRepo };
  if (hooks?.runAnalyzers !== false) {
    const rep = await runNativeAnalyzers(binding.workspaceRoot, unitPaths);
    if (!rep.ok) return { failCode: 'ORACLE_FAILED', failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: rep.findings.map((f) => `${f.analyzer}: ${f.message}`).join('; '), receipts, changedPaths: unitPaths, isGitRepo };
  }
  for (const ext of service.getAnalyzers()) {
    const errs = (await ext.analyze(binding.workspaceRoot, unitPaths)).filter((f) => f.severity === 'error');
    if (errs.length > 0) return { failCode: 'ORACLE_FAILED', failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: errs.map((f) => `${ext.id}: ${f.message}`).join('; '), receipts, changedPaths: unitPaths, isGitRepo };
  }
  const verifiers = service.getVerifiers(), baseVerifiers = verifiers.filter((v) => v.mode !== 'chain'), chainVerifiers = verifiers.filter((v) => v.mode === 'chain');
  const dbMeta = store.getOracleMetaMap(run.runId);
  const explicitTreeDigest = asStr(args.candidateTreeDigest); // W106：摘要按 oracle 重算（Go/Rust 构建产物会让起点摘要误判 MUTATED）；显式传入优先
  const minCov = typeof args.minCoverage === 'number' && Number.isFinite(args.minCoverage) ? args.minCoverage : args.enforceCoverage === true ? 0.8 : null;
  const inactiveReqs = new Set(rc.requirements.filter((r) => r.status !== 'active').map((r) => r.reqId));
  const pendingReqs = new Set(rc.units.filter((u) => u.unitId !== unit.unitId && u.status !== 'done' && u.status !== 'retired' && (u.kind === 'task' || u.isSketch)).flatMap((u) => u.reqIds).filter((id) => !inactiveReqs.has(id)));
  const matchingOracles = rc.oracles.filter((x) => x.proofStatus !== 'retired' && x.reqIds.some((id) => unit.reqIds.includes(id)));
  const readyOracles = matchingOracles.filter((x) => x.reqIds.length <= 1 || !x.reqIds.some((id) => pendingReqs.has(id)));
  const lastUnit = !rc.units.some((u) => u.unitId !== unit.unitId && (u.kind === 'task' || u.isSketch) && (u.status === 'pending' || u.status === 'in_progress'));
  const staleProven = new Set(lastUnit ? rc.oracles.filter((x) => x.proofStatus !== 'retired' && x.provenEpoch !== null && (x.proofStatus !== 'proven' || x.provenEpoch < Math.max(x.dirtyEpoch, run.workspaceTreeEpoch)) && !x.reqIds.some((id) => pendingReqs.has(id))).map((x) => x.oracleId) : []);
  const runOracles = [...new Set([...(readyOracles.length > 0 ? readyOracles : matchingOracles), ...rc.oracles.filter((x) => staleProven.has(x.oracleId))])];
  const baseFiles = isGitRepo ? listBaseCommitFiles(binding.workspaceRoot, run.baseCommitSha) : null;
  const prodGlobs = rc.units.filter((u) => u.status !== 'retired').flatMap((u) => u.allowedWriteGlobs);
  for (const o of runOracles) {
    const key = `${run.runId}:${o.oracleId}`;
    const dbm = dbMeta.get(o.oracleId); const memm = mem.oracleMeta.get(key); const cwd = dbm?.cwd ?? memm?.cwd;
    const meta: OracleMeta = dbm ? { ...dbm, ...(cwd ? { cwd } : {}), runCount: memm?.runCount ?? 0 } : (memm ?? { lockedTestPaths: [], lockedClosureHashes: {}, timeoutTier: 'fast_30s' as TimeoutTier, redReceiptSha: null, runCount: 0 });
    const canonDrafts = o.provenEpoch === null && baseFiles !== null && meta.lockedTestPaths.length > 0 ? meta.lockedTestPaths.map((p) => toCanonicalBaseRelPath(binding.workspaceRoot, p)) : [];
    const draftSet = canonDrafts.length > 0 && canonDrafts.every((c): c is string => c !== null && !/[*?]/.test(c) && !baseFiles!.has(c)) ? new Set(canonDrafts as string[]) : null;
    const activeClosureHashes = draftSet ? { ...filterClosureForProd(computeTestClosureHashes(binding.workspaceRoot, [...draftSet]), [...draftSet], prodGlobs), ...Object.fromEntries(Object.entries(meta.lockedClosureHashes).filter(([k]) => !draftSet.has(normalizePosixPath(k)))) } : meta.lockedClosureHashes;
    mem.oracleMeta.set(key, meta);
    const oracleCwd = meta.cwd ?? (baseVerifiers.length === 0 ? inferOracleCwd(binding.workspaceRoot, o.argv, meta.lockedTestPaths) : undefined);
    const input: InPlaceOracleInput = { repoRoot: binding.workspaceRoot, ...(oracleCwd ? { cwd: oracleCwd } : {}), oracleId: o.oracleId, kind: o.kind, argv: o.argv, timeoutTier: meta.timeoutTier, lockedClosureHashes: activeClosureHashes, candidateTreeDigest: explicitTreeDigest || (isGitRepo ? await computeGitTreeDigest(binding.workspaceRoot) : '') };
    let receipt = baseVerifiers.length > 0 ? await baseVerifiers[0]!.verify(input) : await runOracleInPlace(input), chainFailed = false;
    for (let i = 1; i < baseVerifiers.length && receipt.ok; i += 1) receipt = mergeReceipts(receipt, await baseVerifiers[i]!.verify(input));
    for (let i = 0; i < chainVerifiers.length && receipt.ok; i += 1) { receipt = mergeReceipts(receipt, await chainVerifiers[i]!.verify(input)); if (!receipt.ok) chainFailed = true; }
    receipts.push(receipt); const firstRun = meta.runCount === 0; meta.runCount += 1;
    const covLow = receipt.ok && minCov !== null && o.reqIds.some((id) => unit.reqIds.includes(id)) && receipt.v8DiffCoverage !== null && receipt.v8DiffCoverage < minCov;
    if (receipt.ok && !covLow) {
      meta.lockedClosureHashes = activeClosureHashes;
      store.upsertOracles(run.runId, [{ ...o, lockedTestPaths: meta.lockedTestPaths, lockedClosureHashes: activeClosureHashes, timeoutTier: meta.timeoutTier, redReceiptSha: meta.redReceiptSha, ...(meta.cwd ? { cwd: meta.cwd } : {}), proofStatus: 'proven', provenEpoch: run.workspaceTreeEpoch, lastExitCode: receipt.exitCode ?? 0, v8DiffCoverage: receipt.v8DiffCoverage, lastSummary: receipt.summary }]);
      if (receipt.coveredPaths.length > 0) store.replaceOracleDepIndex(run.runId, o.oracleId, receipt.coveredPaths.map((p) => ({ repoPath: p, fileSha256: shaFile(binding.workspaceRoot, p) })));
      logEv(store, run.runId, 'verification', { oracleId: o.oracleId, ok: true, passedCount: receipt.passedCount }, unit.unitId);
      continue;
    }
    const failSummary = covLow ? `Rung 4 coverage ${(receipt.v8DiffCoverage! * 100).toFixed(1)}% < ${(minCov! * 100).toFixed(1)}% threshold (${o.oracleId})` : receipt.summary;
    let failCat: FailureCategory = covLow ? 'DETERMINISTIC_CODE_DEFECT' : (receipt.failureCategory ?? 'DETERMINISTIC_CODE_DEFECT');
    const failCode: BerryErrorCode = covLow ? 'ORACLE_FAILED' : (receipt.errorCode ?? 'ORACLE_FAILED');
    if (!covLow && !chainFailed && baseVerifiers.length === 0 && failCode === 'ORACLE_FAILED' && failCat !== 'ENV_INFRA' && args.enableFlakyProbes !== false && o.argv.length > 0 && existsSync(binding.workspaceRoot) && (args.checkFlaky === true || failCat === 'SUSPECTED_FLAKE')) {
      const touches = args.touchesChangedSurface === true || (unitPaths.length > 0 && unitPaths.some((p) => receipt.coveredPaths.includes(p) || meta.lockedTestPaths.includes(p)));
      const probe = await runFlakyProbes({ oracleInput: input, touchesChangedSurface: touches, initialReceipt: receipt });
      failCat = probe.category; receipts.push(...probe.receipts);
    }
    if (!covLow && shouldRecordRedReceipt({ oracleKind: o.kind, wave: unit.wave, isNewOracle: o.proofStatus === 'unverified', firstRun, failureCategory: failCat, failureIsSyntaxError: SYNTAX_ERR_RE.test(receipt.summary), redReceiptSha: meta.redReceiptSha })) {
      meta.redReceiptSha = sha256Hex(`${run.runId}:${o.oracleId}:${receipt.exitCode ?? 'null'}:${receipt.summary}`);
    }
    store.upsertOracles(run.runId, [{ ...o, lockedTestPaths: meta.lockedTestPaths, lockedClosureHashes: meta.lockedClosureHashes, timeoutTier: meta.timeoutTier, redReceiptSha: meta.redReceiptSha, ...(meta.cwd ? { cwd: meta.cwd } : {}), proofStatus: 'failed', lastExitCode: receipt.exitCode, v8DiffCoverage: receipt.v8DiffCoverage, lastSummary: failSummary }]);
    logEv(store, run.runId, 'verification', { oracleId: o.oracleId, ok: false, errorCode: failCode, failureCategory: failCat, redReceiptSha: meta.redReceiptSha, ...(covLow ? { v8DiffCoverage: receipt.v8DiffCoverage, minCoverage: minCov } : {}) }, unit.unitId);
    return { failCode, failCat, failDetail: failSummary, failedOracleId: o.oracleId, receipts, changedPaths: unitPaths, isGitRepo };
  }
  return { failCode: null, failCat: 'DETERMINISTIC_CODE_DEFECT', failDetail: '', receipts, changedPaths: unitPaths, isGitRepo };
}
async function handleStep(args: Record<string, unknown>, exec: DshToolExecution, rc: RunContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, mem: HostMem, hooks?: ToolHostHooks): Promise<DshToolResult> {
  const { run, store, binding } = rc; const action = asStr(args.action);
  if (action === 'claim_unit') {
    const unitId = asStr(args.unitId); const unit = rc.units.find((u) => u.unitId === unitId);
    if (!unit || unit.status === 'retired' || unit.status === 'blocked_by_upstream') return errRes('GUARD_BLOCKED', `Unit ${unitId || '(empty)'} is unavailable to claim`);
    if (run.state !== 'EXECUTING') return errRes('GUARD_BLOCKED', `claim_unit requires EXECUTING state (current: ${run.state})`);
    const unmetDeps = unit.dependsOn.filter((dep) => rc.units.find((u) => u.unitId === dep)?.status !== 'done');
    if (unmetDeps.length > 0) return errRes('GUARD_BLOCKED', `Unit ${unitId} has unmet dependsOn: ${unmetDeps.join(', ')}`);
    store.updateRunFields(run.runId, { activeUnitId: unitId }); store.upsertUnits(run.runId, [{ ...unit, status: 'in_progress' }]);
    logEv(store, run.runId, 'checkpoint', { action, unitId }, unitId); state.turnStopInterventions.delete(run.runId);
    return okRes({ action, runId: run.runId, unitId, status: 'in_progress' });
  }
  if (action === 'submit_unit') {
    const writers = state.activeBackgroundWriters.get(run.runId);
    if (writers && writers.size > 0) return errRes('BACKGROUND_JOB_ACTIVE', `Active background writers block submit_unit: ${[...writers].join(', ')}`);
    const unitId = asStr(args.unitId) || run.activeUnitId || ''; const unit = rc.units.find((u) => u.unitId === unitId);
    if (!unit) return errRes('GUARD_BLOCKED', `Unit ${unitId || '(empty)'} not found`);
    if (unit.status === 'retired' || unit.status === 'done') return errRes('GUARD_BLOCKED', `Unit ${unitId} is ${unit.status} and cannot be submitted`);
    if (run.activeUnitId !== null && run.activeUnitId !== unitId) return errRes('GUARD_BLOCKED', `Unit ${unitId} does not match claimed active_unit_id ${run.activeUnitId}`);
    // W103：模型自报的 hasDiff 不再被信任；Git 工作区一律以宿主观测到的、落在该单元写域内的物理 diff 为准。
    const observed = await scopedDiffObserved(binding.workspaceRoot, unit.allowedWriteGlobs);
    const readyTr = transitionRun(buildSnapshot(rc, state, mem, { activeUnitHasDiff: observed ?? args.hasDiff !== false, ...(unit.status === 'verifying' ? { units: rc.units.map((u) => (u.unitId === unitId ? { ...u, status: 'in_progress' as const } : u)) } : {}) }), { type: 'unit_ready' });
    if (!readyTr.ok) return errRes(readyTr.code, readyTr.reason);
    store.upsertUnits(run.runId, [{ ...unit, status: 'verifying' }]); applyTr(store, run.runId, readyTr, { unitId }, unitId); state.turnStopInterventions.delete(run.runId);
    const { failCode, failCat, failDetail, failedOracleId, receipts, changedPaths: verPaths, isGitRepo } = await runVerification(args, rc, unit, service, mem, hooks);
    const post = loadRun(store, run.runId)!;
    if (!failCode) {
      const doneUnit: UpsertUnitInput = { ...unit, status: 'done', lastFailureSig: null, commitSha: asStr(args.commitSha) || unit.commitSha };
      mem.failSigs.delete(`${run.runId}:${unitId}`);
      const patches: UpsertUnitInput[] = [doneUnit]; let sliceCloseoutRequired: string | undefined;
      if (unit.parentId) {
        const parent = post.units.find((u) => u.unitId === unit.parentId && u.kind === 'slice' && !u.isSketch);
        const sibs = parent ? post.units.filter((u) => u.parentId === parent.unitId && u.status !== 'retired') : [];
        if (parent && sibs.length > 0 && sibs.every((s) => s.unitId === unitId || s.status === 'done')) {
          patches.push({ ...parent, status: run.tier >= 3 ? 'verifying' : 'done' });
          if (run.tier >= 3) sliceCloseoutRequired = parent.unitId;
        }
      }
      store.upsertUnits(run.runId, patches);
      const pMap = new Map(patches.map((u) => [u.unitId, u]));
      const updated = post.units.map((u) => pMap.get(u.unitId) ?? u);
      let nextState = post.run.state;
      if (updated.some((u) => u.status === 'pending')) {
        const adv = transitionRun(buildSnapshot(post, state, mem, { units: updated }), { type: 'retry_or_advance', mode: 'advance' });
        if (adv.ok) { nextState = adv.to; applyTr(store, run.runId, adv, { unitId }, unitId); }
      }
      let pendingIntegrationTreeSha: string | undefined;
      if (isGitRepo) { try { const wt = await execHardenedGit(binding.workspaceRoot, ['write-tree']); const sha = wt.exitCode === 0 ? wt.stdout.trim() : ''; if (/^[0-9a-f]{40,64}$/i.test(sha)) pendingIntegrationTreeSha = sha; } catch { /* unborn repo */ } }
      const nextCount = post.run.unitsDoneSinceAssess + 1;
      store.updateRunFields(run.runId, { activeUnitId: null, unitsDoneSinceAssess: nextCount, ...(pendingIntegrationTreeSha ? { pendingIntegrationTreeSha } : {}) });
      const changedPaths = verPaths.length > 0 ? verPaths : [...new Set(receipts.flatMap((r) => r.coveredPaths))];
      await hooks?.onUnitVerified?.(run.runId, unitId, binding.workspaceRoot, changedPaths);
      return okRes({ action, runId: run.runId, unitId, unitStatus: 'done', state: nextState, unitsDoneSinceAssess: nextCount, ...(sliceCloseoutRequired ? { sliceCloseoutRequired } : {}), receipts });
    }
    if (failCode === 'CONTROL_PLANE_TAMPERED') {
      state.pauseReasons.set(run.runId, 'CONTROL_PLANE_TAMPERED');
      const brk = transitionRun(buildSnapshot(post, state, mem), { type: 'breaker_or_redline', reason: 'CONTROL_PLANE_TAMPERED' });
      if (brk.ok) applyTr(store, run.runId, brk, { reason: 'CONTROL_PLANE_TAMPERED', pauseReason: 'CONTROL_PLANE_TAMPERED' }, unitId);
      return errRes('CONTROL_PLANE_TAMPERED', failDetail, { state: 'PAUSED', receipts });
    }
    const c = mem.ladder.get(run.runId) ?? { infraRetries: 0, flakeIsolations: 0 };
    const fk = `${run.runId}:${unitId}`, sig = sha256Hex(`${unitId}:${failCode}:${failDetail}`), prevSig = unit.lastFailureSig !== undefined ? unit.lastFailureSig : (mem.failSigs.get(fk) ?? null);
    const ladder = reduceFailureRung({ retryRung: unit.retryRung, infraRetries: c.infraRetries, flakeIsolations: c.flakeIsolations }, failCat, { sameFailureSignature: prevSig === sig });
    mem.ladder.set(run.runId, { infraRetries: ladder.next.infraRetries, flakeIsolations: ladder.next.flakeIsolations }); mem.failSigs.set(fk, sig);
    if (ladder.decision === 'BREAKER') {
      const blocked = computeDownstreamBlocked(post.units, unitId); const bSet = new Set(blocked);
      store.upsertUnits(run.runId, [{ ...unit, retryRung: ladder.next.retryRung, lastFailureSig: sig, status: 'in_progress' }, ...post.units.filter((u) => bSet.has(u.unitId)).map((u) => ({ ...u, status: 'blocked_by_upstream' as const }))]);
      const reason: PauseReason = ladder.code === 'INFRA_UNHEALTHY' ? 'INFRA_UNHEALTHY' : ladder.code === 'FLAKY_STORM_EXCEEDED' ? 'FLAKY_STORM_EXCEEDED' : 'R3_BREAKER';
      const brk = transitionRun(buildSnapshot(post, state, mem), { type: 'breaker_or_redline', reason });
      if (brk.ok) { state.pauseReasons.set(run.runId, reason); applyTr(store, run.runId, brk, { reason, pauseReason: reason, blockedUnitIds: blocked }, unitId); }
      return errRes(ladder.code ?? failCode, `${ladder.reason}: ${failDetail}`, { decision: ladder.decision, retryRung: ladder.next.retryRung, blockedUnitIds: blocked, state: 'PAUSED', receipts });
    }
    const touchedPaths = verPaths.length > 0 ? verPaths : [...unit.allowedWriteGlobs];
    if (ladder.decision === 'ISOLATE_DEBT') {
      store.upsertLedgerNote(binding.workspaceRoot, { noteId: `flake-${sha256Hex(`${run.runId}:${unitId}:${failedOracleId ?? ''}:${ladder.next.flakeIsolations}`).slice(0, 12)}`, kind: 'debt', scopePath: touchedPaths[0] ?? '.', title: `Flaky oracle isolated (${failedOracleId ?? unitId})`, summary: truncateUtf8(`Isolated suspected flake #${ladder.next.flakeIsolations}/3 for ${unitId}: ${failDetail}`, 400), ceiling: 'max 3 flake isolations per run', dueAt: null, maxFileLoc: null, upgradePlan: `Stabilize flaky oracle ${failedOracleId ?? unitId} and remove isolation`, status: 'active' });
    }
    let r2Dispatch: { readonly dispatched: boolean; readonly selection?: string } | undefined;
    if (ladder.decision === 'FRESH_SUBAGENT' && hooks?.dispatchR2Subagent) {
      try { r2Dispatch = await hooks.dispatchR2Subagent({ runId: run.runId, unitId, touchedPaths, failureSummary: failDetail, ...(exec.agent ? { agent: exec.agent } : {}) }); } catch { r2Dispatch = { dispatched: false }; }
    }
    store.upsertUnits(run.runId, [{ ...unit, retryRung: ladder.next.retryRung, lastFailureSig: sig, status: 'in_progress' }]);
    const retryTr = transitionRun(buildSnapshot(post, state, mem), { type: 'retry_or_advance', mode: 'retry' });
    if (retryTr.ok) applyTr(store, run.runId, retryTr, { decision: ladder.decision, ...(r2Dispatch ? { r2Dispatch } : {}) }, unitId);
    return errRes(failCode, `${ladder.reason}${failedOracleId ? ` [${failedOracleId}]` : ''}: ${failDetail}`, { decision: ladder.decision, retryRung: ladder.next.retryRung, state: 'EXECUTING', ...(failedOracleId ? { failedOracleId } : {}), ...(r2Dispatch ? { r2Dispatch } : {}), receipts });
  }
  if (action === 'assess') {
    const checkpoint = asStr(args.checkpoint) || 'manual';
    let verdict: AssessVerdict; let workflowId: string; let paused: boolean | undefined; let pauseReason: PauseReason | undefined; let remediationTasks: readonly unknown[] | undefined; let remediationUnitIds: readonly string[] | undefined;
    if (hooks?.runAssessmentWorkflow) {
      const res = await hooks.runAssessmentWorkflow({ runId: run.runId, workspaceRoot: binding.workspaceRoot, checkpoint, ...(exec.agent ? { agent: exec.agent } : {}) });
      if (!res.ok) {
        mem.attestations.set(run.runId, { epoch: run.workspaceTreeEpoch, ok: false, workflowId: res.workflowId, verdict: res.verdict });
        logEv(store, run.runId, 'assessment', { checkpoint, ok: false, workflowId: res.workflowId, verdict: res.verdict, errorCode: res.errorCode });
        return errRes(res.errorCode ?? 'SHELL_WORKFLOW_REJECTED', res.detail ?? `Assessment rejected (${res.verdict})`, { workflowId: res.workflowId, verdict: res.verdict });
      }
      verdict = res.verdict; workflowId = res.workflowId; paused = res.paused; pauseReason = res.pauseReason; remediationTasks = res.remediationTasks; remediationUnitIds = res.remediationUnitIds;
    } else {
      if (run.tier >= 3) return errRes('ULTRACODE_ASSESSMENT_REQUIRED', 'T3 assessment requires host-direct runAssessmentWorkflow hook; local self-certification is forbidden');
      const g = await checkHostGuards(binding.workspaceRoot, [], '', store);
      const inv = computeInvariants(buildSnapshot(rc, state, mem, { invariantEvidence: { controlPlaneOk: g.cp.ok, antiSlopOk: g.dg?.ok ?? true, architectureOk: g.arch.length === 0, ledgerOk: g.ledgerOk } }));
      const hasSketch = rc.units.some((u) => u.kind === 'slice' && u.isSketch && u.status !== 'retired' && u.status !== 'done');
      const hasOpen = rc.units.some((u) => u.status === 'pending' || u.status === 'in_progress' || u.status === 'verifying');
      verdict = rc.oracles.some((o) => o.proofStatus === 'failed') ? 'REMEDIATION_REQUIRED' : (inv.allClosed && !hasOpen && !hasSketch) ? 'READY_FOR_100PCT_CLOSEOUT' : (hasSketch && !hasOpen) ? 'REFINE_NEXT_SLICE' : 'CONTINUE';
      workflowId = `local-deterministic-${checkpoint}`;
    }
    const clean = verdict !== 'REMEDIATION_REQUIRED' && verdict !== 'PAUSE_FOR_HUMAN';
    const attestedOk = verdict === 'READY_FOR_100PCT_CLOSEOUT' && workflowId.length > 0 && !workflowId.startsWith('deterministic-') && !workflowId.startsWith('local-deterministic-');
    store.updateRunFields(run.runId, { lastAssessEpoch: run.workspaceTreeEpoch, lastAssessVerdict: verdict, lastAssessWorkflowId: workflowId, ...(clean ? { unitsDoneSinceAssess: 0 } : {}) });
    mem.attestations.set(run.runId, { epoch: run.workspaceTreeEpoch, ok: attestedOk, workflowId, verdict });
    state.turnStopInterventions.delete(run.runId);
    let post = loadRun(store, run.runId) ?? rc;
    if (clean && checkpoint === 'slice_closeout') {
      const doneSlices = post.units.filter((u) => { const kids = u.kind === 'slice' && u.status === 'verifying' ? post.units.filter((c) => c.parentId === u.unitId && c.kind === 'task' && c.status !== 'retired') : []; return kids.length > 0 && kids.every((c) => c.status === 'done'); }).map((u) => ({ ...u, status: 'done' as const }));
      if (doneSlices.length > 0) { store.upsertUnits(run.runId, doneSlices); post = loadRun(store, run.runId) ?? post; }
    }
    let nextState = post.run.state;
    if (post.run.state === 'VERIFYING' && verdict === 'REFINE_NEXT_SLICE') {
      const refTr = transitionRun(buildSnapshot(post, state, mem), { type: 'refine_next_slice' });
      if (refTr.ok) { applyTr(store, run.runId, refTr, { checkpoint, workflowId }); nextState = refTr.to; }
    }
    logEv(store, run.runId, 'assessment', { checkpoint, ok: true, workflowId, verdict, epoch: run.workspaceTreeEpoch, state: nextState });
    return okRes({ action, runId: run.runId, checkpoint, verdict, workflowId, assessEpoch: run.workspaceTreeEpoch, state: nextState, ...(paused !== undefined ? { paused } : {}), ...(pauseReason ? { pauseReason } : {}), ...(remediationTasks ? { remediationTasks } : {}), ...(remediationUnitIds?.length ? { remediationUnitIds } : {}) });
  }
  if (action === 'record_ruling') {
    const scopePath = asStr(args.scopePath); const title = asStr(args.title); const summary = truncateUtf8(asStr(args.summary), 400);
    if (!scopePath || !title || !summary) return errRes('GUARD_BLOCKED', 'record_ruling requires scopePath, title, and summary');
    const note: LedgerNote = { noteId: `ruling-${randomUUID().slice(0, 8)}`, kind: 'ruling_precedent', scopePath, title, summary, status: 'active' };
    store.upsertLedgerNote(binding.workspaceRoot, note); logEv(store, run.runId, 'ruling', { noteId: note.noteId, scopePath, title });
    return okRes({ action, noteId: note.noteId, kind: note.kind, scopePath, title });
  }
  if (action === 'close') {
    const { cp, dg, arch, ledgerOk } = await checkHostGuards(binding.workspaceRoot, [], '', store);
    const tr = transitionRun(buildSnapshot(rc, state, mem, { invariantEvidence: { controlPlaneOk: cp.ok, antiSlopOk: dg?.ok ?? true, architectureOk: arch.length === 0, ledgerOk } }), { type: 'all_invariants_closed' });
    if (!tr.ok) return errRes(tr.code, tr.reason);
    const finalSummary = asStr(args.finalSummary);
    applyTr(store, run.runId, tr, { finalSummary }); state.clearSessionRun(rc.rootSessionId); clearRunMem(mem, run.runId); hooks?.onRunClosed?.(run.runId);
    return okRes({ action, runId: run.runId, state: tr.to, outcome: tr.outcome, finalSummary });
  }
  return errRes('GUARD_BLOCKED', `Unknown berry_step action: ${action}`);
}
function handleRecall(args: Record<string, unknown>, rc: RunContext, state: BerrycodeRuntimeState): DshToolResult {
  const { run, store, binding } = rc;
  if (run.tier < 3) return errRes('GUARD_BLOCKED', 'berry_recall is only available for T3 UltraCode runs');
  const action = asStr(args.action);
  if (action === 'search') {
    const query = asStr(args.query); const scopePath = asStr(args.scopePath) || undefined;
    const limitBytes = Math.min(typeof args.maxBytes === 'number' && args.maxBytes > 0 ? Math.floor(args.maxBytes) : RECALL_CAP, RECALL_CAP);
    return okRes({ action, query, limitBytes, notes: store.searchLedgerNotes(query, scopePath, limitBytes, binding.workspaceRoot) });
  }
  if (action === 'record_debt') {
    const scopePath = asStr(args.scopePath); const title = asStr(args.title); const summary = truncateUtf8(asStr(args.summary), 400);
    const ceiling = asStr(args.ceiling); const upgradePlan = asStr(args.upgradePlan);
    if (!scopePath || !title || !summary || !ceiling || !upgradePlan) return errRes('GUARD_BLOCKED', 'record_debt requires scopePath, title, summary, ceiling, and upgradePlan');
    const note: LedgerNote = { noteId: `debt-${randomUUID().slice(0, 8)}`, kind: 'debt', scopePath, title, summary, ceiling, dueAt: typeof args.dueAt === 'number' ? args.dueAt : null, maxFileLoc: typeof args.maxFileLoc === 'number' ? args.maxFileLoc : null, upgradePlan, status: 'active' };
    store.upsertLedgerNote(binding.workspaceRoot, note); logEv(store, run.runId, 'checkpoint', { action, noteId: note.noteId, scopePath, title });
    return okRes({ action, noteId: note.noteId, kind: note.kind, scopePath, title, ceiling, dueAt: note.dueAt, maxFileLoc: note.maxFileLoc, upgradePlan });
  }
  if (action === 'retire_debt') {
    const noteId = asStr(args.noteId);
    if (!noteId) return errRes('GUARD_BLOCKED', 'retire_debt requires noteId');
    const note = store.listLedgerNotes(binding.workspaceRoot, 'debt').find((n) => n.noteId === noteId);
    if (!note) return errRes('GUARD_BLOCKED', `Debt note ${noteId} not found`);
    if (note.maxFileLoc != null) {
      const locCheck = inspectLocFile(binding.workspaceRoot, note.scopePath);
      if (!locCheck.ok) return errRes('GUARD_BLOCKED', `Debt ${noteId} invalid scopePath (${locCheck.reason}): ${note.scopePath}`);
      if (locCheck.loc > note.maxFileLoc) return errRes('GUARD_BLOCKED', `Debt ${noteId} still exceeds maxFileLoc (${locCheck.loc} > ${note.maxFileLoc}) at ${note.scopePath}`);
    }
    const needsHumanAuth = note.dueAt != null || note.noteId.startsWith('flake-') || (note.status === 'upgrade_due' && note.maxFileLoc == null);
    if (needsHumanAuth && !state.consumeHumanDebtRetireToken(run.runId, noteId)) return errRes('GUARD_BLOCKED', `Retiring debt ${noteId} requires human authorization via /berry retire-debt ${noteId}`);
    store.upsertLedgerNote(binding.workspaceRoot, { ...note, status: 'retired' });
    logEv(store, run.runId, 'checkpoint', { action, noteId: note.noteId, scopePath: note.scopePath, status: 'retired' });
    return okRes({ action, noteId: note.noteId, status: 'retired', scopePath: note.scopePath });
  }
  return errRes('GUARD_BLOCKED', `Unknown berry_recall action: ${action}`);
}
const STR = { type: 'string' } as const;
const NUM = { type: 'number' } as const;
const BOOL = { type: 'boolean' } as const;
const STR_ARR = { type: 'array', items: STR } as const;
const REQ_ARR = { type: 'array', items: { type: 'object', properties: { reqId: STR, kind: { type: 'string', enum: ['REQ', 'EDGE', 'NG', 'AMD', 'CLAR'] }, statement: STR, revisionIntroduced: NUM, forbiddenGlobs: STR_ARR }, required: ['reqId', 'statement'], additionalProperties: true } } as const;
const UNIT_ARR = { type: 'array', items: { type: 'object', properties: { unitId: STR, parentId: STR, kind: { type: 'string', enum: ['slice', 'task'] }, seq: NUM, wave: NUM, isSketch: BOOL, title: STR, scopeSummary: STR, reqIds: STR_ARR, dependsOn: STR_ARR, allowedWriteGlobs: STR_ARR }, required: ['unitId'], additionalProperties: true } } as const;
const ORACLE_ARR = { type: 'array', items: { type: 'object', properties: { oracleId: STR, reqIds: STR_ARR, kind: { type: 'string', enum: ['unit', 'integration', 'static', 'nongoal_guard', 'cross_exam'] }, argv: STR_ARR, cwd: STR, lockedTestPaths: STR_ARR, timeoutTier: { type: 'string', enum: ['fast_30s', 'integration_300s', 'heavy_600s'] } }, required: ['oracleId'], additionalProperties: true } } as const;
const BOOTSTRAP_ARG = { objective: STR, tier: NUM, budgetUsd: NUM, hours: NUM } as const;
const planParams = (withStart: boolean) => ({ type: 'object', required: ['action'], properties: { action: { type: 'string', enum: withStart ? ['start', 'preflight', 'record_clarification', 'lock_plan', 'refine_sketch', 'amend'] : ['preflight', 'record_clarification', 'lock_plan', 'refine_sketch', 'amend'] }, ...(withStart ? BOOTSTRAP_ARG : {}), sliceId: STR, reqs: REQ_ARR, units: UNIT_ARR, oracles: ORACLE_ARR, items: { type: 'array', items: { type: 'object', properties: { reqId: STR, statement: STR }, additionalProperties: true } }, tasks: UNIT_ARR, reqIds: STR_ARR, newObjective: STR, supersededReqIds: STR_ARR, addedReqs: REQ_ARR, impactedUnitIds: STR_ARR }, additionalProperties: true });
const STEP_PARAMS = { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['claim_unit', 'submit_unit', 'assess', 'record_ruling', 'close'] }, unitId: STR, summary: STR, checkpoint: STR, scopePath: STR, title: STR, finalSummary: STR, changedPaths: STR_ARR, commitSha: STR, hasDiff: BOOL, checkFlaky: BOOL, enableFlakyProbes: BOOL, diffText: STR, candidateTreeDigest: STR, minCoverage: NUM, enforceCoverage: BOOL }, additionalProperties: true };
const RECALL_PARAMS = { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['search', 'record_debt', 'retire_debt'] }, query: STR, scopePath: STR, maxBytes: NUM, noteId: STR, title: STR, summary: STR, ceiling: STR, dueAt: NUM, maxFileLoc: NUM, upgradePlan: STR }, additionalProperties: true };
const BERRY_TOOL_OUTPUT = {
  schema: { type: 'object', properties: { isError: { type: 'boolean' }, content: { type: 'string' } }, required: ['content'], additionalProperties: true },
  render: (_args: Record<string, unknown>, value: unknown) => [{ type: 'text' as const, text: value && typeof value === 'object' && typeof (value as { content?: unknown }).content === 'string' ? (value as { content: string }).content : JSON.stringify(value) }],
};
function buildBerryTools(service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, hooks?: ToolHostHooks): { readonly defs: readonly DshToolDefinition[]; readonly dispose: () => void } {
  const mem: HostMem = { oracleMeta: new Map(), sketchReqIds: new Map(), attestations: new Map(), ladder: new Map(), failSigs: new Map() };
  const offClear = state.onRunCleared((runId) => clearRunMem(mem, runId));
  const wrap = (fn: (a: Record<string, unknown>, e: DshToolExecution, rc: RunContext) => Promise<DshToolResult> | DshToolResult) =>
    async (args: Record<string, unknown>, exec: DshToolExecution): Promise<DshToolResult> => {
      try { const r = resolveRun(exec, state); return r.ok ? await fn(args, exec, r.rc) : r.res; }
      catch (err) { return err instanceof ControlPlaneTamperedError || (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED' ? errRes('CONTROL_PLANE_TAMPERED', err instanceof Error ? err.message : String(err)) : errRes('GUARD_BLOCKED', err instanceof Error ? err.message : String(err)); }
    };
  // W110：自举入口只在「宿主没有斜杠命令通道」时暴露（ACP/headless）。有 /berry 的宿主（web/desktop）
  // 保持 T0 零工具，避免模型在用户随口聊天时自作主张起 run。窗口期由注册时快照的布尔值决定，
  // 模板/宿主装配变化不会在会话中途翻转可见性。
  const bootstrapPlan = hooks?.bootstrapPlanTool?.() === true;
  const visibleFor = (toolName: string) => (raw?: unknown): boolean | Promise<boolean> => {
    const a = unwrapDshAgent(raw), sid = dshAgentSessionId(a) ?? a?.id ?? '';
    const check = (): boolean => { const b = state.sessionToRun.get(state.resolveRootSession(sid)); return !state.ablated && (state.getLatchedTools(sid).includes(toolName) || (bootstrapPlan && toolName === 'berry_plan' && sid !== '' && (b === undefined || b.tier < 2))); };
    const pending = sid ? hooks?.awaitPendingBoot?.(sid) : undefined;
    return pending ? pending.then(check, check) : check();
  };
  const planExecute = (a: Record<string, unknown>, e: DshToolExecution): Promise<DshToolResult> | DshToolResult => {
    if (asStr(a.action) !== 'start') return wrap((x, y, rc) => handlePlan(x, y, rc, state, mem, hooks))(a, e); // W101：start 走自举，其余保持原同步 wrap 路径
    if (!bootstrapPlan) return errRes('GUARD_BLOCKED', 'berry_plan(action=start) is only available in hosts without a slash-command channel; use /berry <objective> here');
    const obj = asStr(a.objective) ?? asStr(a.newObjective), raw = e.sessionId ?? dshAgentSessionId(e.agent) ?? e.agent?.id ?? '';
    const bad = !obj ? errRes('GUARD_BLOCKED', 'berry_plan(action=start) requires objective') : raw && state.sessionToRun.get(state.resolveRootSession(raw)) ? errRes('INVALID_TRANSITION', 'Session already bound to an active BerryCode run') : null; if (bad) return Promise.resolve(bad);
    const t3 = a.tier === 3 || a.tier === '3', f = [typeof a.budgetUsd === 'number' ? ` --budget ${a.budgetUsd}` : '', typeof a.hours === 'number' ? ` --hours ${a.hours}` : ''].join(''), ctx = { sessionId: raw || 'default', workspaceRoot: e.agent?.workspaceRoot ?? e.agent?.cwd ?? e.cwd ?? process.cwd(), ...(e.agent ? { agent: e.agent } : {}) };
    return executeBerryCommand(`${t3 ? '/ultracode' : '/berry'}${f} ${obj}`.trim(), ctx, { state, service, ...(hooks?.commandDeps ? hooks.commandDeps() : {}) }).then((r) => r.ok ? okRes({ action: 'start', runId: /run-[0-9a-f]{8}/.exec(r.text)?.[0] ?? null, message: r.text }) : errRes(r.code ?? 'GUARD_BLOCKED', r.text));
  };
  const defs: readonly DshToolDefinition[] = [
    { name: 'berry_plan', description: bootstrapPlan ? 'BerryCode planning tool. action="start" begins a run when none is active (T2; tier=3 UltraCode); else preflight, record_clarification, lock_plan, refine_sketch, amend. Create lockedTestPaths files before lock_plan; do not run git commit during an active run.' : 'BerryCode planning tool (preflight, record_clarification, lock_plan, refine_sketch, amend). Create lockedTestPaths files before lock_plan; do not run git commit during an active run.', parameters: planParams(bootstrapPlan), output: BERRY_TOOL_OUTPUT, when: visibleFor('berry_plan'), execute: planExecute },
    { name: 'berry_step', description: 'BerryCode execution & verification tool (claim_unit, submit_unit, assess, record_ruling, close). Claim one unit, edit allowedWriteGlobs, verify via submit_unit, then finish via close.', parameters: STEP_PARAMS, output: BERRY_TOOL_OUTPUT, when: visibleFor('berry_step'), execute: wrap((a, e, rc) => handleStep(a, e, rc, service, state, mem, hooks)) },
    { name: 'berry_recall', description: 'BerryCode T3 ledger recall & debt tool (search, record_debt, retire_debt).', parameters: RECALL_PARAMS, output: BERRY_TOOL_OUTPUT, when: visibleFor('berry_recall'), execute: wrap((a, _e, rc) => handleRecall(a, rc, state)) },
  ];
  return { defs, dispose: () => { offClear(); for (const m of [mem.oracleMeta, mem.sketchReqIds, mem.attestations, mem.ladder, mem.failSigs]) m.clear(); } };
}
export function createBerryToolDefinitions(service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, hooks?: ToolHostHooks): readonly DshToolDefinition[] { return buildBerryTools(service, state, hooks).defs; }
export function registerBerryTools(ctx: DshContext, service: BerrycodeServiceImpl, state: BerrycodeRuntimeState, hooks?: ToolHostHooks): () => void {
  const toolsSvc = ctx.tools ?? ctx.get?.('tools'), built = buildBerryTools(service, state, hooks), disposers: (() => void)[] = [built.dispose];
  if (toolsSvc?.register) for (const def of built.defs) { const off = toolsSvc.register(def, def.when ? { when: def.when } : undefined); if (typeof off === 'function') disposers.push(off); }
  let disposed = false;
  return () => { if (disposed) return; disposed = true; while (disposers.length > 0) disposers.pop()?.(); };
}
