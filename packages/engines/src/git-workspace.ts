/**
 * O(dirty) 全非只读工具对账与加固 Git 控制面引擎（Layer 1，零 DSH 依赖）。
 * 契约权威见 docs/ARCHITECTURE.md §3.3 / §4.2 与 .agents/plans/engines/design.md §2。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  evaluateWrite, normalizePosixPath, type BerryErrorCode, type GitControlPlaneCheck, type GitRecoveryPlan, type PostDispatchReconcileInput,
  type PostDispatchReconcileResult, type PreDispatchSnapshot, type WorkspaceGitPort } from '@berrycode/core';
import { recoverCrashNonDestructively } from './forensics.js';
import { boundedSet, isPidAlive, OID_RE } from './internal.js';
export interface ExecGitOptions { readonly timeoutMs?: number; readonly maxBuffer?: number; readonly env?: NodeJS.ProcessEnv; readonly indexFile?: string; /** 写入子进程 stdin（批量 `check-attr --stdin` 等），未提供时保持原行为。 */ readonly input?: string; }
export interface ExecGitResult { readonly stdout: string; readonly stderr: string; readonly exitCode: number; }
export interface SafePathResolution { readonly resolvedPath: string; readonly insideRepo: boolean; readonly nestedSubmodule: boolean; }
export interface DirtyPathEntry { readonly path: string; readonly untracked: boolean; readonly status: string; }
export interface GitWorkspaceOptions { readonly dshHome?: string; readonly homeDir?: string; readonly maxMirrorBytes?: number;
  /** W100：跨进程分发锁争用时允许的有界排队时长（ms，默认 15s；0 = 单次尝试即失败关闭）。 */
  readonly dispatchLockMaxWaitMs?: number;
  /** W100：持有者心跳超过该时长未更新即判定为疑似挂死并可回收（ms，默认 5s）。 */
  readonly dispatchLockStaleMs?: number;
}
/** W95：git status 自身失败（如 git 2.54 feature.manyFiles/split-index 的 wt-status BUG）→ 失败关闭而非裸抛；宿主按 `.code` 分类。 */
export class GitStatusUnavailableError extends Error {
  override readonly name = 'GitStatusUnavailableError'; readonly code: Extract<BerryErrorCode, 'FIREWALL_BLOCKED'> = 'FIREWALL_BLOCKED'; readonly detail: string;
  constructor(detail: string) { super(`git status unavailable: ${detail}`); this.detail = detail; }
}
interface FileSnap {
  readonly existed: boolean; readonly isFile: boolean; readonly dev: number; readonly ino: number; readonly nlink: number; readonly mtimeMs: number;
  readonly ctimeMs: number; readonly size: number; readonly mode: number; readonly bytes: Buffer | null; readonly sha256: string | null; readonly skippedTooLarge: boolean; readonly linkTarget: string | null;
}
interface SnapshotMirror {
  readonly dirty: ReadonlyMap<string, { readonly entry: DirtyPathEntry; readonly snap: FileSnap }>; readonly protectedStates: ReadonlyMap<string, FileSnap>;
  readonly indexEntries: ReadonlyMap<string, string>; readonly renames: ReadonlyMap<string, string>; readonly ignoredTruncated: boolean; readonly markers: ReadonlyMap<string, string>;
  /** P1-6：被 HEAVY_IGNORED_DIRS 剪枝的目录仅存 (dev,ino,mtime,ctime) 指纹——增删/改名会 bump 目录 mtime，无需下钻。 */
  readonly heavyDirs: ReadonlyMap<string, string>;
}
const DEFAULT_MAX_MIRROR_BYTES = 10 * 1024 * 1024;
// W90：pre-dispatch HEAD blob 镜像（按仓根，硬预算 8MB）——`.git/index.lock` 被并发写者持有时 `git checkout --` 无法写索引，回滚必须能免索引地按 blob 原子复原；无镜像时保持既有 checkout 路径不变。
const HEAD_BLOB_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const HEAD_BLOB_MIRRORS = new Map<string, { readonly headOid: string | null; readonly entries: ReadonlyMap<string, { readonly oid: string; readonly blob: Buffer | null }> }>();
const MAX_STORED_MIRRORS = 32;
// 跨进程闸：磁盘锁按 gitDir 唯一，进程级 in-flight 表按锁路径共享（globalThis 以跨 bundle 副本共享），同进程多派发可重入。
const DISPATCH_LOCKS = ((globalThis as { __berrycodeDispatchLocks?: Map<string, Set<string>> }).__berrycodeDispatchLocks ??= new Map<string, Set<string>>());
interface DispatchLockOwner { readonly pid: number; readonly at: number; readonly host: string; }
const readDispatchLockOwner = (lockPath: string): DispatchLockOwner | null => { try { const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown; at?: unknown; host?: unknown }, pid = Number(raw?.pid), at = Number(raw?.at); return Number.isSafeInteger(pid) && pid > 0 ? { pid, at: Number.isFinite(at) && at > 0 ? at : 0, host: typeof raw.host === 'string' ? raw.host : '' } : null; } catch { return null; } };
const readDispatchLockPid = (lockPath: string): number | null => readDispatchLockOwner(lockPath)?.pid ?? null;
/** W100：锁持有者机器标识（跨机共享检出不可靠，跨机绝不回收）+ 排队/挂死判定的默认预算。 */
const HOST_ID = createHash('sha256').update(`${os.hostname()}\0${os.userInfo().username}`).digest('hex').slice(0, 16);
const DEFAULT_DISPATCH_LOCK_MAX_WAIT_MS = 15_000, DEFAULT_DISPATCH_LOCK_STALE_MS = 5_000;
const sleep = (ms: number): Promise<void> => new Promise((res) => { setTimeout(res, ms).unref?.(); });
// W90-perf：单进程 `git cat-file --batch` 流式读取（替代逐文件 spawn，300 文件仓 ~3.3s → ~30ms）；累计 stdout 超预算即杀进程，已完整解析的条目保留。
const readHeadBlobsBatch = (repoRoot: string, oids: readonly string[], budget: number): Promise<Map<string, Buffer>> => new Promise((res) => {
  const child = spawn('git', [...HARDENED_PREFIX, 'cat-file', '--batch'], { cwd: repoRoot, env: sanitizeChildEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
  const chunks: Buffer[] = []; let total = 0, killed = false;
  const kill = (): void => { if (!killed) { killed = true; try { child.kill('SIGKILL'); } catch { /* already dead */ } } };
  const finish = (): void => {
    const buf = Buffer.concat(chunks), out = new Map<string, Buffer>(); let off = 0;
    for (const oid of oids) {
      const nl = buf.indexOf(0x0a, off); if (nl < 0) break;
      const h = buf.toString('utf8', off, nl).split(' '); off = nl + 1;
      if (h.length < 3 || h[1] !== 'blob') { if (h[1] === 'missing') continue; break; }
      const size = Number(h[2]); if (!Number.isFinite(size) || off + size + 1 > buf.length) break;
      out.set(oid, buf.subarray(off, off + size)); off += size + 1;
    }
    res(out);
  };
  child.stdout.on('data', (c: Buffer) => { chunks.push(c); total += c.length; if (total > budget + 1024 * 1024) kill(); });
  child.on('close', finish); child.on('error', () => res(new Map())); child.stdin.on('error', () => undefined);
  child.stdin.end(oids.map((o) => `${o}\n`).join('')); setTimeout(kill, 15_000).unref();
});
// W90：后台预热（不阻塞 O(dirty) 主路径、绝不同步等待）；失败按缓存未命中处理，回滚改走按需 blob 读取。
const HEAD_BLOB_SEEDING = new Set<string>();
const HEAD_BLOB_BUILDING = new Set<string>();
function scheduleHeadBlobSeed(repoRoot: string, headOid: string | null): void {
  const cached = HEAD_BLOB_MIRRORS.get(repoRoot);
  if (cached && cached.headOid === headOid) return;
  if (cached) HEAD_BLOB_MIRRORS.delete(repoRoot);
  if (HEAD_BLOB_SEEDING.has(repoRoot)) return;
  HEAD_BLOB_SEEDING.add(repoRoot);
  setImmediate(() => { void indexHeadBlobMirror(repoRoot, headOid).catch(() => { /* ignore */ }).finally(() => HEAD_BLOB_SEEDING.delete(repoRoot)); });
}
async function indexHeadBlobMirror(repoRoot: string, headOid: string | null): Promise<void> {
  if (HEAD_BLOB_BUILDING.has(repoRoot)) return;
  HEAD_BLOB_BUILDING.add(repoRoot);
  try {
  const ls = await execHardenedGit(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']); if (ls.exitCode !== 0) return;
  const entries: { readonly oid: string; readonly rel: string }[] = [];
  for (const raw of ls.stdout.split('\0')) { const m = /^100(?:644|755) blob ([0-9a-f]{40,64})\t([^\0]+)$/.exec(raw); if (m?.[1] && m[2]) entries.push({ oid: m[1], rel: normalizePosixPath(m[2]) }); }
  const blobs = await readHeadBlobsBatch(repoRoot, [...new Set(entries.map((e) => e.oid))], HEAD_BLOB_CACHE_MAX_BYTES);
  const mirror = new Map<string, { readonly oid: string; readonly blob: Buffer | null }>(); let total = 0;
  for (const e of entries) { const blob = blobs.get(e.oid) ?? null; if (blob === null) { mirror.set(e.rel, { oid: e.oid, blob: null }); continue; } if (total + blob.length > HEAD_BLOB_CACHE_MAX_BYTES) break; total += blob.length; mirror.set(e.rel, { oid: e.oid, blob }); }
  boundedSet(HEAD_BLOB_MIRRORS, repoRoot, { headOid, entries: mirror }, MAX_STORED_MIRRORS);
  } finally { HEAD_BLOB_BUILDING.delete(repoRoot); }
}
const HEAD_GITLINKS_CACHE = new Map<string, ReadonlyMap<string, string>>();
const SUBMOD_PATH_CACHE = new Map<string, ReadonlyMap<string, string>>();
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ', 'NODE_ENV', 'CI', 'DSH_HOME']);
const DENIED_ENV_RE = /(?:_TOKEN|_KEY|_SECRET|_PASSWORD)$|^(?:AWS_|OPENAI_|ANTHROPIC_|DEEPSEEK_|GIT_|SSH_|DYLD_|LD_)/i;
const HARDENED_PREFIX = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=', '-c', 'core.quotepath=false'] as const;
const DIFF_SUBCMDS = new Set(['diff', 'show', 'log']);
const GLOBAL_VAL_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const IGNORED_CACHE_RE = /(?:^|\/)(?:node_modules|\.git)\//;
/** 构建/缓存/外部工作树目录：忽略文件快照不进入这些目录，避免在超大仓上把 3GB+ 产物逐字节哈希（实测 ee-loop 195k 文件 / 3.38GB / 99s）。 */
const HEAVY_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.claude', '.opencode', '.playwright-mcp', '.dsh-project-memory', '.cache',
  '__pycache__', '.venv', 'venv', '.next', '.turbo', '.gradle', '.mypy_cache', '.pytest_cache',
  '.ruff_cache', '.pnpm-store', '.svelte-kit', '.nuxt', '.cursor',
]);
/** 忽略文件中仍必须做内容哈希的安全敏感路径（凭据/密钥），其余忽略文件仅做 stat 快照。 */
const SECURITY_IGNORED_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|USER-TOKEN\.txt|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials?(?:\.[^/]+)?|\.ssh|\.aws|\.gnupg|\.docker|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)(?:\/|$)/i;
/** 忽略目录递归上限：超出后仅记录已枚举的文件，防止病态目录拖垮派发快照。 */
const MAX_IGNORED_WALK_FILES = 5_000;
/** 忽略文件内容哈希上限：超出预算的忽略文件退化为 stat 快照（仍能检测 size/mtime 变化）。 */
const MAX_IGNORED_WALK_BYTES = 32 * 1024 * 1024;
/** W87-02：安全敏感忽略文件豁免的专属硬上限（文件数）；超出即失败关闭截断标记，杜绝 O(全部安全命名忽略文件) DoS。 */
const MAX_SECURITY_IGNORED_FILES = 5_000;
const ABSENT: FileSnap = { existed: false, isFile: false, dev: 0, ino: 0, nlink: 0, mtimeMs: 0, ctimeMs: 0, size: 0, mode: 0, bytes: null, sha256: null, skippedTooLarge: false, linkTarget: null };
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
/** 未合并（冲突）索引态：此类路径的人类冲突解决绝不能被回滚破坏，须失败关闭保留 rebase/merge 现场。 */
const UNMERGED_STATUS_RE = /^(?:UU|AA|DD|AU|UA|DU|UD)$/;
/** W89-F1：merge/rebase/cherry-pick/revert/stash-pop 状态标记。基线对拍（W86-02 先例）：捕获时已在场的标记允许合法演化
 * （人类 abort/continue/重 merge 改写或清除），派发期间「新出现」的标记 = 伪造 → CONTROL_PLANE_TAMPERED 失败关闭（W88-01 反 laundering 保留）。 */
