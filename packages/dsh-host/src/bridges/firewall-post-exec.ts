/**
 * 写前 R1–R4 / PTY / RCE MCP 守卫、无条件 tools/execute O(dirty) 对账与子代理守卫继承（Layer 2）。
 * 契约依据：.agents/plans/dsh-host/design.md §4 与 docs/ARCHITECTURE.md §4.2 / §6.1。
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import {
  evaluateShell, evaluateWrite, normalizePosixPath, type BerryErrorCode, type FirewallDecision, type FirewallViolationCode,
  type PauseReason, type PostDispatchReconcileResult, type PreDispatchSnapshot, type WorkspaceGitPort, type WriteIntent,
} from '@berrycode/core';
import { ControlPlaneTamperedError, resolveSafePath, type SqliteStateStore } from '@berrycode/engines';
import { isWeakSandbox } from '../capabilities.js';
import { dshAgentParentId, dshAgentSessionId, unwrapDshAgent, type DshAgent, type DshContext, type DshDisposable, type DshPreExecuteDecision, type DshToolExecution, type DshToolGuardDecision, type DshToolResult } from '../dsh-types.js';
import { pauseRunInStore, type BerrycodeRuntimeState, type BerrycodeServiceImpl, type SessionRunBinding } from '../service.js';
export const READ_ONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  'read', 'read_image', 'glob', 'grep', 'list_agents', 'get_goal', 'job_list', 'job_output',
  'structured_output', 'web_search', 'web_fetch', 'ask_user_question',
]);
export const PERSISTENT_PTY_TOOLS: readonly RegExp[] = [/(?:^|[^a-z0-9])(?:(?:pty|terminal|tty)(?:[^a-z0-9]|$)|bash[_-]persistent(?:[^a-z0-9]|$))/i];
export const HIGH_RISK_RCE_MCP_TOOLS: readonly RegExp[] = [/(?:^|[^a-z0-9])(?:js|eval|exec(?:ute)?|run_?code|repl|shell|bash|python|node|script)(?:[^a-z0-9]|$)/i];
const isPersistentPtyTool = (n: string): boolean => PERSISTENT_PTY_TOOLS.some((re) => re.test(n));
const isHighRiskRceMcpTool = (n: string): boolean => /^mcp__/i.test(n) && HIGH_RISK_RCE_MCP_TOOLS.some((re) => re.test(n));
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = /^(?:(?:ba|z|k|c|da|fi|a)?sh|pwsh|powershell|shell|cmd|command)$/i;
const R1_CRED_GLOBS = ['**/.ssh', '**/.ssh/**', '**/.aws', '**/.aws/**', '**/.oppo-agent', '**/.oppo-agent/**', '**/.env*', '**/USER-TOKEN.txt'];
const R1_CP_GLOBS = ['**/.dsh/berrycode', '**/.dsh/berrycode/**', '**/berrycode/repos', '**/berrycode/repos/**'];
const globToRe = (g: string): RegExp => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*')}$`);
const R1_CRED_RES = R1_CRED_GLOBS.map(globToRe), R1_CP_RES = R1_CP_GLOBS.map(globToRe);
const HOST_INTERNAL_TOOLS = new Set(['berry_plan', 'berry_step']);
const R1_CODES: ReadonlySet<FirewallViolationCode> = new Set(['R1_CONTROL_PLANE', 'R1_CREDENTIAL']);
const DRIFT_CODES: ReadonlySet<FirewallViolationCode> = new Set(['R2_OUT_OF_LEASE', 'R2_NON_GOAL']);
const scopeGuidance = (policy: ActiveRunPolicy | null, includeForbidden = true): string => {
  const p = [...(policy?.allowedWriteGlobs.length ? [`allowedWriteGlobs=[${policy.allowedWriteGlobs.join(', ')}]`] : []), ...(includeForbidden && policy?.forbiddenGlobs.length ? [`forbiddenGlobs=[${policy.forbiddenGlobs.join(', ')}]`] : [])];
  return p.length > 0 ? ` (Stay within active scope: ${p.join('; ')})` : '';
};
const ROOT_REALPATH_CACHE = new Map<string, string>(), BASE_TREE_CACHE = new Map<string, ReadonlySet<string> | null>(), HEX_40_RE = /^[0-9a-f]{40}$/i;
export const MAX_CONSECUTIVE_FIREWALL_BLOCKS = 6;
export function toCanonicalBaseRelPath(repoRoot: string, rawPath: string): string | null {
  try {
    const realRoot = realpathSync.native(repoRoot), realTarget = realpathSync.native(path.resolve(realRoot, rawPath));
    if (!lstatSync(realTarget).isFile()) return null;
    const rel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
    return rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel) ? normalizePosixPath(rel) : null;
  } catch { return null; }
}
export function listBaseCommitFiles(repoRoot: string, baseCommitSha: string | null | undefined): ReadonlySet<string> | null {
  if (!baseCommitSha || !HEX_40_RE.test(baseCommitSha)) return null;
  const key = `${resolveRootRealpath(repoRoot)}\0${baseCommitSha}`;
  if (BASE_TREE_CACHE.has(key)) return BASE_TREE_CACHE.get(key) ?? null;
  let files: ReadonlySet<string> | null = null;
  try {
    // --no-replace-objects 与 execHardenedGit 的对象视图对齐：refs/replace 嫁接不得改变基线树；对象不可变 ⇒ (root,sha) 缓存恒为原始视图。
    const out = execFileSync('git', ['--no-replace-objects', '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', baseCommitSha], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
    files = new Set(out.split(/\r?\n/).map((l) => normalizePosixPath(l.trim())).filter(Boolean));
  } catch { files = null; }
  if (BASE_TREE_CACHE.size >= 64) BASE_TREE_CACHE.delete(BASE_TREE_CACHE.keys().next().value!);
  BASE_TREE_CACHE.set(key, files);
  return files;
}
function resolveRootRealpath(raw: string): string {
  const abs = path.resolve(raw), cached = ROOT_REALPATH_CACHE.get(abs);
  if (cached !== undefined) return cached;
  let resolved: string;
  try { resolved = normalizePosixPath(realpathSync(abs).replace(/\\/g, '/')); } catch { resolved = resolveSafePath(abs, '.').resolvedPath; }
  if (ROOT_REALPATH_CACHE.size >= 64) ROOT_REALPATH_CACHE.delete(ROOT_REALPATH_CACHE.keys().next().value!);
  return ROOT_REALPATH_CACHE.set(abs, resolved), resolved;
}
export interface LockedPathsOverride { readonly lockedTestPaths?: readonly string[]; readonly lockedClosurePaths?: readonly string[]; }
export interface FirewallReconcileNotice {
  readonly runId: string; readonly tool: string; readonly token: string;
  readonly result: PostDispatchReconcileResult; readonly invalidatedOracles: readonly string[]; readonly controlPlaneTampered: boolean;
}
export interface FirewallBridgeDeps {
  readonly state: BerrycodeRuntimeState; readonly service?: BerrycodeServiceImpl; readonly gitEngine: WorkspaceGitPort; readonly ctx?: DshContext;
  readonly dshHome?: string; readonly homeDir?: string; readonly allowPersistentPtyAsWriter?: boolean;
  readonly listPersistentPtyIds?: () => readonly string[]; readonly ptyScanned?: Set<string>;
  readonly dispatchedSnapshots?: Map<string | symbol, PreDispatchSnapshot>; readonly consecutiveBlocks?: Map<string, number>;
  readonly getLockedPaths?: (runId: string) => LockedPathsOverride;
  readonly onReconciled?: (notice: FirewallReconcileNotice) => void;
}
export interface FirewallPostExecHandle { readonly dispatchedSnapshots: Map<string | symbol, PreDispatchSnapshot>; readonly dispose: () => void; }
interface ActiveRunPolicy {
  readonly runId: string; readonly workspaceRoot: string; readonly store: SqliteStateStore | undefined;
  readonly forbiddenGlobs: readonly string[]; readonly allowedWriteGlobs: readonly string[];
  readonly lockedTestPaths: readonly string[]; readonly lockedClosurePaths: readonly string[]; readonly tampered?: string; readonly noLease?: boolean;
}
const isThenable = (v: unknown): v is PromiseLike<unknown> => (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
const isRealDshExec = (exec: DshToolExecution): boolean => typeof exec.token === 'symbol' || Boolean(exec.agent?.session);
const block = (reason: string, code: BerryErrorCode, extra?: Record<string, unknown>, strict = false): NonNullable<DshToolGuardDecision> => {
  const info: Record<string, unknown> = { name: 'BerrycodeFirewallError', code, ...(reason ? { reason } : {}) };
  if (!strict && extra) Object.assign(info, extra);
  return { reason, info };
};
const makeToolFailure = (text: string, code: BerryErrorCode, strict = false): DshToolResult => ({
  isError: true,
  content: strict ? [{ type: 'text' as const, text }] : text,
  error: { message: text, info: { name: 'BerrycodeFirewallError', code } },
});
const extractResultText = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b): b is { type?: unknown; text?: unknown } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string').map((b) => b.text as string).join('\n') : '';
const execIdStr = (exec: DshToolExecution): string => nonEmpty(exec.callId) ?? (typeof exec.token === 'string' ? exec.token : 'exec');
const joinRaw = (base: string, rel: string): string => !base ? rel : !rel ? base : `${base.replace(path.sep === '\\' ? /[\\/]+$/ : /\/+$/, '')}/${rel.replace(path.sep === '\\' ? /^[\\/]+/ : /^\/+/, '')}`;
const expandEnvPath = (raw: string, homeDir: string, dshHome: string): string => {
  const s = raw.replace(/\$\{DSH_HOME\}|\$DSH_HOME\b/g, dshHome).replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  return s === '~' ? homeDir : s.startsWith('~/') ? joinRaw(homeDir, s.slice(2)) : s;
};
const decisionFromExt = (extId: string, tool: string, res: FirewallDecision, strict = false): DshToolGuardDecision =>
  res.ok ? undefined : block(res.violations.map((v) => `${v.code}(${v.path}): ${v.detail}`).join('; ') || `Blocked by guard "${extId}"`, 'FIREWALL_BLOCKED', { tool, guardId: extId, violations: res.violations }, strict);
export function extractTargetPaths(exec: DshToolExecution): readonly string[] {
  const args = exec.arguments ?? {}, found = new Set<string>();
  const add = (v: unknown) => { const s = nonEmpty(v); if (s) found.add(s); };
  for (const k of ['file_path', 'path', 'target'] as const) add(args[k]);
  if (Array.isArray(args.paths)) args.paths.forEach(add);
  const patchText = nonEmpty(args.patch) ?? (exec.name === 'apply_patch' ? nonEmpty(args.input) : null);
  if (patchText) {
    for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm)) add(m[1]?.trim().replace(/^["']|["']$/g, ''));
    for (const m of patchText.matchAll(/^(?:\+\+\+|---)\s+([^\t\r\n]+)/gm)) { const p = nonEmpty(m[1]?.trim().replace(/^["']|["']$/g, '').replace(/^[ab]\//, '')); if (p && p !== '/dev/null') found.add(p); }
  }
  return [...found];
}
const trackBgWriter = (state: BerrycodeRuntimeState, runId: string, id: string): void => { const s = state.activeBackgroundWriters.get(runId) ?? new Set<string>(); s.add(id); state.activeBackgroundWriters.set(runId, s); };
const ptyWriterKey = (exec: DshToolExecution): string => {
  const args = exec.arguments ?? {};
  return nonEmpty(args.terminal_id) ?? nonEmpty(args.sessionId) ?? nonEmpty(args.session_id) ?? nonEmpty(args.pty_id) ?? nonEmpty(args.id) ?? execIdStr(exec);
};
/** Run 启动前也要登记写者：工作区键取自已绑定 Run 或 agent 根目录，未知则 ''（fail-closed 播入所有 Run）。 */
const noteLiveWriter = (state: BerrycodeRuntimeState, exec: DshToolExecution): void => {
  const id = isPersistentPtyTool(exec.name) ? `pty:${ptyWriterKey(exec)}` : exec.arguments?.run_in_background === true ? `bg:${execIdStr(exec)}` : null;
  if (!id) return;
  for (const sid of [exec.sessionId, dshAgentSessionId(exec.agent)]) if (sid) { const b = state.sessionToRun.get(state.resolveRootSession(sid)); if (b) { state.noteWorkspaceWriter(b.workspaceRoot, id); return; } }
  state.noteWorkspaceWriter(exec.agent?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? exec.agent?.cwd ?? exec.cwd, id);
};
const normShell = (s: string): string => s.replace(/\\+/g, '/').replace(/\/{2,}/g, '/').replace(/\/(?:\.\/)+/g, '/');
function shellWords(script: string): string[] {
  const words: string[] = []; let cur = '', quote = '';
  for (let i = 0; i < script.length; i += 1) {
    const c = script[i]!;
    if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"') { i += 1; cur += script[i] ?? ''; } else cur += c; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\') { i += 1; cur += script[i] ?? ''; continue; }
    if (/\s/.test(c) || ';|&<>()'.includes(c)) { if (cur) { words.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) words.push(cur);
  return words;
}
/** F1/F2：先按 shell 词法展开（去引号、变量、~、cd/pushd 有效 cwd、通配符），再按路径判定 R1。 */
function detectShellR1(argv: readonly string[], dshHome: string, homeDir: string, baseCwd: string): FirewallViolationCode | null {
  const env = new Map<string, string>([['HOME', homeDir], ['DSH_HOME', dshHome]]);
  const expand = (w: string): string => w.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a: string, b: string) => env.get(a ?? b) ?? `$${a ?? b}`).replace(/^~(?=\/|$)/, homeDir);
  const roots = [normalizePosixPath(dshHome.replace(/\\/g, '/')), resolveRootRealpath(dshHome), normalizePosixPath(path.resolve(homeDir, '.dsh'))], words = shellWords(argv.join(' ').replace(/\\/g, '/'));
  let cwd = baseCwd, cdNext = false;
  for (const raw of words) {
    const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
    if (assigned) { env.set(assigned[1]!, expand(assigned[2]!)); continue; }
    const word = expand(raw), isPathLike = word.startsWith('/') || word.includes('/') || word.includes('.') || cdNext;
    const candidate = isPathLike && word !== '' ? normalizePosixPath((word.startsWith('/') ? path.resolve(word) : path.resolve(cwd, word)).replace(/\\/g, '/')) : '';
    if (candidate) {
      const cpPaths = [`${dshHome}/berrycode/repos/x/state.db`, `${homeDir}/.dsh/berrycode/repos/x/state.db`];
      const credPaths = [`${homeDir}/.ssh/id_rsa`, `${homeDir}/.aws/credentials`, `${homeDir}/.oppo-agent/token`, `${homeDir}/.env`, `${homeDir}/USER-TOKEN.txt`];
      const wild = /[*?]/.test(candidate) ? new RegExp(`^${candidate.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`) : null;
      if (R1_CP_RES.some((re) => re.test(candidate)) || roots.some((r) => candidate === r || candidate.startsWith(`${r}/`) || r.startsWith(`${candidate}/`)) || Boolean(wild && cpPaths.some((p) => wild.test(p)))) return 'R1_CONTROL_PLANE';
      if (R1_CRED_RES.some((re) => re.test(candidate)) || Boolean(wild && credPaths.some((p) => wild.test(p)))) return 'R1_CREDENTIAL';
    }
    if (cdNext) { cwd = candidate || cwd; cdNext = false; } else if (word === 'cd' || word === 'pushd') cdNext = true;
  }
  return null;
}
function extractShellArgv(exec: DshToolExecution): readonly string[] {
  const args = exec.arguments ?? {};
  if (Array.isArray(args.argv)) return args.argv.map(String).filter(Boolean);
  const cmd = nonEmpty(args.command) ?? nonEmpty(args.cmd) ?? nonEmpty(args.script);
  return cmd ? [exec.name === 'pwsh' ? 'pwsh' : 'bash', '-c', cmd] : [];
}
function resolveBinding(state: BerrycodeRuntimeState, exec: DshToolExecution): SessionRunBinding | undefined {
  for (const id of [exec.sessionId, dshAgentSessionId(exec.agent), exec.agent?.id, dshAgentParentId(exec.agent)]) {
    if (id) { const b = state.sessionToRun.get(state.resolveRootSession(id)); if (b) return b; }
  }
  return undefined;
}
function readOracleLocks(store: SqliteStateStore | undefined, runId: string, deps: FirewallBridgeDeps, repoRoot?: string, baseCommitSha?: string | null, activeReqIds?: readonly string[]) {
  const ov = deps.getLockedPaths?.(runId);
  const tests = new Set<string>(ov?.lockedTestPaths ?? []);
  const closure = new Set<string>(ov?.lockedClosurePaths ?? []);
  const draftTestPaths = new Set<string>();
  const baseFiles = repoRoot ? listBaseCommitFiles(repoRoot, baseCommitSha) : null;
  if (store?.dbPath && store.dbPath !== ':memory:') {
    let roDb: DatabaseSync | undefined;
    try {
      roDb = new DatabaseSync(store.dbPath, { readOnly: true });
      for (const row of roDb.prepare("SELECT proven_epoch, req_ids_json, locked_test_paths_json, locked_closure_hashes_json FROM oracles WHERE run_id=? AND proof_status!='retired'").all(runId) as Array<Record<string, unknown>>) {
        const tp: unknown = JSON.parse(String(row.locked_test_paths_json ?? '[]')), ch: unknown = JSON.parse(String(row.locked_closure_hashes_json ?? '{}')), rids: unknown = JSON.parse(String(row.req_ids_json ?? '[]'));
        const paths = Array.isArray(tp) ? tp.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
        const canon = repoRoot ? paths.map((p) => toCanonicalBaseRelPath(repoRoot, p)) : [];
        const allNewDraft = Boolean((row.proven_epoch === null || row.proven_epoch === undefined) && baseFiles && paths.length > 0 && canon.every((c): c is string => c !== null && !/[*?]/.test(c) && !baseFiles.has(c)));
        const draftSet = allNewDraft && activeReqIds && Array.isArray(rids) && rids.some((id) => typeof id === 'string' && activeReqIds.includes(id)) ? new Set(canon as string[]) : null;
        if (draftSet) { for (const c of draftSet) draftTestPaths.add(c); } else { for (const p of paths) tests.add(p); for (const c of canon) if (c) tests.add(c); }
        if (ch && typeof ch === 'object') for (const k of Object.keys(ch as Record<string, unknown>)) if (k && !draftSet?.has(normalizePosixPath(k))) closure.add(k);
      }
    } catch (err) { throw new ControlPlaneTamperedError(`Oracle lock DB unreadable (fail-closed): ${err instanceof Error ? err.message : String(err)}`); } finally { roDb?.close(); }
  }
  return { lockedTestPaths: [...tests], lockedClosurePaths: [...closure], draftTestPaths: [...draftTestPaths] };
}
// berry-allow: SECURITY_GUARD_REGRESSION moved to service.pauseRunInStore (shared by stop-gate) — same guards, one home.
const pauseRunWithReason = (state: BerrycodeRuntimeState, store: SqliteStateStore | undefined, runId: string, reason: PauseReason, detail: string): boolean => pauseRunInStore(state, store, runId, reason, { detail });
function recordFirewallBlock(blocks: Map<string, number> | undefined, state: BerrycodeRuntimeState, store: SqliteStateStore | undefined, runId: string, detail: string): string | null {
  if (!blocks) return null;
  const n = (blocks.get(runId) ?? 0) + 1; blocks.set(runId, n);
  if (n < MAX_CONSECUTIVE_FIREWALL_BLOCKS) return null;
  blocks.delete(runId);
  return pauseRunWithReason(state, store, runId, 'C5_DEADLOCK', `Paused after ${n} consecutive firewall blocks (last: ${detail})`) ? `[C5_DEADLOCK] Run ${runId} paused after ${n} consecutive firewall blocks. Stop retrying blocked actions and wait for human /berry status, /berry amend, or /berry resume.` : null;
}
const pauseRunTampered = (state: BerrycodeRuntimeState, store: SqliteStateStore | undefined, runId: string, detail: string): void => { pauseRunWithReason(state, store, runId, 'CONTROL_PLANE_TAMPERED', detail); };
function loadActiveRunPolicy(deps: FirewallBridgeDeps, exec: DshToolExecution): ActiveRunPolicy | null {
  const binding = resolveBinding(deps.state, exec);
  if (!binding || binding.tier < 2) return null;
  const store = deps.state.stores.get(binding.workspaceRoot);
  if (!store) return { runId: binding.runId, workspaceRoot: binding.workspaceRoot, store: undefined, forbiddenGlobs: [], allowedWriteGlobs: [], ...readOracleLocks(undefined, binding.runId, deps) };
  try {
    const snap = store.runInShortTx((tx) => ({ run: tx.getRun(binding.runId), requirements: tx.listRequirements(binding.runId), units: tx.listUnits(binding.runId) }));
    if (!snap.run || snap.run.state === 'IDLE') return null;
    const forbiddenGlobs = snap.requirements.filter((r) => r.status === 'active').flatMap((r) => r.forbiddenGlobs ?? []);
    const liveUnits = snap.units.filter((u) => u.status !== 'retired'), activeUnit = snap.run.activeUnitId ? liveUnits.find((u) => u.unitId === snap.run?.activeUnitId) : undefined, locks = readOracleLocks(store, binding.runId, deps, binding.workspaceRoot, snap.run.baseCommitSha, activeUnit?.reqIds);
    // W103：修订清空 active_unit_id 后若已无任何在册单元可提供写域租约，则写操作失败关闭（不得退回「无租约=不限」）。
    const liveGlobs = liveUnits.flatMap((u) => u.allowedWriteGlobs), baseAllowed = activeUnit?.allowedWriteGlobs ?? (snap.run.objectiveRevision > 1 ? liveGlobs : []), noLease = !activeUnit && liveGlobs.length === 0 && snap.run.objectiveRevision > 1;
    const allowedWriteGlobs = baseAllowed.length > 0 && locks.draftTestPaths.length > 0 ? [...new Set([...baseAllowed, ...locks.draftTestPaths.filter((p) => !/[*?]/.test(p))])] : baseAllowed;
    return { runId: binding.runId, workspaceRoot: binding.workspaceRoot, store, forbiddenGlobs, allowedWriteGlobs, lockedTestPaths: locks.lockedTestPaths, lockedClosurePaths: locks.lockedClosurePaths, ...(noLease ? { noLease: true } : {}) };
  } catch (err) {
    if (err instanceof ControlPlaneTamperedError || (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED') {
      const msg = err instanceof Error ? err.message : String(err); pauseRunTampered(deps.state, store, binding.runId, msg);
      return { runId: binding.runId, workspaceRoot: binding.workspaceRoot, store, forbiddenGlobs: [], allowedWriteGlobs: [], lockedTestPaths: [], lockedClosurePaths: [], tampered: msg };
    }
    throw err;
  }
}
function evaluateCoreSync(exec: DshToolExecution, deps: FirewallBridgeDeps) {
  const strict = isRealDshExec(exec), mkBlock = (r: string, c: BerryErrorCode, e?: Record<string, unknown>) => block(r, c, e, strict);
  const out = (decision: DshToolGuardDecision, activePolicy: ActiveRunPolicy | null = null, resolvedPaths: readonly string[] = []) => ({ decision, activePolicy, resolvedPaths });
  if (deps.state.ablated) return out(undefined);
  const execSid = exec.sessionId ?? dshAgentSessionId(exec.agent), childPolicy = (exec.agent?.id ? deps.state.childPolicies.get(exec.agent.id) : undefined) ?? (execSid ? deps.state.childPolicies.get(execSid) : undefined);
  if (childPolicy === 'readonly' && !READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return out(mkBlock(`Read-only subagent cannot invoke tool "${exec.name}"`, 'FIREWALL_BLOCKED', { tool: exec.name, policy: 'readonly' }));
  const activePolicy = loadActiveRunPolicy(deps, exec);
  if (activePolicy?.tampered && !READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return out(mkBlock(activePolicy.tampered, 'CONTROL_PLANE_TAMPERED', { tool: exec.name }), activePolicy);
  if (activePolicy) {
    if (isHighRiskRceMcpTool(exec.name)) return out(mkBlock(`High-risk RCE MCP tool "${exec.name}" is blocked during an active Run`, 'FIREWALL_BLOCKED', { tool: exec.name }), activePolicy);
    if (deps.listPersistentPtyIds && deps.ptyScanned && !deps.ptyScanned.has(activePolicy.runId)) { deps.ptyScanned.add(activePolicy.runId); for (const id of deps.listPersistentPtyIds()) trackBgWriter(deps.state, activePolicy.runId, `pty:${id}`); }
    if (isPersistentPtyTool(exec.name)) {
      if (!deps.allowPersistentPtyAsWriter) return out(mkBlock(`Persistent PTY tool "${exec.name}" is blocked during an active Run`, 'FIREWALL_BLOCKED', { tool: exec.name }), activePolicy);
      trackBgWriter(deps.state, activePolicy.runId, `pty:${ptyWriterKey(exec)}`);
    }
    if (/(?:^|__)update_goal$/.test(exec.name) && exec.arguments?.action === 'complete') return out(mkBlock('Cannot mark goal complete while a Berrycode Run is active; use berry_step(close)', 'GUARD_BLOCKED', { tool: exec.name }), activePolicy);
  }
  const homeDir = deps.homeDir ?? process.env.HOME ?? homedir();
  const dshHome = deps.dshHome ?? process.env.DSH_HOME ?? path.join(homeDir, '.dsh');
  const wdCwd = exec.agent?.session ? (deps.ctx ?? exec.agent.ctx)?.get?.('workingDirectory')?.get?.(exec.agent.session) : undefined;
  const rawRepoRoot = activePolicy?.workspaceRoot ?? exec.agent?.session?.header?.cwd ?? exec.agent?.workspaceRoot ?? exec.cwd ?? exec.agent?.cwd ?? process.cwd();
  const realRepoRoot = resolveRootRealpath(rawRepoRoot);
  const shellCwd = path.isAbsolute(wdCwd ?? exec.cwd ?? '') ? (wdCwd ?? exec.cwd)! : exec.agent?.session?.header?.cwd ?? realRepoRoot;
  if (SHELL_TOOLS.test(exec.name)) {
    const argv = extractShellArgv(exec);
    if (argv.length === 0) return out(mkBlock('R1_CONTROL_PLANE: shell argv cannot be extracted', 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: 'R1_CONTROL_PLANE' }), activePolicy);
    const r1 = detectShellR1(argv, dshHome, homeDir, shellCwd);
    if (r1) return out(mkBlock(`${r1}: Shell command references restricted R1 path`, 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: r1 }), activePolicy);
    const sh = evaluateShell({ argv, weakSandbox: isWeakSandbox(exec.agent, deps.ctx), ...(exec.arguments?.createsLocalScript === true ? { createsLocalScript: true } : {}) }, { repoRoot: realRepoRoot });
    if (!sh.ok) return out(mkBlock(`${sh.code}: ${sh.detail}`, 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: sh.code, requiresConfirmation: sh.requiresConfirmation }), activePolicy);
  }
  const rawPaths = extractTargetPaths(exec), isReadOnly = READ_ONLY_TOOL_ALLOWLIST.has(exec.name), resolvedPaths: string[] = [];
  if (rawPaths.length > 0 && (WRITE_TOOLS.has(exec.name) || activePolicy !== null || isReadOnly)) {
    const realHomeDir = resolveRootRealpath(homeDir), realDshHome = resolveRootRealpath(dshHome);
    const baseDir = wdCwd ?? exec.cwd ?? exec.agent?.session?.header?.cwd ?? exec.agent?.cwd ?? realRepoRoot;
    const rawBase = path.isAbsolute(baseDir) ? baseDir : joinRaw(realRepoRoot, baseDir);
    const needsBoundaryCheck = Boolean(activePolicy && !isReadOnly);
    for (const raw of rawPaths) {
      const expanded = expandEnvPath(raw, homeDir, dshHome), absTarget = path.isAbsolute(expanded) ? expanded : joinRaw(rawBase, expanded);
      const safe = needsBoundaryCheck ? resolveSafePath(realRepoRoot, absTarget) : null;
      let resolvedTarget = safe?.resolvedPath ?? '';
      if (!safe) { try { resolvedTarget = normalizePosixPath(realpathSync(absTarget).replace(/\\/g, '/')); } catch { resolvedTarget = resolveSafePath(realRepoRoot, absTarget).resolvedPath; } }
      resolvedPaths.push(resolvedTarget);
      if (isReadOnly || activePolicy === null) {
        const r1Roots = [`${realDshHome}/berrycode`, `${realHomeDir}/.ssh`, `${realHomeDir}/.aws`, `${realHomeDir}/.oppo-agent`, realHomeDir];
        if (r1Roots.some((p) => p === resolvedTarget || p.startsWith(resolvedTarget === '/' ? '/' : `${resolvedTarget}/`))) return out(mkBlock(`R1_RESTRICTED_PARENT(${raw} -> ${resolvedTarget}): directory contains an R1-protected root`, 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: 'R1_CONTROL_PLANE' }), activePolicy, resolvedPaths);
      }
      const fw = evaluateWrite({ paths: [resolvedTarget], tool: exec.name }, {
        repoRoot: realRepoRoot, dshHome: realDshHome, homeDir: realHomeDir,
        lockedTestPaths: activePolicy?.lockedTestPaths ?? [], lockedClosurePaths: activePolicy?.lockedClosurePaths ?? [],
        forbiddenGlobs: activePolicy?.forbiddenGlobs ?? [], ...(activePolicy && activePolicy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: activePolicy.allowedWriteGlobs } : {}),
      });
      const relevant = !needsBoundaryCheck ? fw.violations.filter((v) => R1_CODES.has(v.code)) : fw.violations;
      if (relevant.length > 0) return out(mkBlock(`${relevant.map((v) => `${v.code}(${v.path}): ${v.detail}`).join('; ')}${relevant.some((v) => DRIFT_CODES.has(v.code)) ? scopeGuidance(activePolicy) : ''}`, 'FIREWALL_BLOCKED', { tool: exec.name, violations: relevant }), activePolicy, resolvedPaths);
      if (activePolicy?.noLease && !isReadOnly) return out(mkBlock('R2_OUT_OF_LEASE: no active unit lease after amendment; call berry_plan(lock_plan) before writing', 'FIREWALL_BLOCKED', { tool: exec.name, policy: 'R2_OUT_OF_LEASE' }), activePolicy, resolvedPaths);
      if (safe && (!safe.insideRepo || safe.nestedSubmodule)) return out(mkBlock(safe.nestedSubmodule ? `R2_ESCAPE(${raw}): nested git submodule boundary` : `R2_ESCAPE(${raw} -> ${resolvedTarget})`, 'FIREWALL_BLOCKED', { tool: exec.name, violationCode: 'R2_ESCAPE' }), activePolicy, resolvedPaths);
    }
  }
  return out(undefined, activePolicy, resolvedPaths);
}
const GUARD_EVAL_CACHE = new Map<string | symbol, { readonly runId: string; readonly tool: string; readonly pathsKey: string; readonly args: unknown; readonly argsSnap: string; readonly results: Map<object, FirewallDecision | Promise<FirewallDecision>> }>();
const isCacheToken = (t: unknown): t is string | symbol => typeof t === 'symbol' || (typeof t === 'string' && t.length > 0);
const isPlainJson = (v: unknown, seen: Set<object>): boolean => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'object' || types.isProxy(v) || seen.has(v)) return false;
  const arr = Array.isArray(v), proto = Object.getPrototypeOf(v);
  if ((arr ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) || 'toJSON' in v || Object.getOwnPropertySymbols(v).length > 0) return false;
  const names = Object.getOwnPropertyNames(v); if (arr && names.length !== v.length + 1) return false;
  seen.add(v);
  for (const k of names) { if (arr && k === 'length') continue; const d = Object.getOwnPropertyDescriptor(v, k); if (!d || !d.enumerable || d.get || d.set || (arr && (!/^(?:0|[1-9]\d*)$/.test(k) || Number(k) >= v.length)) || !isPlainJson(d.value, seen)) { seen.delete(v); return false; } }
  seen.delete(v); return true;
};
const snapArgs = (a: unknown): string | null => { try { if (a === undefined) return ''; if (!isPlainJson(a, new Set())) return null; const s = JSON.stringify(a); return typeof s === 'string' ? s : null; } catch { return null; } };
const buildWriteIntent = (exec: DshToolExecution, paths: readonly string[]): WriteIntent => {
  const args = exec.arguments, content = args ? (['content', 'new_string', 'new_str', 'file_text', 'patch', 'input'] as const).map((k) => args[k]).find((v): v is string => typeof v === 'string') : undefined;
  return { paths, tool: exec.name, ...(content !== undefined ? { content } : {}), ...(args ? { arguments: args } : {}) };
};
export function evaluateToolGuard(exec: DshToolExecution, deps: FirewallBridgeDeps): DshToolGuardDecision {
  const tok = isCacheToken(exec.token) ? exec.token : null;
  if (tok !== null) GUARD_EVAL_CACHE.delete(tok);
  const { decision, activePolicy, resolvedPaths } = evaluateCoreSync(exec, deps);
  if (decision || !activePolicy || READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return decision;
  const guards = deps.service?.getGuards() ?? [], argsSnap = tok !== null && guards.length > 0 ? snapArgs(exec.arguments) : null;
  const strict = isRealDshExec(exec), intent = buildWriteIntent(exec, resolvedPaths), results = new Map<object, FirewallDecision | Promise<FirewallDecision>>();
  for (const guard of guards) {
    const res = guard.evaluate(intent);
    results.set(guard, res);
    if (isThenable(res)) { Promise.resolve(res).then(undefined, () => undefined); continue; }
    const ext = decisionFromExt(guard.id, exec.name, res, strict);
    if (ext) return ext;
  }
  if (tok !== null && argsSnap !== null) { if (GUARD_EVAL_CACHE.size >= 64) GUARD_EVAL_CACHE.delete(GUARD_EVAL_CACHE.keys().next().value!); GUARD_EVAL_CACHE.set(tok, { runId: activePolicy.runId, tool: exec.name, pathsKey: resolvedPaths.join('\0'), args: exec.arguments, argsSnap, results }); }
  return undefined;
}
export async function evaluateToolPreExecute(exec: DshToolExecution, deps: FirewallBridgeDeps): Promise<DshPreExecuteDecision> {
  const tok = isCacheToken(exec.token) ? exec.token : null, cached = tok !== null ? GUARD_EVAL_CACHE.get(tok) : undefined; if (cached && tok !== null) GUARD_EVAL_CACHE.delete(tok);
  const { decision, activePolicy, resolvedPaths } = evaluateCoreSync(exec, deps);
  if (decision) return { kind: 'deny', ...decision };
  if (!activePolicy || READ_ONLY_TOOL_ALLOWLIST.has(exec.name)) return undefined;
  const strict = isRealDshExec(exec), intent = buildWriteIntent(exec, resolvedPaths), argsSnap = cached ? snapArgs(exec.arguments) : null;
  const prior = cached && argsSnap !== null && cached.runId === activePolicy.runId && cached.tool === exec.name && cached.pathsKey === resolvedPaths.join('\0') && cached.args === exec.arguments && cached.argsSnap === argsSnap ? cached.results : undefined;
  for (const guard of deps.service?.getGuards() ?? []) {
    const ext = decisionFromExt(guard.id, exec.name, await (prior?.has(guard) ? prior.get(guard)! : guard.evaluate(intent)), strict);
    if (ext) return { kind: 'deny', ...ext };
  }
  return undefined;
}
export async function wrapToolExecution(exec: DshToolExecution, next: () => Promise<DshToolResult>, deps: FirewallBridgeDeps): Promise<DshToolResult> {
  if (deps.state.ablated || READ_ONLY_TOOL_ALLOWLIST.has(exec.name) || HOST_INTERNAL_TOOLS.has(exec.name)) return next();
  noteLiveWriter(deps.state, exec);
  const policy = loadActiveRunPolicy(deps, exec);
  if (!policy) return next();
  if (policy.tampered) return makeToolFailure(`[CONTROL_PLANE_TAMPERED] ${policy.tampered}`, 'CONTROL_PLANE_TAMPERED', isRealDshExec(exec));
  if (exec.arguments?.run_in_background === true) trackBgWriter(deps.state, policy.runId, `bg:${execIdStr(exec)}`);
  const snapshots = deps.dispatchedSnapshots ?? new Map<string | symbol, PreDispatchSnapshot>();
  const allLockedPaths = [...new Set([...policy.lockedTestPaths, ...policy.lockedClosurePaths])];
  snapshots.set(exec.token, await deps.gitEngine.capturePreDispatchSnapshot(policy.workspaceRoot, allLockedPaths));
  let result: DshToolResult | undefined; let thrown: unknown; let didThrow = false; let postErr: string | null = null; let postCode: BerryErrorCode = 'FIREWALL_BLOCKED';
  try { result = await next(); } catch (err) { thrown = err; didThrow = true; } finally {
    const snap = snapshots.get(exec.token);
    if (snap) {
      snapshots.delete(exec.token);
      const reconcile = await deps.gitEngine.reconcilePostDispatch({
        repoRoot: policy.workspaceRoot, snapshot: snap, forbiddenGlobs: policy.forbiddenGlobs,
        ...(policy.allowedWriteGlobs.length > 0 ? { allowedWriteGlobs: policy.allowedWriteGlobs } : {}), lockedPaths: allLockedPaths,
      });
      const sentinel = policy.store ? policy.store.assertIntegritySentinel() : ({ ok: true } as const);
      const tampered = reconcile.controlPlaneTampered || !sentinel.ok;
      // W103：未恢复的冲突现场/回滚失败形成未决计数，供 FSM 的 unit_ready / close 同权拦截。
      const stuck = !reconcile.ok && /(?:rollback failed|conflict-state preserved)/.test(reconcile.detail ?? '');
      deps.state.pendingFirewallRollbacks.set(policy.runId, stuck ? (deps.state.pendingFirewallRollbacks.get(policy.runId) ?? 0) + 1 : 0);
      let invalidatedOracles: readonly string[] = [];
      if (tampered) {
        const detail = !sentinel.ok ? sentinel.detail : (reconcile.detail ?? 'Git control plane tampered');
        pauseRunTampered(deps.state, policy.store, policy.runId, detail);
        postErr = `[CONTROL_PLANE_TAMPERED] ${detail}`; postCode = 'CONTROL_PLANE_TAMPERED';
      } else if (!reconcile.ok) {
        try { policy.store?.runInShortTx((tx) => tx.appendEvent(policy.runId, 'firewall_block', JSON.stringify({ tool: exec.name, rolledBackPaths: reconcile.rolledBackPaths, detail: reconcile.detail ?? '' }))); } catch { /* ignore */ }
        const rb = reconcile.rolledBackPaths.length > 0 ? ` | rolledBack: ${reconcile.rolledBackPaths.join(', ')}` : '';
        const baseErr = `[${reconcile.violationCode ?? 'FIREWALL_BLOCKED'}] ${reconcile.detail ?? 'Unauthorized workspace mutation rolled back'}${rb}${scopeGuidance(policy, false)}`;
        const c5 = recordFirewallBlock(deps.consecutiveBlocks, deps.state, policy.store, policy.runId, baseErr);
        postErr = c5 ? `${c5} (${baseErr})` : baseErr;
      } else {
        if (!didThrow) deps.consecutiveBlocks?.delete(policy.runId);
        if (reconcile.changedPaths.length > 0 && policy.store) invalidatedOracles = policy.store.invalidateOraclesByPaths(policy.runId, reconcile.changedPaths);
      }
      deps.onReconciled?.({ runId: policy.runId, tool: exec.name, token: execIdStr(exec), result: reconcile, invalidatedOracles, controlPlaneTampered: tampered });
    }
  }
  if (didThrow) throw thrown;
  if (!postErr) return result as DshToolResult;
  const prevErr = result?.isError ? extractResultText(result.content) : '';
  return makeToolFailure(prevErr ? `${postErr}\n${prevErr}` : postErr, postCode, isRealDshExec(exec));
}
function resolveChildRootSession(ctx: DshContext, state: BerrycodeRuntimeState, child: DshAgent): string | null {
  const parentId = dshAgentParentId(child);
  if (!parentId) return null;
  const direct = state.resolveRootSession(parentId);
  if (state.sessionToRun.has(direct)) return direct;
  const parentSession = dshAgentSessionId((ctx.get?.('agents') ?? ctx.agents)?.get?.(parentId));
  return parentSession && state.sessionToRun.has(state.resolveRootSession(parentSession)) ? state.resolveRootSession(parentSession) : null;
}
export function attachFirewallPostExecBridge(ctx: DshContext, deps: FirewallBridgeDeps): FirewallPostExecHandle {
  const dispatchedSnapshots = deps.dispatchedSnapshots ?? new Map<string | symbol, PreDispatchSnapshot>();
  const consecutiveBlocks = new Map<string, number>(), ptyScanned = new Set<string>();
  const wiredDeps: FirewallBridgeDeps = { ...deps, ctx, dispatchedSnapshots, consecutiveBlocks, ptyScanned };
  const disposers: DshDisposable[] = [deps.state.onRunCleared((rid) => { consecutiveBlocks.delete(rid); ptyScanned.delete(rid); })];
  const toolsSvc = ctx.tools ?? ctx.get?.('tools');
  if (toolsSvc?.guard) disposers.push(toolsSvc.guard((exec) => evaluateToolGuard(exec, wiredDeps)));
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    const pre = await evaluateToolPreExecute(exec, wiredDeps);
    const binding = resolveBinding(wiredDeps.state, exec);
    if (pre && binding && binding.tier >= 2 && pre.info?.code === 'FIREWALL_BLOCKED') {
      const c5 = recordFirewallBlock(consecutiveBlocks, wiredDeps.state, wiredDeps.state.stores.get(binding.workspaceRoot), binding.runId, pre.reason);
      return c5 ? { kind: 'deny', reason: c5, info: pre.info } : pre;
    }
    const res = pre ?? (await next?.());
    if (res?.kind !== 'deny' && binding && (READ_ONLY_TOOL_ALLOWLIST.has(exec.name) || HOST_INTERNAL_TOOLS.has(exec.name))) consecutiveBlocks.delete(binding.runId);
    return res;
  }, { prepend: true }));
  disposers.push(ctx.on('tools/execute', (exec, next) => wrapToolExecution(exec, next, wiredDeps)));
  disposers.push(ctx.on('agent/created', (raw) => {
    const child = unwrapDshAgent(raw);
    if (!child) return;
    const rootSession = resolveChildRootSession(ctx, wiredDeps.state, child);
    if (!rootSession) return;
    const childSid = dshAgentSessionId(child), parentId = dshAgentParentId(child);
    wiredDeps.state.childToRootSession.set(child.id, rootSession);
    if (childSid) { wiredDeps.state.childAgentToSession.set(child.id, childSid); if (childSid !== child.id) wiredDeps.state.childToRootSession.set(childSid, rootSession); }
    const existing = wiredDeps.state.childPolicies.get(child.id) ?? (childSid ? wiredDeps.state.childPolicies.get(childSid) : undefined);
    const inherited = existing ?? (parentId && wiredDeps.state.childPolicies.get(parentId) === 'readonly' ? 'readonly' : 'r1_r4');
    wiredDeps.state.childPolicies.set(child.id, inherited);
    if (childSid && childSid !== child.id) wiredDeps.state.childPolicies.set(childSid, inherited);
    const childTools = child.ctx?.tools ?? child.ctx?.get?.('tools');
    if (childTools?.guard) disposers.push(childTools.guard((exec) => evaluateToolGuard(exec.agent ? exec : { ...exec, agent: child }, wiredDeps)));
  }));
  return { dispatchedSnapshots, dispose: () => { for (const d of disposers.splice(0)) if (typeof d === 'function') d(); dispatchedSnapshots.clear(); consecutiveBlocks.clear(); } };
}