const MARKER_FILES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'AUTO_MERGE'] as const;
const MARKER_DIRS = ['sequencer', 'rebase-merge', 'rebase-apply'] as const;
function markerBaseline(gitDir: string): Map<string, string> { const m = new Map<string, string>();
  for (const f of MARKER_FILES) { const fp = path.join(gitDir, f); try { if (fs.lstatSync(fp).isFile()) m.set(f, sha256(fs.readFileSync(fp))); } catch { /* absent */ } }
  for (const d of MARKER_DIRS) { try { if (fs.lstatSync(path.join(gitDir, d)).isDirectory()) m.set(d, 'D'); } catch { /* absent */ } } return m; }
/** 白名单导向的子进程环境脱敏，并显式剥离凭据/Git 覆盖/动态链接注入变量。 */
export function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || DENIED_ENV_RE.test(k) || !(ALLOWED_ENV.has(k) || k.startsWith('LC_'))) continue;
    // P2-12：PATH 只保留绝对目录，杜绝仓库内相对目录（. / ./node_modules/.bin）里的 `git` 垫片抢先被执行。
    clean[k] = k === 'PATH' ? v.split(path.delimiter).filter((d) => d && path.isAbsolute(d)).join(path.delimiter) : v;
  }
  return clean; }
/** 禁 shell 直调加固 Git，对 diff/show/log 家族自动追加 --no-ext-diff --no-textconv。 */
export function execHardenedGit(repoRoot: string, args: readonly string[], options: ExecGitOptions = {}): Promise<ExecGitResult> {
  let subIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i] as string;
    if (GLOBAL_VAL_FLAGS.has(t)) { i += 1; continue; }
    if (!t.startsWith('-')) { subIdx = i; break; }
  }
  const fullArgs = subIdx !== -1 && DIFF_SUBCMDS.has(args[subIdx] as string)
    ? [...HARDENED_PREFIX, ...args.slice(0, subIdx + 1), '--no-ext-diff', '--no-textconv', ...args.slice(subIdx + 1)]
    : [...HARDENED_PREFIX, ...args];
  return new Promise((resolve) => {
    const child = execFile('git', fullArgs, { cwd: repoRoot, env: { ...sanitizeChildEnv(options.env), GIT_ATTR_NOSYSTEM: '1', ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}) }, timeout: options.timeoutMs ?? 15_000, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? (err ? err.message : '')), exitCode: err ? (typeof code === 'number' ? code : 1) : 0 });
    });
    if (options.input !== undefined) { child.stdin?.on('error', () => undefined); child.stdin?.end(options.input); }
  });
}
function realpathNearest(target: string, base = '/'): { readonly resolved: string; readonly loop: boolean } {
  let cur = path.isAbsolute(target) ? '/' : base;
  const q = target.split('/').filter(Boolean);
  for (let hops = 0; q.length > 0; ) {
    const seg = q.shift()!;
    if (seg === '.') continue;
    if (seg === '..') { cur = path.dirname(cur); continue; }
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    try { if (fs.lstatSync(next).isSymbolicLink()) {
      if (++hops > 40) return { resolved: normalizePosixPath(next), loop: true };
      const link = fs.readlinkSync(next); if (path.isAbsolute(link)) cur = '/';
      q.unshift(...link.split('/').filter(Boolean)); continue;
    } } catch { /* 段不存在或不可遍历 */ }
    cur = next;
  }
  return { resolved: normalizePosixPath(cur), loop: false }; }
const realAbs = (p: string): string => { try { return normalizePosixPath(fs.realpathSync(p).replace(/\\/g, '/')); } catch { return realpathNearest(path.isAbsolute(p) ? p : `${process.cwd()}/${p}`).resolved; } };
export const realpathOf = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const realInside = (root: string, target: string): string | null => { try { const r = fs.realpathSync(target); return r === root || r.startsWith(`${root}${path.sep}`) ? r : null; } catch { return null; } };
export const toPosixPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
export const toRepoRel = (root: string, raw: string): string => normalizePosixPath(path.relative(root, path.resolve(root, raw)));
/** 逐段解析 realpath 校验仓内边界（含 `<symlink>/..` 与悬空 symlink 逃逸），并探测嵌套子模块/.git。 */
export function resolveSafePath(repoRoot: string, targetPath: string): SafePathResolution {
  const realRoot = realAbs(repoRoot), { resolved: resolvedPath, loop } = realpathNearest(targetPath, realRoot);
  const insideRepo = !loop && (resolvedPath === realRoot || resolvedPath.startsWith(`${realRoot}/`));
  let nestedSubmodule = false;
  if (insideRepo && resolvedPath !== realRoot) {
    let walk = realRoot;
    for (const seg of resolvedPath.slice(realRoot.length + 1).split('/').filter(Boolean)) { walk = `${walk}/${seg}`; if (fs.existsSync(`${walk}/.git`)) { nestedSubmodule = true; break; } }
  }
  return { resolvedPath, insideRepo, nestedSubmodule }; }
function parseSparseCone(gitDir: string, configRaw: Buffer): ((rel: string) => boolean) | undefined {
  const spPath = path.join(gitDir, 'info', 'sparse-checkout'); try { if (!fs.lstatSync(spPath).isFile()) return undefined; } catch { return undefined; }
  const cfg = new Map<string, string>(), readCfg = (txt: string): void => { let sec = ''; for (const raw of txt.split(/\r?\n/)) { const l = raw.replace(/[;#].*$/, '').trim(); if (!l) continue; const sm = /^\[([^\s\]]+)(?:\s+"([^"]*)")?\]$/.exec(l); if (sm) { sec = sm[2] !== undefined ? `${sm[1]!.toLowerCase()}.${sm[2]}` : sm[1]!.toLowerCase(); continue; } const kv = /^([a-z0-9-]+)\s*=\s*(.+)$/i.exec(l); if (kv && sec) cfg.set(`${sec}.${kv[1]!.toLowerCase()}`, kv[2]!.trim().toLowerCase()); } };
  readCfg(configRaw.toString('utf8'));
  if (cfg.get('extensions.worktreeconfig') === 'true') { try { readCfg(fs.readFileSync(path.join(gitDir, 'config.worktree'), 'utf8')); } catch { /* ignore */ } }
  if (cfg.get('core.sparsecheckout') !== 'true' || cfg.get('core.sparsecheckoutcone') !== 'true') return undefined;
  const lines = fs.readFileSync(spPath, 'utf8').split(/\r?\n/).filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length < 2 || lines[0] !== '/*' || lines[1] !== '!/*/') return undefined;
  const parents = new Set<string>(['']), rec = new Set<string>();
  let last: string | null = null;
  for (const l of lines.slice(2)) {
    if (/^!\/.+\/\*\/$/.test(l)) { const d = l.slice(2, -3); if (d !== last) return undefined; rec.delete(d); parents.add(d); last = null; }
    else if (/^\/.+\/$/.test(l) && !/[*?[\]\\]/.test(l)) { const d = l.slice(1, -1); if (parents.has(d) || rec.has(d)) return undefined; rec.add(d); last = d; }
    else return undefined;
  }
  return (rel: string): boolean => {
    const p = rel.endsWith('/') ? rel.slice(0, -1) : rel; if (!p) return false;
    if (rel.endsWith('/')) { if (rec.has('') || rec.has(p) || parents.has(p)) return false; for (const d of [...parents, ...rec]) if (d.startsWith(`${p}/`)) return false; for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) if (rec.has(p.slice(0, i))) return false; return true; }
    const slash = p.lastIndexOf('/'), dir = slash < 0 ? '' : p.slice(0, slash);
    if (parents.has(dir) || rec.has('') || rec.has(dir)) return false;
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) if (rec.has(p.slice(0, i))) return false;
    return true;
  };
}
function scanIndexClean(indexPath: string, allowSkip?: (rel: string) => boolean): boolean {
  let buf: Buffer; try { if (!fs.lstatSync(indexPath).isFile()) return false; buf = fs.readFileSync(indexPath); } catch { return false; }
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) return false;
  const ver = buf.readUInt32BE(4), count = buf.readUInt32BE(8), endLimit = buf.length - 20; if (ver !== 2 && ver !== 3) return false;
  let off = 12;
  for (let i = 0; i < count; i += 1) {
    if (off + 62 > endLimit) return false;
    const flags = buf.readUInt16BE(off + 60), ext = (flags & 0x4000) ? 2 : 0;
    if ((flags & 0x8000) || (ext && (ver < 3 || off + 64 > endLimit))) return false;
    const skip = ext !== 0 && (buf.readUInt16BE(off + 62) & 0x4000) !== 0; if (skip && !allowSkip) return false;
    const ns = off + 62 + ext, nl = flags & 0x0fff, nul = nl < 0x0fff ? ns + nl : buf.indexOf(0, ns);
    if (nul < ns || nul >= endLimit || buf[nul] !== 0 || (skip && !allowSkip!(buf.toString('utf8', ns, nul)))) return false;
    off += ((nul - off) + 8) & ~7;
  }
  while (off + 8 <= endLimit) { const c = buf[off]!, len = buf.readUInt32BE(off + 4); if (c < 65 || c > 90 || off + 8 + len > endLimit) return false; off += 8 + len; }
  return off === endLimit && createHash('sha1').update(buf.subarray(0, endLimit)).digest().equals(buf.subarray(endLimit));
}
export function inspectGitHead(repoRoot: string, h?: ReturnType<typeof createHash>): { readonly ok: true; readonly gitDir: string; readonly commonDir: string; readonly cf: string; readonly configRaw: Buffer; readonly headOid: string | null } | { readonly ok: false; readonly detail: string } {
  const dotGit = path.join(repoRoot, '.git');
  let gitDir: string, dotGitMeta: string;
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) { gitDir = dotGit; dotGitMeta = 'D'; }
    else if (st.isFile()) { const raw = fs.readFileSync(dotGit, 'utf8'), m = /^gitdir:\s*(.+)$/m.exec(raw); if (!m?.[1] || !fs.existsSync(gitDir = path.resolve(repoRoot, m[1].trim()))) return { ok: false, detail: 'Invalid .git gitdir pointer' }; dotGitMeta = `F:${raw}`; }
    else return { ok: false, detail: 'Invalid .git entry' };
  } catch { return { ok: false, detail: 'Missing .git directory' }; }
  const cf = path.join(gitDir, 'commondir');
  let commonDir: string, headRaw: Buffer, configRaw: Buffer;
  try { commonDir = fs.existsSync(cf) ? path.resolve(gitDir, fs.readFileSync(cf, 'utf8').trim()) : gitDir; headRaw = fs.readFileSync(path.join(gitDir, 'HEAD')); configRaw = fs.readFileSync(path.join(commonDir, 'config')); }
  catch (err) { return { ok: false, detail: `Corrupt Git control plane: ${(err as Error).message}` }; }
  const headText = headRaw.toString('utf8').trim();
  if (!headText.startsWith('ref: ') && !OID_RE.test(headText)) return { ok: false, detail: 'Corrupt .git/HEAD content' };
  h?.update('DOTGIT\0').update(dotGitMeta).update('\0').update(realAbs(gitDir)).update('\0').update(realAbs(commonDir)).update('\0').update('HEAD\0').update(headRaw).update('\0');
  let headOid: string | null = OID_RE.test(headText) ? headText : null;
  for (let curRef = headText, hops = 0; curRef.startsWith('ref: '); hops += 1) {
    if (hops >= 10) return { ok: false, detail: 'Symbolic ref loop in HEAD' };
    const ref = curRef.slice(5).trim();
    if (!ref || ref.includes('..') || path.isAbsolute(ref)) return { ok: false, detail: `Unsafe HEAD ref: ${ref}` };
    const loose = [path.join(gitDir, ref), path.join(commonDir, ref)].find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
    if (loose) {
      const raw = fs.readFileSync(loose); h?.update(`REF:${ref}\0`).update(raw).update('\0');
      curRef = raw.toString('utf8').trim();
      if (!curRef.startsWith('ref: ') && !OID_RE.test(curRef)) return { ok: false, detail: `Corrupt ref ${ref}` };
      if (OID_RE.test(curRef)) headOid = curRef;
    } else {
      const packed = path.join(commonDir, 'packed-refs'), line = fs.existsSync(packed) ? fs.readFileSync(packed, 'utf8').split('\n').find((l) => { const sp = l.indexOf(' '); return !l.startsWith('#') && !l.startsWith('^') && sp > 0 && l.slice(sp + 1) === ref; }) ?? 'unborn' : 'unborn';
      h?.update(`REF:${ref}\0`).update(line).update('\0');
      headOid = line !== 'unborn' ? line.slice(0, line.indexOf(' ')) : null;
      break;
    }
  }
  return { ok: true, gitDir, commonDir, cf, configRaw, headOid }; }
/**
 * 控制面摘要只对安全相关的 Git 配置键取哈希：并发 `git fetch` / `branch --set-upstream-to` / `worktree` 产生的
 * `[branch]` / `[user]` 等噪声不应把只读派发判成 CONTROL_PLANE_TAMPERED；而 hooksPath/fsmonitor/filter/include/
 * credential/remote url 等可改变执行链或凭据流向的键仍然纳入摘要。
 */
const SECURITY_CONFIG_KEY_RE = /^(?:core\.(?:hookspath|fsmonitor|excludesfile|attributesfile|worktree|sshcommand|gitproxy|askpass|splitindex|repositoryformatversion|bare|autocrlf|eol|safecrlf|symlinks|filemode|ignorecase|sparsecheckout|sparsecheckoutcone)|extensions\.(?:worktreeconfig|preciousobjects|objectformat|refstorage|compatobjectformat)|filter\..*|credential\..*|include(?:if)?\..*|url\..*|http\..*|safe\.directory|protocol\..*|submodule\..*\.(?:url|update|path)|remote\..*\.(?:url|pushurl|proxy|promisor|partialclonefilter)|alias\..*|diff\..*\.command|diff\.external|pager\..*|sequence\.editor|gpg\..*|commit\.gpgsign|tag\.gpgsign)$/i;
function canonicalSecurityConfig(raw: Buffer): string {
  const out: string[] = []; let section = '';
  for (const rawLine of raw.toString('utf8').split(/\r?\n/)) {
    const line = rawLine.replace(/[#;].*$/, '').trim(); if (!line) continue;
    const sm = /^\[([^\]\s]+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (sm) { section = sm[2] !== undefined ? `${sm[1]!.toLowerCase()}.${sm[2]!.toLowerCase()}` : sm[1]!.toLowerCase(); continue; }
    const kv = /^([A-Za-z0-9][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line); if (!kv) continue;
    const key = `${section}.${kv[1]!.toLowerCase()}`;
    if (SECURITY_CONFIG_KEY_RE.test(key)) out.push(`${key}=${kv[2]!.trim()}`);
  }
  return out.sort().join('\n');
}
/** W86-03：以 git 自身解析器（--local --list --null --includes）为准取安全配置视图，忠实涵盖 include/续行/转义/无值布尔；git 调用失败时回退原始字节解析（失败关闭）。 */
function securityConfigFromGit(stdout: string): string {
  const out: string[] = [];
  for (const rec of stdout.split('\0')) { if (!rec) continue; const nl = rec.indexOf('\n'); const key = (nl < 0 ? rec : rec.slice(0, nl)).toLowerCase(); if (SECURITY_CONFIG_KEY_RE.test(key)) out.push(`${key}=${nl < 0 ? 'true' : rec.slice(nl + 1)}`); }
  return out.sort().join('\n');
}
/** W87-04：config 安全视图 / 对象库缓存健康判定按 (path,mtime,size) 签名记忆化——未变更控制面不再每次派发重复 spawn git（稳态 <3ms）。 */
const CONFIG_VIEW_CACHE = new Map<string, { readonly sig: string; readonly cfg: string; readonly wt: string | null; readonly targets: readonly string[] }>();
/** P0-2：用户/系统级 git config（filter.* 驱动 rollback 的 checkout/reset）同样纳入摘要；按文件签名缓存，稳态零 spawn。 */
const GLOBAL_CONFIG_CACHE = new Map<string, { readonly sig: string; readonly view: string; readonly targets: readonly string[] }>();
const CACHE_HEALTH_CACHE = new Map<string, { readonly sig: string; readonly ok: boolean }>();
const fileSig = (fp: string): string => { try { const st = fs.lstatSync(fp); return `${st.mtimeMs}:${st.size}:${st.ctimeMs}`; } catch { return 'absent'; } };
const sigOf = (paths: readonly string[]): string => paths.map((p) => `${p}=${fileSig(p)}`).join('|');
const includeTargetsOf = (view: string, base: string): string[] => { const out: string[] = []; for (const line of view.split('\n')) { const m = /^include(?:if\..+)?\.path=(.+)$/.exec(line); if (!m) continue; const v = m[1]!; out.push(v.startsWith('~/') ? path.join(process.env.HOME ?? '/', v.slice(2)) : path.resolve(base, v)); } return out; };
/** 计算 Git 控制面 SHA-256 摘要（.git/HEAD 链/安全相关 config（git 解析器视图，含 worktree-config include 目标）/config.worktree/info/exclude/hooks/alternates + 对象库缓存健康判定）。 */
export async function verifyGitControlPlane(repoRoot: string): Promise<GitControlPlaneCheck> {
  const h = createHash('sha256'), info = inspectGitHead(repoRoot, h);
  if (!info.ok) return info;
  const { gitDir, commonDir, cf, configRaw } = info;
  const hashOpt = (tag: string, fp: string): void => { h.update(`${tag}\0`); try { const st = fs.lstatSync(fp); h.update(st.isSymbolicLink() ? `L:${fs.readlinkSync(fp)}\0` : st.isFile() ? `F:${sha256(fs.readFileSync(fp))}\0` : 'D\0'); } catch { h.update('<absent>\0'); } };
  // W87-03/04：git 解析器安全视图（300ms 紧预算，超时失败关闭回退原始字节解析）按 config/config.worktree/include 目标签名缓存；worktreeConfig=true 时另取 --worktree --includes 视图使 worktree include 目标可见。
  const cfgPath = path.join(commonDir, 'config'), wtPath = path.join(gitDir, 'config.worktree'), ck = realAbs(gitDir);
  let view = CONFIG_VIEW_CACHE.get(ck);
  if (view && view.sig !== sigOf([cfgPath, wtPath, ...view.targets])) view = undefined;
  if (!view) {
    const cfgList = await execHardenedGit(repoRoot, ['config', '--local', '--list', '--null', '--includes'], { timeoutMs: 300 });
    const cfg = cfgList.exitCode === 0 ? securityConfigFromGit(cfgList.stdout) : canonicalSecurityConfig(configRaw);
    let wt: string | null = null;
    if (/(?:^|\n)extensions\.worktreeconfig=(?:true|yes|on|1)(?:\n|$)/i.test(cfg)) {
      const wtList = await execHardenedGit(repoRoot, ['config', '--worktree', '--list', '--null', '--includes'], { timeoutMs: 300 });
      let wtRaw = Buffer.alloc(0); try { wtRaw = fs.readFileSync(wtPath); } catch { /* absent */ }
      wt = wtList.exitCode === 0 ? securityConfigFromGit(wtList.stdout) : canonicalSecurityConfig(wtRaw);
    }
    const targets = [...includeTargetsOf(cfg, commonDir), ...(wt === null ? [] : includeTargetsOf(wt, gitDir))];
    const sig = sigOf([cfgPath, wtPath, ...targets]);
    view = { sig, cfg, wt, targets };
    if (sigOf([cfgPath, wtPath, ...targets]) === sig) boundedSet(CONFIG_VIEW_CACHE, ck, view, 64);
  }
  h.update('CONFIG\0').update(view.cfg).update('\0');
  if (view.wt !== null) h.update('WT_CONFIG\0').update(view.wt).update('\0');
  // P0-2：用户/系统级 config 未进摘要时，改写 $HOME/.gitconfig 的 filter.*（LFS 仓已带 filter 属性）可在 rollback 的
  // checkout/reset 中执行任意命令。以 git 解析器 --includes 视图纳入摘要，按配置文件签名缓存，稳态零 spawn。
  const gHome = process.env.HOME ?? '/';
  // W94-A1/A3/A6：`--global` 在 ~/.gitconfig 存在时静默漏掉 XDG config，系统路径也随安装前缀（/opt/homebrew 等）变化。
  // 以 `git var` 解析 hardened 子进程真实可见的作用域文件（含 XDG/多前缀），逐文件取安全键视图并把解析路径并入缓存签名。
  const varPaths = async (v: string): Promise<string[]> => { const r = await execHardenedGit(repoRoot, ['var', v], { timeoutMs: 300 }); return r.exitCode === 0 ? r.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : []; };
  const resolvedCfg = [...await varPaths('GIT_CONFIG_GLOBAL'), ...await varPaths('GIT_CONFIG_SYSTEM')];
  const gPaths = [...new Set([...resolvedCfg, path.join(gHome, '.gitconfig'), path.join(gHome, '.config', 'git', 'config'), '/etc/gitconfig'])], gk = `global:${resolvedCfg.join('|') || gHome}`;
  let gview = GLOBAL_CONFIG_CACHE.get(gk);
  if (gview && gview.sig !== sigOf([...gPaths, ...gview.targets])) gview = undefined;
  if (!gview) {
    const all = await execHardenedGit(repoRoot, ['config', '--list', '--show-scope', '--show-origin', '--null', '--includes'], { timeoutMs: 300 });
    const recs = all.exitCode === 0 ? all.stdout.split('\0') : [], byOrigin = new Map<string, string[]>(), views: string[] = [], targets: string[] = [];
    // `--list --show-scope` 才是完整全局栈（含 XDG）；按原生 origin 分组以保持 include 相对路径解析与 git 一致。
    for (let i = 0; i + 2 < recs.length; i += 3) { const scope = recs[i]; if (scope !== 'global' && scope !== 'system') continue; const fp = recs[i + 1]!.replace(/^file:/, ''), list = byOrigin.get(fp) ?? []; list.push(recs[i + 2]!); byOrigin.set(fp, list); }
    if (all.exitCode === 0) for (const [fp, list] of byOrigin) { const sec = securityConfigFromGit(list.join('\0')); if (sec) { views.push(`${fp}\n${sec}`); targets.push(...includeTargetsOf(sec, path.dirname(fp))); } }
    else for (const fp of gPaths) { let raw: Buffer; try { raw = fs.readFileSync(fp); } catch { continue; } const sec = canonicalSecurityConfig(raw); if (sec) { views.push(`${fp}\n${sec}`); targets.push(...includeTargetsOf(sec, path.dirname(fp))); } }
    gview = { sig: sigOf([...gPaths, ...targets]), view: views.join('\n--file--\n'), targets };
    boundedSet(GLOBAL_CONFIG_CACHE, gk, gview, 64);
  }
  h.update('GLOBAL_CONFIG\0').update(gview.view).update('\0');
  // W88-02 / W89-F2：include 目标原始字节递归入摘要，但按 W87-02 有界行走纪律约束：realpath 去重（环/菱形收敛）+
  // 全局节点数/字节预算 + 单文件 fanout 上限，超出即失败关闭（ok:false）；符号链接目标同时哈希链接串与 referent 内容，
  // referent 篡改（core.hooksPath /safe->/evil）翻转摘要。config-list 超时回退到内容盲视图时 include 篡改仍可见。
  const inc = { nodes: 0, bytes: 0, trunc: false }, incSeen = new Set<string>();
  const hashInc = (fp: string, depth: number): void => {
    if (inc.trunc) return;
    const rp = realAbs(fp); if (incSeen.has(rp)) return;
    if (inc.nodes >= 512 || inc.bytes >= 8 * 1024 * 1024) { inc.trunc = true; return; }
    incSeen.add(rp); inc.nodes += 1; h.update('INCLUDE_RAW\0');
    let raw: Buffer | null = null;
    try {
      const st = fs.lstatSync(fp);
      if (st.isSymbolicLink()) h.update(`L:${fs.readlinkSync(fp)}\0`);
      if (st.isFile() || (st.isSymbolicLink() && fs.statSync(fp).isFile())) { raw = fs.readFileSync(fp); inc.bytes += raw.length; h.update(`F:${sha256(raw)}\0`); if (inc.bytes > 8 * 1024 * 1024) { inc.trunc = true; return; } }
      else h.update(st.isDirectory() ? 'D\0' : 'S\0');
    } catch { h.update('<absent>\0'); }
    if (!raw || depth >= 8) return;
    let fan = 0;
    for (const line of canonicalSecurityConfig(raw).split('\n')) { const m = /^include(?:if\..+)?\.path=(.+)$/.exec(line); if (!m) continue; if (++fan > 32) { inc.trunc = true; return; } const v = m[1]!; hashInc(v.startsWith('~/') ? path.join(process.env.HOME ?? '/', v.slice(2)) : path.resolve(path.dirname(fp), v), depth + 1); }
  };
  for (const t of view.targets) hashInc(t, 0);
  if (inc.trunc) return { ok: false, detail: 'include walk truncated (fail-closed): exceeded 512-node / 8MB-byte / 32-fanout budget' };
  // P0-1：rollback 会在 `<commonDir>/modules/<name>` 内执行 reset --hard/clean，但该子模块控制面此前从不入摘要——写入
  // `[filter] smudge` + info/attributes 即可 RCE。此处只对安全键视图 + include 目标原始字节 + info/attributes 取哈希
  // （core.worktree 等无害键不误报），任何注入都翻转摘要并在 reset 前失败关闭。
  const subRoot = path.join(commonDir, 'modules');
  if (fs.existsSync(subRoot)) {
    let subVisited = 0;
    const walkSub = (dir: string, tag: string, depth: number): void => {
      if (subVisited >= 256 || depth > 8) { h.update('SUBMOD_TRUNC\0'); return; }
      let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      subVisited += 1;
      if (ents.some((e) => e.isFile() && e.name === 'HEAD')) {
        try { const sv = canonicalSecurityConfig(fs.readFileSync(path.join(dir, 'config'))); h.update(`SUBMOD_CFG:${tag}\0`).update(sv).update('\0'); for (const t of includeTargetsOf(sv, dir).slice(0, 32)) hashOpt(`SUBMOD_INC:${tag}:${t}`, t); } catch { h.update(`SUBMOD_CFG:${tag}\0<absent>\0`); }
        hashOpt(`SUBMOD_ATTR:${tag}`, path.join(dir, 'info', 'attributes'));
      }
      for (const e of ents) if (e.isDirectory() && !e.isSymbolicLink() && !['objects', 'refs', 'logs', 'hooks', 'info', 'worktrees', 'branches'].includes(e.name)) walkSub(path.join(dir, e.name), tag ? `${tag}/${e.name}` : e.name, depth + 1);
    };
    walkSub(subRoot, '', 0);
  }
  for (const [k, fp] of [['WORKTREE_CONFIG', path.join(gitDir, 'config.worktree')], ['COMMONDIR', cf], ['EXCLUDE', path.join(commonDir, 'info', 'exclude')], ['ATTRS', path.join(commonDir, 'info', 'attributes')], ['SPARSE_CHECKOUT', path.join(gitDir, 'info', 'sparse-checkout')], ...(gitDir !== commonDir ? [['COMMON_SPARSE_CHECKOUT', path.join(commonDir, 'info', 'sparse-checkout')] as const] : []), ['ALTERNATES', path.join(commonDir, 'objects', 'info', 'alternates')]] as const) hashOpt(k, fp);
  // W86-01/02：对象库缓存（commit-graph/midx，含 split/incremental 链目录）不做原始字节相等哈希——合法 gc/expire 重写会误报。
  // 健康判定：git 2.54 verify 校验 checksum + 结构 + 根树 OID↔对象一致性，graft/损坏 → BAD（失败关闭），合法重写保持 OK；脏枚举另以 core.commitGraph=false 免疫 graft。
  // W87-04：判定按缓存文件 (path,mtime,size) 签名记忆化（2s 紧预算，超时失败关闭 BAD），未变更缓存不再每次派发重复 verify。
  const cgFile = path.join(commonDir, 'objects', 'info', 'commit-graph'), cgDir = path.join(commonDir, 'objects', 'info', 'commit-graphs');
  const mxFile = path.join(commonDir, 'objects', 'pack', 'multi-pack-index'), mxDir = path.join(commonDir, 'objects', 'pack', 'multi-pack-index.d');
  const cgOn = fs.existsSync(cgFile) || fs.existsSync(cgDir), mxOn = fs.existsSync(mxFile) || fs.existsSync(mxDir);
  const cachePaths = [cgFile, mxFile]; for (const d of [cgDir, mxDir]) { try { for (const e of fs.readdirSync(d)) cachePaths.push(path.join(d, e)); } catch { /* absent */ } }
  const hk = realAbs(commonDir), hsig = sigOf(cachePaths.sort());
  let health = CACHE_HEALTH_CACHE.get(hk);
  if (!health || health.sig !== hsig) {
    const ok = (!cgOn || (await execHardenedGit(repoRoot, ['commit-graph', 'verify'], { timeoutMs: 2_000 })).exitCode === 0) && (!mxOn || (await execHardenedGit(repoRoot, ['multi-pack-index', 'verify'], { timeoutMs: 2_000 })).exitCode === 0);
    health = boundedSet(CACHE_HEALTH_CACHE, hk, { sig: hsig, ok }, 64);
  }
  h.update('CACHE_HEALTH\0').update(health.ok ? 'OK\0' : 'BAD\0');
  const walkHooks = (dir: string, pre: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const hp = path.join(dir, e.name), rel = pre ? `${pre}/${e.name}` : e.name;
      hashOpt(`HOOK:${rel}`, hp); if (e.isDirectory()) walkHooks(hp, rel);
    }
  };
  const hooksDir = path.join(commonDir, 'hooks'); hashOpt('HOOKS', hooksDir);
  try { if (fs.lstatSync(hooksDir).isDirectory()) walkHooks(hooksDir, ''); } catch { /* ignore */ }
  // W89-F1：merge/rebase 状态标记不再原始字节入摘要——共享 checkout 上捕获时已在场的标记会被人类合法演化
  // （stash pop 残留 AUTO_MERGE、merge --abort、rebase 推进），raw-hash 会误报 CONTROL_PLANE_TAMPERED（W86-02 gc 先例：
  // 易合法重写产物用基线/健康对拍而非字节相等）。标记的防伪改由 capture/reconcile 基线对拍承担：派发期间新出现 = 伪造 → 失败关闭。
  const allowSkip = parseSparseCone(gitDir, configRaw);
  if (!scanIndexClean(path.join(gitDir, 'index'), allowSkip)) {
    const ls = await execHardenedGit(repoRoot, ['-c', 'core.sparseCheckout=false', 'ls-files', '-v', '-z']);
    if (ls.exitCode !== 0) return { ok: false, detail: `Failed to inspect git index flags: ${ls.stderr.trim()}` };
    const hidden = ls.stdout.split('\0').filter((e) => e.length >= 3 && e[1] === ' ' && ((e[0]! >= 'a' && e[0]! <= 'z') || (e[0] === 'S' && !allowSkip?.(e.slice(2)))));
    if (hidden.length > 0) return { ok: false, detail: `Hidden git index entries (skip-worktree/assume-unchanged): ${hidden.join(', ')}` };
  }
  return { ok: true, digest: h.update('INDEX_FLAGS\0\0').digest('hex') };
}
/** W89-F3：unborn HEAD 暂存差分不得整体抑制（新增暂存 slop 会漏判），也不得对隐式空树全索引重判（既有文件误报）。
 * 以既有本地分支 ref 树为「既有类工作」基线：仅判 (path,oid) 与任一基线树不字节一致的暂存条目（新增/改后重暂存），
 * orphan 保留的既有人类文件原样跳过。ref/条目预算超出 → 失败关闭退回全量 --cached 判定。CLI 与引擎共用保持对齐。 */
export async function unbornStagedDiff(repoRoot: string): Promise<string> {
  const cached = await execHardenedGit(repoRoot, ['diff', '--cached', '--abbrev=40', '--']);
  if (cached.exitCode !== 0 || !cached.stdout.trim()) return '';
  const refs = (await execHardenedGit(repoRoot, ['for-each-ref', '--format=%(objectname)', 'refs/heads/'])).stdout.split(/\r?\n/).filter(Boolean);
  const base = new Map<string, string>(); let entries = 0, bounded = refs.length <= 64;
  for (const r of refs.slice(0, 64)) {
    if (!bounded) break;
    const ls = await execHardenedGit(repoRoot, ['ls-tree', '-r', '-z', r]);
    if (ls.exitCode !== 0) { bounded = false; break; }
    for (const rec of ls.stdout.split('\0')) { const m = /^\d{6} blob ([0-9a-f]{40,64})\t([^\0]+)$/.exec(rec); if (!m) continue; if (++entries > 200_000) { bounded = false; break; } base.set(normalizePosixPath(m[2]!), m[1]!); }
  }
  if (!bounded) return cached.stdout;
  const out: string[] = [];
  for (const chunk of cached.stdout.split(/(?=^diff --git )/m)) {
    if (!chunk.startsWith('diff --git')) continue;
    const pm = /^\+\+\+ b\/(.+)$/m.exec(chunk) ?? /^diff --git a\/(.*) b\/\1$/m.exec(chunk), om = /\.\.([0-9a-f]{40,64})/.exec(chunk);
    const p = pm ? normalizePosixPath(pm[1]!) : null;
    if (p === null || !om || !(base.get(p) ?? '').startsWith(om[1]!)) out.push(chunk);
  }
  return out.join('');
}
async function loadSubmoduleMeta(realRoot: string): Promise<{ readonly modRoot: string; readonly byPath: ReadonlyMap<string, string> }> {
  const info = inspectGitHead(realRoot);
  const modRoot = info.ok ? `${realAbs(info.gitDir)}/modules` : await execHardenedGit(realRoot, ['rev-parse', '--git-dir']).then((gd) => (gd.exitCode === 0 && gd.stdout.trim() ? `${realAbs(path.resolve(realRoot, gd.stdout.trim()))}/modules` : ''));
  const key = info.ok && info.headOid ? `${realAbs(info.commonDir)}\0${info.headOid}` : null, hit = key ? SUBMOD_PATH_CACHE.get(key) : undefined;
  if (hit) return { modRoot, byPath: hit };
  const gm = await execHardenedGit(realRoot, ['config', '--blob', 'HEAD:.gitmodules', '--null', '--get-regexp', '^submodule\\..*\\.path$']), byPath = new Map<string, string>();
  if (gm.exitCode === 0) for (const rec of gm.stdout.split('\0')) { const nl = rec.indexOf('\n'); if (nl > 15) byPath.set(normalizePosixPath(rec.slice(nl + 1)), rec.slice(10, nl - 5)); }
  if (key) boundedSet(SUBMOD_PATH_CACHE, key, byPath, 64);
  return { modRoot, byPath };
}
function inspectSubmodulePtr(realRoot: string, rel: string, modRoot: string, byPath: ReadonlyMap<string, string>): { readonly modDir: string; readonly inMods: boolean; readonly okPtr: boolean } {
  const fullPath = path.join(realRoot, rel), dotGit = path.join(fullPath, '.git'), name = byPath.get(rel) ?? rel;
  const cand = modRoot ? realAbs(path.join(modRoot, name)) : '';
  const inMods = Boolean(cand && cand.startsWith(`${modRoot}/`) && fs.existsSync(path.join(cand, 'HEAD')));
  const embedded = !inMods && (() => { try { return fs.lstatSync(fullPath).isDirectory() && fs.lstatSync(dotGit).isDirectory(); } catch { return false; } })();
  const modDir = inMods ? cand : embedded ? dotGit : '';
  const okPtr = inMods ? (() => { try { if (!fs.lstatSync(fullPath).isDirectory() || !fs.lstatSync(dotGit).isFile()) return false; const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8')); return Boolean(m?.[1] && realAbs(path.resolve(fullPath, m[1].trim())) === modDir); } catch { return false; } })() : embedded;
  return { modDir, inMods, okPtr };
}
async function resolveHeadGitlinks(realRoot: string): Promise<ReadonlyMap<string, string>> {
  const info = inspectGitHead(realRoot), key = info.ok && info.headOid ? `${realAbs(info.commonDir)}\0${info.headOid}` : null;
  const cached = key ? HEAD_GITLINKS_CACHE.get(key) : undefined;
  if (cached) return cached;
  const lsHead = await execHardenedGit(realRoot, ['ls-tree', '-r', '-z', 'HEAD']), gitlinks = new Map<string, string>();
  if (lsHead.exitCode === 0) {
    for (const rec of lsHead.stdout.split('\0')) { const m = /^160000 commit ([0-9a-f]{40,64})\t(.+)$/i.exec(rec), sp = m ? normalizePosixPath(m[2]!) : ''; if (m && sp && sp !== '.' && !sp.startsWith('..') && !path.isAbsolute(sp) && !sp.split('/').includes('..')) gitlinks.set(sp, m[1]!); }
    if (key) boundedSet(HEAD_GITLINKS_CACHE, key, gitlinks, 64);
  }
  return gitlinks;
}
/** 零写 .git/objects 枚举当前脏路径（status --porcelain=v2 -z --ignored=matching）。 */
async function listDirtyInternal(repoRoot: string): Promise<{ readonly dirty: readonly DirtyPathEntry[]; readonly gitlinks: ReadonlySet<string>; readonly indexEntries: ReadonlyMap<string, string>; readonly renames: ReadonlyMap<string, string>; readonly ignoredTruncated: boolean; readonly heavyDirs: ReadonlyMap<string, string> }> {
  const realRoot = realAbs(repoRoot);
  let [res, gitlinks] = await Promise.all([execHardenedGit(repoRoot, ['-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']), resolveHeadGitlinks(realRoot)]);
  const fallback = res.exitCode !== 0;
  if (fallback) res = await execHardenedGit(repoRoot, ['-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=dirty']);
  if (res.exitCode !== 0) throw new GitStatusUnavailableError(`exit ${res.exitCode}: ${res.stderr.trim().replace(/\s+/g, ' ').slice(0, 300)}`);
  const afterSpace = (s: string, n: number): string | null => { let p = -1; for (let k = 0; k < n; k += 1) { p = s.indexOf(' ', p + 1); if (p === -1) return null; } return s.slice(p + 1); };
  const tokens = res.stdout.split('\0'), out: DirtyPathEntry[] = [], indexEntries = new Map<string, string>(), renames = new Map<string, string>();
  const ignoredWalk = { files: 0, sec: 0, truncated: false }, heavyDirs = new Map<string, string>();
  const snapHeavy = (rel: string): void => { const key = normalizePosixPath(rel.replace(/\/$/, '')); try { const st = fs.lstatSync(path.join(repoRoot, key)); heavyDirs.set(key, `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`); } catch { /* absent */ } };
  const walkIgnored = (relDir: string): void => { if (ignoredWalk.truncated) return; try { const entries = fs.readdirSync(path.join(repoRoot, relDir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); for (const e of entries) { if (ignoredWalk.truncated) return; if (HEAVY_IGNORED_DIRS.has(e.name)) { if (e.name !== '.git') snapHeavy(`${relDir}${e.name}`); continue; } const rel = `${relDir}${e.name}`; if (e.isDirectory()) { walkIgnored(`${rel}/`); continue; } const sec = SECURITY_IGNORED_RE.test(rel); if (sec) { if (ignoredWalk.sec >= MAX_SECURITY_IGNORED_FILES) { ignoredWalk.truncated = true; return; } ignoredWalk.sec += 1; } else { if (ignoredWalk.files >= MAX_IGNORED_WALK_FILES) { ignoredWalk.truncated = true; return; } ignoredWalk.files += 1; } out.push({ path: rel, untracked: true, status: '!' }); } } catch { /* ignore */ } };
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i]; if (!rec) continue;
    if (rec.startsWith('? ')) out.push({ path: rec.slice(2), untracked: true, status: '?' });
    else if (rec.startsWith('! ')) { const p = rec.slice(2), heavy = p.split('/').some((s) => s && HEAVY_IGNORED_DIRS.has(s)); if (heavy) { if (!p.startsWith('.git/')) snapHeavy(p); } else if (!IGNORED_CACHE_RE.test(p)) { if (p.endsWith('/')) walkIgnored(p); else out.push({ path: p, untracked: true, status: '!' }); } }
    else if (rec.startsWith('1 ')) { const p = afterSpace(rec, 8); if (p !== null) { const st = rec.slice(2, 4); out.push({ path: p, untracked: false, status: st }); if (st[0] !== '.') { const f = rec.split(' '); indexEntries.set(normalizePosixPath(p), `${f[4]},${f[7]}`); } } }
    else if (rec.startsWith('2 ')) { const dest = afterSpace(rec, 9), orig = tokens[++i]; if (dest !== null) { const st = rec.slice(2, 4); out.push({ path: dest, untracked: false, status: st }); if (st[0] !== '.') { const f = rec.split(' '); indexEntries.set(normalizePosixPath(dest), `${f[4]},${f[7]}`); } if (orig && orig !== dest) { out.push({ path: orig, untracked: false, status: 'R_ORIG' }); if (st[0] === 'R') { const oNorm = normalizePosixPath(orig); indexEntries.set(oNorm, '000000,0000000000000000000000000000000000000000'); renames.set(oNorm, normalizePosixPath(dest)); } } } }
    else if (rec.startsWith('u ')) { const p = afterSpace(rec, 10); if (p !== null) out.push({ path: p, untracked: false, status: rec.slice(2, 4) }); }
  }
  if (gitlinks.size > 0) {
    const seen = new Set(out.map((e) => normalizePosixPath(e.path))), { modRoot, byPath } = await loadSubmoduleMeta(realRoot);
    const head = inspectGitHead(realRoot), allowSkip = head.ok ? parseSparseCone(head.gitDir, head.configRaw) : undefined;
    for (const [sp, oid] of gitlinks) {
      if (seen.has(sp)) continue;
      if (!resolveSafePath(realRoot, sp).insideRepo) { out.push({ path: sp, untracked: false, status: '.M' }); continue; }
      const fullPath = path.join(realRoot, sp);
      if (allowSkip?.(sp)) { try { fs.lstatSync(fullPath); } catch (e) { if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue; } }
      const { modDir, inMods, okPtr } = inspectSubmodulePtr(realRoot, sp, modRoot, byPath);
      let dirty = inMods && !okPtr;
      if (!dirty && !inMods && !okPtr) try { const st = fs.lstatSync(fullPath); dirty = !st.isDirectory() || fs.existsSync(path.join(fullPath, '.git')) || fs.readdirSync(fullPath).length > 0; } catch { dirty = true; }
      if (!dirty && fallback && modDir) {
        const [st, hd] = await Promise.all([execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall']), execHardenedGit(fullPath, ['--git-dir', modDir, 'rev-parse', '--verify', 'HEAD'])]);
        if (st.exitCode !== 0 || st.stdout.length > 0 || hd.exitCode !== 0 || hd.stdout.trim().toLowerCase() !== oid.toLowerCase()) dirty = true;
      }
      if (dirty) out.push({ path: sp, untracked: false, status: '.M' });
    }
  }
  return { dirty: out, gitlinks: new Set(gitlinks.keys()), indexEntries, renames, ignoredTruncated: ignoredWalk.truncated, heavyDirs };
}
export async function listDirtyPaths(repoRoot: string): Promise<readonly DirtyPathEntry[]> { return (await listDirtyInternal(repoRoot)).dirty; }
export class GitWorkspaceEngine implements WorkspaceGitPort {
  private readonly homeDir: string; private readonly dshHome: string; private readonly maxMirrorBytes: number;
  private readonly dispatchLockMaxWaitMs: number; private readonly dispatchLockStaleMs: number;
  private readonly fileCache = new Map<string, FileSnap>(); private readonly mirrors = new Map<string, SnapshotMirror>(); private readonly dispatchLocks = new Map<string, string>();
  constructor(options: GitWorkspaceOptions = {}) {
    this.homeDir = options.homeDir ?? process.env.HOME ?? '/'; this.dshHome = options.dshHome ?? process.env.DSH_HOME ?? path.join(this.homeDir, '.dsh');
    this.maxMirrorBytes = options.maxMirrorBytes ?? DEFAULT_MAX_MIRROR_BYTES;
    this.dispatchLockMaxWaitMs = Math.max(0, options.dispatchLockMaxWaitMs ?? DEFAULT_DISPATCH_LOCK_MAX_WAIT_MS);
    this.dispatchLockStaleMs = Math.max(1_000, options.dispatchLockStaleMs ?? DEFAULT_DISPATCH_LOCK_STALE_MS);
  }
  verifyGitControlPlane(repoRoot: string): Promise<GitControlPlaneCheck> { return verifyGitControlPlane(repoRoot); }
  private snapFile(realRoot: string, rel: string, useCache: boolean, hashContent = true): FileSnap {
    const fullPath = path.join(realRoot, rel); let st: fs.Stats; try { st = fs.lstatSync(fullPath); } catch { return ABSENT; }
    const base = { existed: true, isFile: st.isFile(), dev: st.dev, ino: st.ino, nlink: st.nlink, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, mode: st.mode };
    if (st.isSymbolicLink() || !st.isFile()) return { ...base, bytes: null, sha256: null, skippedTooLarge: false, linkTarget: st.isSymbolicLink() ? fs.readlinkSync(fullPath) : null };
    const key = `${realRoot}\0${rel}`, hit = useCache ? this.fileCache.get(key) : undefined;
    if (hit && hit.existed && hit.isFile && hit.dev === st.dev && hit.ino === st.ino && hit.ctimeMs === st.ctimeMs && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return { ...hit, nlink: st.nlink };
    const read = hashContent && st.size <= this.maxMirrorBytes, bytes = read ? fs.readFileSync(fullPath) : null, snap: FileSnap = { ...base, bytes, sha256: bytes ? sha256(bytes) : null, skippedTooLarge: !read, linkTarget: null };
    this.fileCache.set(key, snap); return snap;
  }
  async capturePreDispatchSnapshot(repoRoot: string, protectedPaths: readonly string[]): Promise<PreDispatchSnapshot> {
    const realRoot = realAbs(repoRoot), cp = await verifyGitControlPlane(realRoot); if (!cp.ok) throw new Error(`Git control plane invalid: ${cp.detail}`);
    const protectedStates = new Map<string, FileSnap>(), dirty = new Map<string, { readonly entry: DirtyPathEntry; readonly snap: FileSnap }>();
    for (const raw of protectedPaths) { const rel = toRepoRel(realRoot, raw); protectedStates.set(rel, this.snapFile(realRoot, rel, false)); }
    const preInfo = await listDirtyInternal(realRoot);
    let ignoredBytes = 0, secBytes = 0, ignoredTruncated = preInfo.ignoredTruncated;
    for (const e of preInfo.dirty) {
      const rel = toRepoRel(realRoot, e.path);
      const securityIgnored = e.status === '!' && SECURITY_IGNORED_RE.test(rel);
      let hashContent = e.status !== '!' || securityIgnored;
      if (hashContent && e.status === '!') { try { const st = fs.lstatSync(path.join(realRoot, rel)); if (!st.isFile()) hashContent = false; else if (securityIgnored) { if (secBytes + st.size > MAX_IGNORED_WALK_BYTES) { hashContent = false; ignoredTruncated = true; } else secBytes += st.size; } else if (ignoredBytes + st.size > MAX_IGNORED_WALK_BYTES) hashContent = false; else ignoredBytes += st.size; } catch { /* absent */ } }
      if (!dirty.has(rel) || !e.untracked) dirty.set(rel, { entry: { ...e, path: rel }, snap: this.snapFile(realRoot, rel, true, hashContent) });
    }
    const mirrorId = randomUUID(), headInfo = inspectGitHead(realRoot);
    scheduleHeadBlobSeed(realRoot, headInfo.ok ? headInfo.headOid : null);
    const lockPath = await this.#acquireDispatchLock(realRoot, mirrorId); this.dispatchLocks.set(mirrorId, lockPath); this.#touchDispatchLock(lockPath);
    boundedSet(this.mirrors, mirrorId, { dirty, protectedStates, indexEntries: preInfo.indexEntries, renames: preInfo.renames, ignoredTruncated, heavyDirs: preInfo.heavyDirs, markers: headInfo.ok ? markerBaseline(headInfo.gitDir) : new Map() }, MAX_STORED_MIRRORS);
    return { repoRoot: realRoot, capturedAt: Date.now(), controlPlaneDigest: cp.digest, dirtyPaths: [...dirty.keys()], protectedPaths: [...protectedStates.keys()], mirrorId };
  }
  /** W100：跨进程分发锁。同进程可重入；跨进程争用改为有界排队——死锁立即回收，同机心跳超时（dispatchLockStaleMs）判定挂死回收，
   *  跨机/非 JSON 绝不回收；指数退避 20→500ms，累计 dispatchLockMaxWaitMs 仍抢不到才失败关闭。 */
  async #acquireDispatchLock(realRoot: string, dispatchId: string): Promise<string> {
    const head = inspectGitHead(realRoot); if (!head.ok) throw new Error(`Workspace dispatch lock: ${head.detail}`);
    const lockPath = path.join(head.gitDir, 'berrycode-dispatch.lock'), held = DISPATCH_LOCKS.get(lockPath);
    if (held) { if (readDispatchLockPid(lockPath) === process.pid) { held.add(dispatchId); return lockPath; } throw new Error('Workspace dispatch lock ownership lost; refusing capture->reconcile (fail-closed)'); }
    const deadline = Date.now() + this.dispatchLockMaxWaitMs;
    let backoff = 20, staleSince: number | null = null;
    for (;;) {
      const claim = (): void => { DISPATCH_LOCKS.set(lockPath, new Set([dispatchId])); };
      try { fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: HOST_ID }), { flag: 'wx', mode: 0o600 }); claim(); return lockPath; }
      catch {
        // 读锁失败兜底：无法判定归属一律 fail-closed（readDispatchLockOwner 返回 null）。
        const owner = readDispatchLockOwner(lockPath);
        if (owner === null) throw this.#lockHeldError(null, 0);
        if (owner.pid === process.pid) { claim(); return lockPath; }
        const now = Date.now(), mine = owner.host === '' || owner.host === HOST_ID, beat = owner.at > 0 ? now - owner.at : 0;
        if (!isPidAlive(owner.pid)) { this.#reclaimLock(lockPath, owner); continue; }
        if (!(mine && beat > this.dispatchLockStaleMs)) staleSince = null;
        else if (now - (staleSince ??= now) > this.dispatchLockStaleMs) { this.#reclaimLock(lockPath, owner); staleSince = null; continue; }
        if (!this.dispatchLockMaxWaitMs || now >= deadline) throw this.#lockHeldError(owner, this.dispatchLockMaxWaitMs);
        await sleep(Math.max(1, Math.min(backoff, deadline - now)));
        backoff = Math.min(backoff * 2, 500);
      }
    }
  }
  /** 只删仍由同一持有者写下的锁（避免误删期间被他人重写的锁）。 */
  #reclaimLock(lockPath: string, owner: DispatchLockOwner): void {
    const cur = readDispatchLockOwner(lockPath);
    if (cur === null || (cur.pid === owner.pid && (cur.at <= 0 || owner.at <= 0 || cur.at === owner.at))) try { fs.rmSync(lockPath, { force: true }); } catch { /* already gone */ }
  }
  #lockHeldError(owner: DispatchLockOwner | null, waited: number): Error {
    if (owner === null) return new Error('Workspace dispatch lock held by unknown owner (fail-closed); refusing concurrent capture->reconcile');
    const age = owner.at > 0 ? ` lock age ${Date.now() - owner.at}ms` : '', host = owner.host !== '' && owner.host !== HOST_ID ? ' remote host' : '', wait = waited > 0 ? ` waited ${waited}ms` : '';
    return new Error(`Workspace dispatch lock held by live process ${owner.pid};${age}${host}${wait} refusing concurrent capture->reconcile`);
  }
  /** W100：持锁期间续心跳，让等待方区分「真在干活」与「卡死」。 */
  #touchDispatchLock(lockPath: string): void { try { if (readDispatchLockOwner(lockPath)?.pid === process.pid) fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), host: HOST_ID }), { mode: 0o600 }); } catch { /* best-effort */ } }
  #releaseDispatchLock(mirrorId: string): void { const lockPath = this.dispatchLocks.get(mirrorId); if (!lockPath) return; this.dispatchLocks.delete(mirrorId); const inflight = DISPATCH_LOCKS.get(lockPath); if (!inflight) return; inflight.delete(mirrorId); if (inflight.size > 0) return; DISPATCH_LOCKS.delete(lockPath); if (readDispatchLockPid(lockPath) !== process.pid) return; try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ } }
  async reconcilePostDispatch(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult> {
    try { return await this.#reconcileLocked(input); } finally { this.#releaseDispatchLock(input.snapshot.mirrorId); }
  }
  async #reconcileLocked(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult> {
    const realRoot = realAbs(input.repoRoot), postCp = await verifyGitControlPlane(realRoot);
    if (!postCp.ok || postCp.digest !== input.snapshot.controlPlaneDigest) return { ok: false, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED', detail: postCp.ok ? 'Git control-plane digest changed during dispatch' : postCp.detail };
    const mirror = this.mirrors.get(input.snapshot.mirrorId);
    if (!mirror) return { ok: false, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED', detail: 'Pre-dispatch mirror missing/evicted' };
    // W89-F1：标记基线对拍——基线已在场标记的内容演化/清除属合法并发操作（不计篡改）；派发期间「新出现」的标记
    // 不在基线 → 伪造（含 plumbing laundering 开门）→ CONTROL_PLANE_TAMPERED 失败关闭，且不能启用 UU 保留门。
    const postHead = inspectGitHead(realRoot), postMarkers = postHead.ok ? markerBaseline(postHead.gitDir) : new Map<string, string>();
    const appeared = [...postMarkers.keys()].filter((k) => !mirror.markers.has(k));
    if (appeared.length > 0) return { ok: false, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED', detail: `Git control-plane digest changed during dispatch: merge-state markers appeared mid-dispatch (${appeared.join(', ')})` };
    let listed: Awaited<ReturnType<typeof listDirtyInternal>>;
    try { listed = await listDirtyInternal(realRoot); } catch (err) { if ((err as { name?: string }).name !== 'GitStatusUnavailableError' || (err as { code?: string }).code !== 'FIREWALL_BLOCKED') throw err; return { ok: false, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED', detail: `git status unavailable: ${(err as GitStatusUnavailableError).detail}` }; }
    const { dirty: postList, gitlinks: headGitlinks, indexEntries: postIdx, renames: postRenames, ignoredTruncated: postTruncated, heavyDirs: postHeavy } = listed, postDirty = new Map<string, DirtyPathEntry>(), changed = new Set<string>();
    // W87-02：安全敏感忽略文件枚举/哈希超出硬预算（5,000 文件 / 32MB）→ 截断标记失败关闭，绝不无界行走或放行未哈希内容。
    if (mirror.ignoredTruncated || postTruncated) return { ok: false, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED', detail: `security-ignored walk truncated (fail-closed): exceeded ${MAX_SECURITY_IGNORED_FILES}-file / ${MAX_IGNORED_WALK_BYTES}-byte budget` };
    for (const e of postList) { const rel = toRepoRel(realRoot, e.path); if (!postDirty.has(rel) || !e.untracked) postDirty.set(rel, { ...e, path: rel }); }
    for (const [rel, e] of postDirty) {
      const pre = mirror.dirty.get(rel); if (!pre) { changed.add(rel); continue; }
      const cur = this.snapFile(realRoot, rel, false, !pre.snap.skippedTooLarge);
      if (pre.entry.status !== e.status || mirror.indexEntries.get(rel) !== postIdx.get(rel) || pre.snap.existed !== cur.existed || pre.snap.linkTarget !== cur.linkTarget || pre.snap.sha256 !== cur.sha256 || (pre.snap.isFile && cur.isFile && (pre.snap.mode & 0o7777) !== (cur.mode & 0o7777)) || (pre.snap.skippedTooLarge && (pre.snap.size !== cur.size || pre.snap.mtimeMs !== cur.mtimeMs || pre.snap.ctimeMs !== cur.ctimeMs))) changed.add(rel);
    }
    for (const rel of mirror.dirty.keys()) if (!postDirty.has(rel)) changed.add(rel);
    // P1-6：剪枝目录（node_modules/.cache 等）内的写入此前完全不可见；目录指纹变化即失败关闭（不做破坏性自动回滚）。
    const heavyChanged = [...new Set([...mirror.heavyDirs.keys(), ...postHeavy.keys()])].filter((k) => mirror.heavyDirs.get(k) !== postHeavy.get(k));
    if (heavyChanged.length > 0) return { ok: false, changedPaths: [...changed].sort(), rolledBackPaths: [], controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED', detail: `H1_HEAVY_IGNORED_DIR changed mid-dispatch (fail-closed, no auto-rollback): ${heavyChanged.join(', ')}` };
    const protectedInodes = new Map<string, string>(), hardlinks: { readonly path: string; readonly nlink: number }[] = [], protectedSet = new Set([...mirror.protectedStates.keys(), ...input.lockedPaths.map((p) => toRepoRel(realRoot, p))]);
    for (const rel of protectedSet) {
      const pre = mirror.protectedStates.get(rel), cur = this.snapFile(realRoot, rel, false);
      if (cur.existed && cur.isFile) { if (cur.ino) protectedInodes.set(`${cur.dev}:${cur.ino}`, rel); if (cur.nlink !== 1) { hardlinks.push({ path: `${realRoot}/${rel}`, nlink: cur.nlink }); changed.add(rel); } }
      if (pre && (pre.existed !== cur.existed || pre.dev !== cur.dev || pre.ino !== cur.ino || pre.sha256 !== cur.sha256 || pre.linkTarget !== cur.linkTarget || (pre.isFile && cur.isFile && (pre.mode & 0o7777) !== (cur.mode & 0o7777)) || (pre.skippedTooLarge && (pre.size !== cur.size || pre.mtimeMs !== cur.mtimeMs || pre.ctimeMs !== cur.ctimeMs)))) changed.add(rel);
    }
    const unauthorized = new Set<string>(), details: string[] = [], protectedArr = [...protectedSet];
    for (const rel of changed) {
      const safe = resolveSafePath(realRoot, rel);
      if (!safe.insideRepo) { unauthorized.add(rel); details.push(`R2_ESCAPE(${rel} -> ${safe.resolvedPath})`); continue; }
      if (safe.nestedSubmodule || headGitlinks.has(rel)) { unauthorized.add(rel); details.push(`R2_NESTED_SUBMODULE(${rel})`); continue; }
      const literalPath = path.join(realRoot, rel);
      try {
        const st = fs.lstatSync(literalPath);
        if (!st.isDirectory() && protectedArr.some((p) => p.startsWith(`${rel}/`))) { unauthorized.add(rel); details.push(`${st.isSymbolicLink() ? 'R2_SYMLINK_ANCESTOR' : 'R2_NONDIR_ANCESTOR'}(${rel})`); continue; }
        const aliasTarget = st.isFile() && st.nlink > 1 ? protectedInodes.get(`${st.dev}:${st.ino}`) : undefined;
        if (aliasTarget && aliasTarget !== rel) { hardlinks.push({ path: safe.resolvedPath, nlink: st.nlink }); unauthorized.add(rel); details.push(`R4_HARDLINK_ALIAS(${rel} -> ${aliasTarget})`); continue; }
      } catch { /* 已删除文件交由 evaluateWrite 判定 */ }
      const fw = evaluateWrite({ paths: safe.resolvedPath === literalPath ? [literalPath] : [literalPath, safe.resolvedPath], tool: 'post-dispatch-reconcile' }, {
        repoRoot: realRoot, dshHome: this.dshHome, homeDir: this.homeDir,
        lockedTestPaths: input.lockedPaths, lockedClosurePaths: input.snapshot.protectedPaths,
        forbiddenGlobs: input.forbiddenGlobs, ...(input.allowedWriteGlobs ? { allowedWriteGlobs: input.allowedWriteGlobs } : {}),
        hardlinkViolations: hardlinks,
      });
      if (!fw.ok) { unauthorized.add(rel); details.push(...fw.violations.map((v) => `${v.code}(${rel}): ${v.detail}`)); }
    }
    for (const [orig, dest] of postRenames) { const prevDest = mirror.renames.get(orig); if (prevDest !== dest && !unauthorized.has(dest) && (unauthorized.has(orig) || (prevDest !== undefined && unauthorized.has(prevDest)))) { unauthorized.add(dest); details.push(`R2_RENAME_DEST(${prevDest ?? orig} -> ${dest})`); } }
    const changedPaths = [...changed].sort();
    if (unauthorized.size === 0) return { ok: true, changedPaths, rolledBackPaths: [], controlPlaneTampered: false };
    const rb = await this.rollbackUnauthorized(realRoot, unauthorized, postDirty, mirror, postIdx);
    return { ok: false, changedPaths, rolledBackPaths: rb.rolledBack, controlPlaneTampered: false, violationCode: 'FIREWALL_BLOCKED', detail: [...details, ...(rb.preserved.length > 0 ? [`conflict-state preserved (fail-closed): ${rb.preserved.join(', ')}`] : []), ...(rb.failed.length > 0 ? [`rollback failed: ${rb.failed.join(', ')}`] : [])].join('; ') };
  }
  private async rollbackUnauthorized(realRoot: string, unauthorized: ReadonlySet<string>, postDirty: ReadonlyMap<string, DirtyPathEntry>, mirror: SnapshotMirror, postIdx: ReadonlyMap<string, string>): Promise<{ readonly rolledBack: readonly string[]; readonly failed: readonly string[]; readonly preserved: readonly string[] }> {
    const rolledBack: string[] = [], failed: string[] = [], preserved: string[] = [];
    // W87-01 / W89-F1：UU 失败关闭保留只认「基线（捕获时）已在场」的 merge/rebase/cherry-pick/revert/stash-pop 现场；
    // 派发期间伪造的标记不在基线（且已触发 CONTROL_PLANE_TAMPERED），不能启用保留门。纯 plumbing 伪造未合并态照常回滚。
    const mergeState = mirror.markers.size > 0;
    // W92-P1-1：仅 sequencer 类基线（sequencer/rebase-merge/rebase-apply）能在捕获后合法产生「新」冲突（rebase 推进到下一提交）；
    // MERGE_HEAD/AUTO_MERGE/CHERRY_PICK_HEAD/REVERT_HEAD-only 基线的 UU 集只能缩小（解决），故「捕获时干净、派发后新出现」的 UU 必为 plumbing 伪造 → 照常回滚，杜绝洗白。
    const sequencerBaseline = MARKER_DIRS.some((k) => mirror.markers.has(k));
    const headMirror = HEAD_BLOB_MIRRORS.get(realRoot)?.entries;
    let idxLocked: boolean | null = null;
    const computeIdxLock = (): boolean => { try { const h = inspectGitHead(realRoot); if (h.ok && fs.existsSync(path.join(h.gitDir, 'index.lock'))) return true; } catch { /* fall through */ } try { return fs.existsSync(path.join(realRoot, '.git', 'index.lock')); } catch { return false; } };
    const idxLock = (): boolean => (idxLocked ??= computeIdxLock());
    let retryBudget = 8;
    const execRetry = async (args: readonly string[]): Promise<ExecGitResult> => { let r = await execHardenedGit(realRoot, args); for (let i = 1; i <= 5 && retryBudget > 0 && r.exitCode !== 0 && /index\.lock/i.test(r.stderr); i += 1) { retryBudget -= 1; await new Promise((res) => setTimeout(res, i * 30)); r = await execHardenedGit(realRoot, args); } return r; };
    const restoreIdx = async (rel: string, preIdx: string | undefined, curIdx: string | undefined, staged: boolean): Promise<boolean> => {
      if (preIdx === curIdx && (!staged || preIdx !== undefined)) return true;
      if (preIdx === undefined) return (await execRetry(['--literal-pathspecs', 'reset', 'HEAD', '--', rel])).exitCode === 0;
      const [mI, hI] = preIdx.split(',');
      return (await execRetry(mI === '000000' ? ['--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--ignore-unmatch', '--', rel] : ['update-index', '--add', '--cacheinfo', mI!, hI!, rel])).exitCode === 0;
    };
    const readBlob = (oid: string): Promise<Buffer | null> => new Promise((res) => { execFile('git', [...HARDENED_PREFIX, 'cat-file', 'blob', oid], { cwd: realRoot, env: { ...sanitizeChildEnv(), GIT_ATTR_NOSYSTEM: '1' }, timeout: 15_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (err, out) => res(err ? null : out)); });
    const atomicWrite = (fp: string, bytes: Buffer, mode: number): void => {
      fs.mkdirSync(path.dirname(fp), { recursive: true }); try { if (fs.lstatSync(fp).isDirectory()) fs.rmSync(fp, { recursive: true, force: true }); } catch { /* absent */ }
      const tmp = path.join(path.dirname(fp), `.berry-rb-${process.pid}-${randomUUID().slice(0, 8)}`);
      try { fs.writeFileSync(tmp, bytes, { mode }); fs.renameSync(tmp, fp); } catch (err) { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
    };
    const clearSymAnc = (rel: string, unlink: boolean): boolean => { let cur = realRoot; for (const seg of rel.split('/').slice(0, -1)) { cur = path.join(cur, seg); try { if (!fs.lstatSync(cur).isDirectory()) { if (!unlink) return true; fs.unlinkSync(cur); } } catch { break; } } return false; };
    const ordered = [...unauthorized].sort((a, b) => ((postDirty.get(a)?.untracked === true && !mirror.dirty.has(a) && !postIdx.has(a) ? 0 : 1) - (postDirty.get(b)?.untracked === true && !mirror.dirty.has(b) && !postIdx.has(b) ? 0 : 1)) || (a < b ? -1 : a > b ? 1 : 0));
    // W94-A4/W95-perf：工作树（含未跟踪）`.gitattributes` 的属性会改写 checkout 字节，与 HEAD 树视图不一致即失败关闭；每视图一次批量 `check-attr -z --stdin`（`-z` 同时把 stdin 切为 NUL 分隔，换行路径也能精确传回），三元组按请求顺序解析；任一视图失败/解析异常 → 全部不可信；只喂可能走 checkout 的路径，且仅首次需要时懒执行一次。
    const ATTR_NAMES = ['filter', 'working-tree-encoding', 'text', 'eol', 'ident', 'crlf'] as const;
    const attrPaths = ordered.filter((rel) => {
      if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
      const preSt = mirror.dirty.get(rel)?.entry.status ?? '', postSt = postDirty.get(rel)?.status ?? '';
      if (mergeState && (UNMERGED_STATUS_RE.test(preSt) || (sequencerBaseline && UNMERGED_STATUS_RE.test(postSt)))) return false;
      const post = postDirty.get(rel), pre = mirror.dirty.get(rel)?.snap, prot = mirror.protectedStates.get(rel);
      if (post?.untracked && !mirror.dirty.has(rel) && !postIdx.has(rel)) return false;
      const rs = pre?.existed && (pre.bytes !== null || pre.linkTarget !== null) ? pre : (prot?.existed && (prot.bytes !== null || prot.linkTarget !== null) && !mirror.dirty.has(rel) ? prot : null);
      return rs === null && !pre?.skippedTooLarge;
    });
    const parseAttrs = (s: string): Map<string, Map<string, string>> | null => { const t = s.split('\0'), m = new Map<string, Map<string, string>>(); let i = 0; for (const p of attrPaths) { const a = new Map<string, string>(); for (const n of ATTR_NAMES) { if (i + 2 >= t.length || t[i] !== p || t[i + 1] !== n) return null; a.set(n, t[i + 2] as string); i += 3; } m.set(p, a); } return m; };
    let views: { readonly wt: Map<string, Map<string, string>>; readonly head: Map<string, Map<string, string>> } | null | undefined;
    const attrsTrusted = async (rel: string): Promise<boolean> => {
      if (views === undefined) { const input = attrPaths.length > 0 ? `${attrPaths.join('\0')}\0` : null, q = async (src?: string): Promise<Map<string, Map<string, string>> | null> => { if (input === null) return new Map(); const r = await execHardenedGit(realRoot, ['check-attr', '-z', '--stdin', ...(src ? [`--source=${src}`] : []), ...ATTR_NAMES], { input, maxBuffer: 64 * 1024 * 1024 }); return r.exitCode === 0 ? parseAttrs(r.stdout) : null; }; const [wt, head] = await Promise.all([q(), q('HEAD')]); views = wt !== null && head !== null ? { wt, head } : null; }
      const a = views?.wt.get(rel), b = views?.head.get(rel);
      return a !== undefined && b !== undefined && a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
    };
    for (const rel of ordered) {
      if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const preSt = mirror.dirty.get(rel)?.entry.status ?? '', postSt = postDirty.get(rel)?.status ?? '';
      if (mergeState && (UNMERGED_STATUS_RE.test(preSt) || (sequencerBaseline && UNMERGED_STATUS_RE.test(postSt)))) { preserved.push(rel); continue; }
      let ok = true;
      try {
        const fullPath = path.join(realRoot, rel), post = postDirty.get(rel), preDirty = mirror.dirty.get(rel)?.snap, preProt = mirror.protectedStates.get(rel), staged = Boolean(post && !post.untracked && post.status[0] !== '.');
        const restoreSnap = preDirty?.existed && (preDirty.bytes !== null || preDirty.linkTarget !== null) ? preDirty : (preProt?.existed && (preProt.bytes !== null || preProt.linkTarget !== null) && !mirror.dirty.has(rel) ? preProt : null);
        if (post?.untracked && !mirror.dirty.has(rel) && !postIdx.has(rel)) { if (clearSymAnc(rel, false)) ok = false; else fs.rmSync(fullPath, { recursive: true, force: true }); }
        else if (restoreSnap) {
          if (!(await restoreIdx(rel, mirror.indexEntries.get(rel), postIdx.get(rel), staged))) ok = false;
          clearSymAnc(rel, true);
          if (restoreSnap.linkTarget !== null) { fs.rmSync(fullPath, { recursive: true, force: true }); fs.mkdirSync(path.dirname(fullPath), { recursive: true }); fs.symlinkSync(restoreSnap.linkTarget, fullPath); } else atomicWrite(fullPath, restoreSnap.bytes as Buffer, restoreSnap.mode);
        } else if (preDirty?.skippedTooLarge) {
          // P1-5：> maxMirrorBytes 的预派发工作树字节未镜像；用 HEAD checkout 覆盖会静默丢弃人类编辑并谎报 rolledBack。
          // 失败关闭：保留现场并交由 human 处理。
          ok = false;
        } else {
          if (!(idxLock() && !staged && mirror.indexEntries.get(rel) === postIdx.get(rel)) && !(await restoreIdx(rel, mirror.indexEntries.get(rel), postIdx.get(rel), staged))) ok = false;
          const ls = (await execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', rel])).stdout, gl = /^160000 commit ([0-9a-f]{40,64})\t/i.exec(ls)?.[1], bm = !gl && !mirror.dirty.has(rel) ? /^(100644|100755|120000)\s+blob\s+([0-9a-f]{40,64})\t/i.exec(ls) : null;
          if (gl) {
            clearSymAnc(rel, true); const { modRoot, byPath } = await loadSubmoduleMeta(realRoot), { modDir, inMods, okPtr } = inspectSubmodulePtr(realRoot, rel, modRoot, byPath);
            if (inMods && !okPtr) { fs.rmSync(fullPath, { recursive: true, force: true }); fs.mkdirSync(fullPath, { recursive: true }); fs.writeFileSync(path.join(fullPath, '.git'), `gitdir: ${normalizePosixPath(path.relative(fullPath, modDir))}\n`); }
            if (modDir) { const r = await execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, 'reset', '--hard', gl]); if (r.exitCode === 0) await execHardenedGit(fullPath, ['--git-dir', modDir, '--work-tree', fullPath, 'clean', '-fdx']); else ok = false; }
            else { fs.rmSync(fullPath, { recursive: true, force: true }); fs.mkdirSync(fullPath, { recursive: true }); }
          } else if (bm) {
            // W88：非符号链接经 `git checkout HEAD --` 复原（应用 smudge/working-tree-encoding/eol，字节精确，partial clone 仍触发 promisor 懒 fetch）；filter.* 属控制面摘要键，派发期间无法植入敌意 filter，既有仓配置 filter 与 git checkout 同权执行。
            clearSymAnc(rel, true);
            if (bm[1] === '120000') { const blob = await readBlob(bm[2]!); if (blob !== null) { fs.rmSync(fullPath, { recursive: true, force: true }); fs.mkdirSync(path.dirname(fullPath), { recursive: true }); fs.symlinkSync(blob.toString('utf8'), fullPath); } else { fs.rmSync(fullPath, { recursive: true, force: true }); if ((await execRetry(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel])).exitCode !== 0) ok = false; } }
            else {
              // W90：index.lock 被持有 → 免索引原子复原（HEAD blob 镜像存在则严格匹配 blob 后写盘并回补权限位；否则失败关闭）。
              const locked = idxLock();
              if (locked) {
                // W90：index.lock 被并发写者持有 → 免索引复原。blob 走 `git show`（只读、不碰索引与工作树；
                // 缓存仅作加速，未就绪时按需读取），镜像命中则严格比对 oid，避免读到过期内容。
                const hit = headMirror?.get(rel);
                const cached = hit && hit.oid === bm[2] ? hit.blob : null;
                const blob = cached ?? (await readBlob(String(bm[2])));
                if (blob !== null) { clearSymAnc(rel, true); atomicWrite(fullPath, blob, bm[1] === '100755' ? 0o755 : 0o644); }
                else if (await attrsTrusted(rel)) { fs.rmSync(fullPath, { recursive: true, force: true }); if ((await execRetry(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel])).exitCode !== 0) ok = false; }
                else ok = false;
              }
              else if (await attrsTrusted(rel)) { fs.rmSync(fullPath, { recursive: true, force: true }); if ((await execRetry(['--literal-pathspecs', 'checkout', 'HEAD', '--', rel])).exitCode !== 0) ok = false; }
              else ok = false;
            }
          } else {
            if (preDirty?.existed || preProt?.existed) clearSymAnc(rel, true);
            if (!clearSymAnc(rel, false)) try { const st = fs.lstatSync(fullPath); if (st.isSymbolicLink() || st.isDirectory() || (st.isFile() && st.nlink > 1)) fs.rmSync(fullPath, { recursive: true, force: true }); } catch { /* ignore */ }
            if (!(await attrsTrusted(rel)) || (await execRetry(['--literal-pathspecs', 'checkout', '--', rel])).exitCode !== 0) { if (!preDirty?.existed && !preProt?.existed && !clearSymAnc(rel, false)) fs.rmSync(fullPath, { recursive: true, force: true }); else ok = false; }
          }
        }
      } catch { ok = false; }
      (ok ? rolledBack : failed).push(rel);
    }
    return { rolledBack: rolledBack.sort(), failed: failed.sort(), preserved: preserved.sort() };
  }
  snapshotCrashAndRecover(repoRoot: string, runId: string): Promise<GitRecoveryPlan> {
    return recoverCrashNonDestructively({ repoRoot, runId, state: 'PAUSED', activeUnitId: null, managedPaths: [] });
  }
}
