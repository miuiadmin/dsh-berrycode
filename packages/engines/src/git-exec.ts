/**
 * 加固 Git 执行、路径安全解析、HEAD/索引探测与 HEAD blob 镜像（Layer 1，零 DSH 依赖）。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath, type BerryErrorCode } from '@berrycode/core';
import { boundedSet, OID_RE } from './internal.js';

export interface ExecGitOptions {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly indexFile?: string;
  /** 写入子进程 stdin（批量 `check-attr --stdin` 等），未提供时保持原行为。 */
  readonly input?: string;
  readonly signal?: AbortSignal;
}

export interface ExecGitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface SafePathResolution {
  readonly resolvedPath: string;
  readonly insideRepo: boolean;
  readonly nestedSubmodule: boolean;
}

export interface DirtyPathEntry {
  readonly path: string;
  readonly untracked: boolean;
  readonly status: string;
}

export type InspectHeadResult =
  | {
      readonly ok: true;
      readonly gitDir: string;
      readonly commonDir: string;
      readonly cf: string;
      readonly configRaw: Buffer;
      readonly headOid: string | null;
    }
  | { readonly ok: false; readonly detail: string };

/** W95：git status 自身失败（如 git 2.54 feature.manyFiles/split-index 的 wt-status BUG）→ 失败关闭而非裸抛；宿主按 `.code` 分类。 */
export class GitStatusUnavailableError extends Error {
  override readonly name = 'GitStatusUnavailableError';
  readonly code: Extract<BerryErrorCode, 'FIREWALL_BLOCKED'> = 'FIREWALL_BLOCKED';
  readonly detail: string;

  constructor(detail: string) {
    super(`git status unavailable: ${detail}`);
    this.detail = detail;
  }
}

export const DEFAULT_MAX_MIRROR_BYTES = 10 * 1024 * 1024;
export const MAX_STORED_MIRRORS = 32;
// W90：pre-dispatch HEAD blob 镜像（按仓根，硬预算 8MB）——`.git/index.lock` 被并发写者持有时 `git checkout --` 无法写索引，回滚必须能免索引地按 blob 原子复原；无镜像时保持既有 checkout 路径不变。
const HEAD_BLOB_CACHE_MAX_BYTES = 8 * 1024 * 1024;

export const HEAD_BLOB_MIRRORS = new Map<
  string,
  { readonly headOid: string | null; readonly entries: ReadonlyMap<string, { readonly oid: string; readonly blob: Buffer | null }> }
>();

const HEAD_BLOB_SEEDING = new Set<string>();
const HEAD_BLOB_BUILDING = new Set<string>();

const ALLOWED_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'TERM',
  'TZ',
  'NODE_ENV',
  'CI',
  'DSH_HOME',
]);
const DENIED_ENV_RE = /(?:_TOKEN|_KEY|_SECRET|_PASSWORD)$|^(?:AWS_|OPENAI_|ANTHROPIC_|DEEPSEEK_|GIT_|SSH_|DYLD_|LD_)/i;

export const HARDENED_PREFIX = [
  '--no-replace-objects',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.excludesFile=/dev/null',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'diff.external=',
  '-c',
  'core.quotepath=false',
] as const;

const DIFF_SUBCMDS = new Set(['diff', 'show', 'log']);
const GLOBAL_VAL_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

export const IGNORED_CACHE_RE = /(?:^|\/)(?:node_modules|\.git)\//;
/** 构建/缓存/外部工作树目录：忽略文件快照不进入这些目录，避免在超大仓上把 3GB+ 产物逐字节哈希（实测 ee-loop 195k 文件 / 3.38GB / 99s）。 */
export const HEAVY_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.claude',
  '.opencode',
  '.playwright-mcp',
  '.dsh-project-memory',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.turbo',
  '.gradle',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.pnpm-store',
  '.svelte-kit',
  '.nuxt',
  '.cursor',
]);
/** 忽略文件中仍必须做内容哈希的安全敏感路径（凭据/密钥），其余忽略文件仅做 stat 快照。 */
export const SECURITY_IGNORED_RE = new RegExp(
  '(?:^|\\/)(?:' +
    [
      '\\.env(?:\\.[^/]+)?',
      'USER-TOKEN\\.txt',
      '\\.npmrc',
      '\\.pypirc',
      '\\.netrc',
      '\\.git-credentials',
      'credentials?(?:\\.[^/]+)?',
      '\\.ssh',
      '\\.aws',
      '\\.gnupg',
      '\\.docker',
      'id_(?:rsa|ed25519|ecdsa|dsa)(?:\\.pub)?',
    ].join('|') +
    ')(?:\\/|$)',
  'i',
);
/** 忽略目录递归上限：超出后仅记录已枚举的文件，防止病态目录拖垮派发快照。 */
export const MAX_IGNORED_WALK_FILES = 5_000;
/** 忽略文件内容哈希上限：超出预算的忽略文件退化为 stat 快照（仍能检测 size/mtime 变化）。 */
export const MAX_IGNORED_WALK_BYTES = 32 * 1024 * 1024;
/** W87-02：安全敏感忽略文件豁免的专属硬上限（文件数）；超出即失败关闭截断标记，杜绝 O(全部安全命名忽略文件) DoS。 */
export const MAX_SECURITY_IGNORED_FILES = 5_000;
/** 未合并（冲突）索引态：此类路径的人类冲突解决绝不能被回滚破坏，须失败关闭保留 rebase/merge 现场。 */
export const UNMERGED_STATUS_RE = /^(?:UU|AA|DD|AU|UA|DU|UD)$/;
/** W89-F1：merge/rebase/cherry-pick/revert/stash-pop 状态标记。基线对拍（W86-02 先例）：捕获时已在场的标记允许合法演化
 * （人类 abort/continue/重 merge 改写或清除），派发期间「新出现」的标记 = 伪造 → CONTROL_PLANE_TAMPERED 失败关闭（W88-01 反 laundering 保留）。 */
export const MARKER_FILES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'AUTO_MERGE'] as const;
export const MARKER_DIRS = ['sequencer', 'rebase-merge', 'rebase-apply'] as const;

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export function markerBaseline(gitDir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of MARKER_FILES) {
    const fp = path.join(gitDir, f);
    try {
      if (fs.lstatSync(fp).isFile()) m.set(f, sha256(fs.readFileSync(fp)));
    } catch {
      // absent
    }
  }
  for (const d of MARKER_DIRS) {
    try {
      if (fs.lstatSync(path.join(gitDir, d)).isDirectory()) m.set(d, 'D');
    } catch {
      // absent
    }
  }
  return m;
}

/** 白名单导向的子进程环境脱敏，并显式剥离凭据/Git 覆盖/动态链接注入变量。 */
export function sanitizeChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || DENIED_ENV_RE.test(k) || !(ALLOWED_ENV.has(k) || k.startsWith('LC_'))) continue;
    // P2-12：PATH 只保留绝对目录，杜绝仓库内相对目录（. / ./node_modules/.bin）里的 `git` 垫片抢先被执行。
    clean[k] = k === 'PATH' ? v.split(path.delimiter).filter((d) => d && path.isAbsolute(d)).join(path.delimiter) : v;
  }
  return clean;
}

/** 禁 shell 直调加固 Git，对 diff/show/log 家族自动追加 --no-ext-diff --no-textconv。 */
export function execHardenedGit(repoRoot: string, args: readonly string[], options: ExecGitOptions = {}): Promise<ExecGitResult> {
  const signal = options.signal;
  const cancelled: ExecGitResult = { stdout: '', stderr: 'git-cancelled', exitCode: 1 };
  if (signal?.aborted) return Promise.resolve(cancelled);
  let subIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i] as string;
    if (GLOBAL_VAL_FLAGS.has(t)) {
      i += 1;
      continue;
    }
    if (!t.startsWith('-')) {
      subIdx = i;
      break;
    }
  }
  const fullArgs =
    subIdx !== -1 && DIFF_SUBCMDS.has(args[subIdx] as string)
      ? [...HARDENED_PREFIX, ...args.slice(0, subIdx + 1), '--no-ext-diff', '--no-textconv', ...args.slice(subIdx + 1)]
      : [...HARDENED_PREFIX, ...args];
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...sanitizeChildEnv(options.env),
      GIT_ATTR_NOSYSTEM: '1',
      ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
    };
    function onAbort(): void {
      try { child.kill('SIGKILL'); } catch { /* The process may already have exited. */ }
    }
    const child = execFile(
      'git',
      fullArgs,
      {
        cwd: repoRoot,
        env,
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          resolve(cancelled);
          return;
        }
        const code = (err as NodeJS.ErrnoException | null)?.code;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (err ? err.message : '')),
          exitCode: err ? (typeof code === 'number' ? code : 1) : 0,
        });
      },
    );
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (options.input !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input);
    }
  });
}

// W90-perf：单进程 `git cat-file --batch` 流式读取（替代逐文件 spawn，300 文件仓 ~3.3s → ~30ms）；累计 stdout 超预算即杀进程，已完整解析的条目保留。
const readHeadBlobsBatch = (repoRoot: string, oids: readonly string[], budget: number): Promise<Map<string, Buffer>> =>
  new Promise((res) => {
    const child = spawn('git', [...HARDENED_PREFIX, 'cat-file', '--batch'], {
      cwd: repoRoot,
      env: sanitizeChildEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let killed = false;
    const kill = (): void => {
      if (!killed) {
        killed = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // already dead
        }
      }
    };
    const finish = (): void => {
      const buf = Buffer.concat(chunks);
      const out = new Map<string, Buffer>();
      let off = 0;
      for (const oid of oids) {
        const nl = buf.indexOf(0x0a, off);
        if (nl < 0) break;
        const h = buf.toString('utf8', off, nl).split(' ');
        off = nl + 1;
        if (h.length < 3 || h[1] !== 'blob') {
          if (h[1] === 'missing') continue;
          break;
        }
        const size = Number(h[2]);
        if (!Number.isFinite(size) || off + size + 1 > buf.length) break;
        out.set(oid, buf.subarray(off, off + size));
        off += size + 1;
      }
      res(out);
    };
    child.stdout.on('data', (c: Buffer) => {
      chunks.push(c);
      total += c.length;
      if (total > budget + 1024 * 1024) kill();
    });
    child.on('close', finish);
    child.on('error', () => res(new Map()));
    child.stdin.on('error', () => undefined);
    child.stdin.end(oids.map((o) => `${o}\n`).join(''));
    setTimeout(kill, 15_000).unref();
  });

async function indexHeadBlobMirror(repoRoot: string, headOid: string | null): Promise<void> {
  if (HEAD_BLOB_BUILDING.has(repoRoot)) return;
  HEAD_BLOB_BUILDING.add(repoRoot);
  try {
    const ls = await execHardenedGit(repoRoot, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
    if (ls.exitCode !== 0) return;
    const entries: { readonly oid: string; readonly rel: string }[] = [];
    for (const raw of ls.stdout.split('\0')) {
      const m = /^100(?:644|755) blob ([0-9a-f]{40,64})\t([^\0]+)$/.exec(raw);
      if (m?.[1] && m[2]) entries.push({ oid: m[1], rel: normalizePosixPath(m[2]) });
    }
    const blobs = await readHeadBlobsBatch(repoRoot, [...new Set(entries.map((e) => e.oid))], HEAD_BLOB_CACHE_MAX_BYTES);
    const mirror = new Map<string, { readonly oid: string; readonly blob: Buffer | null }>();
    let total = 0;
    for (const e of entries) {
      const blob = blobs.get(e.oid) ?? null;
      if (blob === null) {
        mirror.set(e.rel, { oid: e.oid, blob: null });
        continue;
      }
      if (total + blob.length > HEAD_BLOB_CACHE_MAX_BYTES) break;
      total += blob.length;
      mirror.set(e.rel, { oid: e.oid, blob });
    }
    boundedSet(HEAD_BLOB_MIRRORS, repoRoot, { headOid, entries: mirror }, MAX_STORED_MIRRORS);
  } finally {
    HEAD_BLOB_BUILDING.delete(repoRoot);
  }
}

// W90：后台预热（不阻塞 O(dirty) 主路径、绝不同步等待）；失败按缓存未命中处理，回滚改走按需 blob 读取。
export function scheduleHeadBlobSeed(repoRoot: string, headOid: string | null): void {
  const cached = HEAD_BLOB_MIRRORS.get(repoRoot);
  if (cached && cached.headOid === headOid) return;
  if (cached) HEAD_BLOB_MIRRORS.delete(repoRoot);
  if (HEAD_BLOB_SEEDING.has(repoRoot)) return;
  HEAD_BLOB_SEEDING.add(repoRoot);
  setImmediate(() => {
    void indexHeadBlobMirror(repoRoot, headOid)
      .catch(() => {
        // ignore
      })
      .finally(() => HEAD_BLOB_SEEDING.delete(repoRoot));
  });
}

function realpathNearest(target: string, base = '/'): { readonly resolved: string; readonly loop: boolean } {
  let cur = path.isAbsolute(target) ? '/' : base;
  const q = target.split('/').filter(Boolean);
  for (let hops = 0; q.length > 0; ) {
    const seg = q.shift()!;
    if (seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) {
        if (++hops > 40) return { resolved: normalizePosixPath(next), loop: true };
        const link = fs.readlinkSync(next);
        if (path.isAbsolute(link)) cur = '/';
        q.unshift(...link.split('/').filter(Boolean));
        continue;
      }
    } catch {
      // 段不存在或不可遍历
    }
    cur = next;
  }
  return { resolved: normalizePosixPath(cur), loop: false };
}

export const realAbs = (p: string): string => {
  try {
    return normalizePosixPath(fs.realpathSync(p).replace(/\\/g, '/'));
  } catch {
    return realpathNearest(path.isAbsolute(p) ? p : `${process.cwd()}/${p}`).resolved;
  }
};

export const realpathOf = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

export const realInside = (root: string, target: string): string | null => {
  try {
    const r = fs.realpathSync(target);
    return r === root || r.startsWith(`${root}${path.sep}`) ? r : null;
  } catch {
    return null;
  }
};

export const toPosixPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * 共享的「仓内相对路径比较键」：反斜杠归一为 `/`、折叠 `.`/`..` 与重复斜杠、循环剥掉开头 `./`、去掉尾部多余 `/`。
 * 纯函数、不改路径大小写语义；git 输出（ls-files / status / log -z）与调用方目标路径两侧都过一遍，
 * 避免 `./x`、`x/`、`a\b`、`a//b` 这类拼写差异导致漏比较。已有等价转换请复用本函数，不要另写一份。
 *
 * **只可用于比较键，不可用于构造文件系统路径**：它按 POSIX `/` 归一（Windows 的 `\` 分隔符被换掉）、折叠 `..`、
 * 抹掉尾部 `/`，且大小写不动；拿去 `join`/`resolve`/`readFile` 会得到与仓内实际文件不同的路径（Windows 上尤其错）。
 * 要落到磁盘请用原始相对路径经 `path.join`／`resolveSafePath` 等真实路径函数处理。
 */
export function gitPathKey(p: string): string {
  let key = normalizePosixPath(p.replace(/\\/g, '/'));
  while (key.startsWith('./')) key = key.slice(2);
  while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1);
  return key;
}
export const toRepoRel = (root: string, raw: string): string => normalizePosixPath(path.relative(root, path.resolve(root, raw)));

/** 逐段解析 realpath 校验仓内边界（含 `<symlink>/..` 与悬空 symlink 逃逸），并探测嵌套子模块/.git。 */
export function resolveSafePath(repoRoot: string, targetPath: string): SafePathResolution {
  const realRoot = realAbs(repoRoot);
  const { resolved: resolvedPath, loop } = realpathNearest(targetPath, realRoot);
  const insideRepo = !loop && (resolvedPath === realRoot || resolvedPath.startsWith(`${realRoot}/`));
  let nestedSubmodule = false;
  if (insideRepo && resolvedPath !== realRoot) {
    let walk = realRoot;
    for (const seg of resolvedPath.slice(realRoot.length + 1).split('/').filter(Boolean)) {
      walk = `${walk}/${seg}`;
      if (fs.existsSync(`${walk}/.git`)) {
        nestedSubmodule = true;
        break;
      }
    }
  }
  return { resolvedPath, insideRepo, nestedSubmodule };
}

function readIniFlags(txt: string, cfg: Map<string, string>): void {
  let sec = '';
  for (const raw of txt.split(/\r?\n/)) {
    const l = raw.replace(/[;#].*$/, '').trim();
    if (!l) continue;
    const sm = /^\[([^\s\]]+)(?:\s+"([^"]*)")?\]$/.exec(l);
    if (sm) {
      sec = sm[2] !== undefined ? `${sm[1]!.toLowerCase()}.${sm[2]}` : sm[1]!.toLowerCase();
      continue;
    }
    const kv = /^([a-z0-9-]+)\s*=\s*(.+)$/i.exec(l);
    if (kv && sec) cfg.set(`${sec}.${kv[1]!.toLowerCase()}`, kv[2]!.trim().toLowerCase());
  }
}

export function parseSparseCone(gitDir: string, configRaw: Buffer): ((rel: string) => boolean) | undefined {
  const spPath = path.join(gitDir, 'info', 'sparse-checkout');
  try {
    if (!fs.lstatSync(spPath).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const cfg = new Map<string, string>();
  readIniFlags(configRaw.toString('utf8'), cfg);
  if (cfg.get('extensions.worktreeconfig') === 'true') {
    try {
      readIniFlags(fs.readFileSync(path.join(gitDir, 'config.worktree'), 'utf8'), cfg);
    } catch {
      // ignore
    }
  }
  if (cfg.get('core.sparsecheckout') !== 'true' || cfg.get('core.sparsecheckoutcone') !== 'true') return undefined;
  const lines = fs
    .readFileSync(spPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length < 2 || lines[0] !== '/*' || lines[1] !== '!/*/') return undefined;
  const parents = new Set<string>(['']);
  const rec = new Set<string>();
  let last: string | null = null;
  for (const l of lines.slice(2)) {
    if (/^!\/.+\/\*\/$/.test(l)) {
      const d = l.slice(2, -3);
      if (d !== last) return undefined;
      rec.delete(d);
      parents.add(d);
      last = null;
    } else if (/^\/.+\/$/.test(l) && !/[*?[\]\\]/.test(l)) {
      const d = l.slice(1, -1);
      if (parents.has(d) || rec.has(d)) return undefined;
      rec.add(d);
      last = d;
    } else {
      return undefined;
    }
  }
  return (rel: string): boolean => {
    const p = rel.endsWith('/') ? rel.slice(0, -1) : rel;
    if (!p) return false;
    if (rel.endsWith('/')) {
      if (rec.has('') || rec.has(p) || parents.has(p)) return false;
      for (const d of [...parents, ...rec]) if (d.startsWith(`${p}/`)) return false;
      for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) if (rec.has(p.slice(0, i))) return false;
      return true;
    }
    const slash = p.lastIndexOf('/');
    const dir = slash < 0 ? '' : p.slice(0, slash);
    if (parents.has(dir) || rec.has('') || rec.has(dir)) return false;
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) if (rec.has(p.slice(0, i))) return false;
    return true;
  };
}

function advanceIndexEntry(
  buf: Buffer,
  off: number,
  ver: number,
  endLimit: number,
  allowSkip?: (rel: string) => boolean,
): number {
  if (off + 62 > endLimit) return -1;
  const flags = buf.readUInt16BE(off + 60);
  const ext = flags & 0x4000 ? 2 : 0;
  if (flags & 0x8000 || (ext && (ver < 3 || off + 64 > endLimit))) return -1;
  const skip = ext !== 0 && (buf.readUInt16BE(off + 62) & 0x4000) !== 0;
  if (skip && !allowSkip) return -1;
  const ns = off + 62 + ext;
  const nl = flags & 0x0fff;
  const nul = nl < 0x0fff ? ns + nl : buf.indexOf(0, ns);
  if (nul < ns || nul >= endLimit || buf[nul] !== 0) return -1;
  if (skip && !allowSkip!(buf.toString('utf8', ns, nul))) return -1;
  return off + ((nul - off + 8) & ~7);
}

export function scanIndexClean(indexPath: string, allowSkip?: (rel: string) => boolean): boolean {
  let buf: Buffer;
  try {
    if (!fs.lstatSync(indexPath).isFile()) return false;
    buf = fs.readFileSync(indexPath);
  } catch {
    return false;
  }
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) return false;
  const ver = buf.readUInt32BE(4);
  const count = buf.readUInt32BE(8);
  const endLimit = buf.length - 20;
  if (ver !== 2 && ver !== 3) return false;
  let off = 12;
  for (let i = 0; i < count; i += 1) {
    off = advanceIndexEntry(buf, off, ver, endLimit, allowSkip);
    if (off < 0) return false;
  }
  while (off + 8 <= endLimit) {
    const c = buf[off]!;
    const len = buf.readUInt32BE(off + 4);
    if (c < 65 || c > 90 || off + 8 + len > endLimit) return false;
    off += 8 + len;
  }
  return off === endLimit && createHash('sha1').update(buf.subarray(0, endLimit)).digest().equals(buf.subarray(endLimit));
}

function resolveDotGitDir(
  repoRoot: string,
): { readonly ok: true; readonly gitDir: string; readonly dotGitMeta: string } | { readonly ok: false; readonly detail: string } {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return { ok: true, gitDir: dotGit, dotGitMeta: 'D' };
    if (!st.isFile()) return { ok: false, detail: 'Invalid .git entry' };
    const raw = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(raw);
    const resolved = m?.[1] ? path.resolve(repoRoot, m[1].trim()) : '';
    if (!resolved || !fs.existsSync(resolved)) return { ok: false, detail: 'Invalid .git gitdir pointer' };
    return { ok: true, gitDir: resolved, dotGitMeta: `F:${raw}` };
  } catch {
    return { ok: false, detail: 'Missing .git directory' };
  }
}

function resolveHeadRefChain(
  gitDir: string,
  commonDir: string,
  headText: string,
  h?: ReturnType<typeof createHash>,
): { readonly ok: true; readonly headOid: string | null } | { readonly ok: false; readonly detail: string } {
  let headOid: string | null = OID_RE.test(headText) ? headText : null;
  for (let curRef = headText, hops = 0; curRef.startsWith('ref: '); hops += 1) {
    if (hops >= 10) return { ok: false, detail: 'Symbolic ref loop in HEAD' };
    const ref = curRef.slice(5).trim();
    if (!ref || ref.includes('..') || path.isAbsolute(ref)) return { ok: false, detail: `Unsafe HEAD ref: ${ref}` };
    const loose = [path.join(gitDir, ref), path.join(commonDir, ref)].find((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (loose) {
      const raw = fs.readFileSync(loose);
      h?.update(`REF:${ref}\0`).update(raw).update('\0');
      curRef = raw.toString('utf8').trim();
      if (!curRef.startsWith('ref: ') && !OID_RE.test(curRef)) return { ok: false, detail: `Corrupt ref ${ref}` };
      if (OID_RE.test(curRef)) headOid = curRef;
    } else {
      const packed = path.join(commonDir, 'packed-refs');
      const line = fs.existsSync(packed)
        ? (fs
            .readFileSync(packed, 'utf8')
            .split('\n')
            .find((l) => {
              const sp = l.indexOf(' ');
              return !l.startsWith('#') && !l.startsWith('^') && sp > 0 && l.slice(sp + 1) === ref;
            }) ?? 'unborn')
        : 'unborn';
      h?.update(`REF:${ref}\0`).update(line).update('\0');
      headOid = line !== 'unborn' ? line.slice(0, line.indexOf(' ')) : null;
      break;
    }
  }
  return { ok: true, headOid };
}

export function inspectGitHead(repoRoot: string, h?: ReturnType<typeof createHash>): InspectHeadResult {
  const dot = resolveDotGitDir(repoRoot);
  if (!dot.ok) return dot;
  const { gitDir, dotGitMeta } = dot;
  const cf = path.join(gitDir, 'commondir');
  let commonDir: string;
  let headRaw: Buffer;
  let configRaw: Buffer;
  try {
    commonDir = fs.existsSync(cf) ? path.resolve(gitDir, fs.readFileSync(cf, 'utf8').trim()) : gitDir;
    headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'));
    configRaw = fs.readFileSync(path.join(commonDir, 'config'));
  } catch (err) {
    return { ok: false, detail: `Corrupt Git control plane: ${(err as Error).message}` };
  }
  const headText = headRaw.toString('utf8').trim();
  if (!headText.startsWith('ref: ') && !OID_RE.test(headText)) return { ok: false, detail: 'Corrupt .git/HEAD content' };
  h?.update('DOTGIT\0')
    .update(dotGitMeta)
    .update('\0')
    .update(realAbs(gitDir))
    .update('\0')
    .update(realAbs(commonDir))
    .update('\0')
    .update('HEAD\0')
    .update(headRaw)
    .update('\0');
  const resolved = resolveHeadRefChain(gitDir, commonDir, headText, h);
  if (!resolved.ok) return resolved;
  return { ok: true, gitDir, commonDir, cf, configRaw, headOid: resolved.headOid };
}

/** W89-F3：unborn HEAD 暂存差分不得整体抑制（新增暂存 slop 会漏判），也不得对隐式空树全索引重判（既有文件误报）。
 * 以既有本地分支 ref 树为「既有类工作」基线：仅判 (path,oid) 与任一基线树不字节一致的暂存条目（新增/改后重暂存），
 * orphan 保留的既有人类文件原样跳过。ref/条目预算超出 → 失败关闭退回全量 --cached 判定。CLI 与引擎共用保持对齐。 */
export async function unbornStagedDiff(repoRoot: string): Promise<string> {
  const cached = await execHardenedGit(repoRoot, ['diff', '--cached', '--abbrev=40', '--']);
  if (cached.exitCode !== 0 || !cached.stdout.trim()) return '';
  const refs = (await execHardenedGit(repoRoot, ['for-each-ref', '--format=%(objectname)', 'refs/heads/'])).stdout
    .split(/\r?\n/)
    .filter(Boolean);
  const base = new Map<string, string>();
  let entries = 0;
  let bounded = refs.length <= 64;
  for (const r of refs.slice(0, 64)) {
    if (!bounded) break;
    const ls = await execHardenedGit(repoRoot, ['ls-tree', '-r', '-z', r]);
    if (ls.exitCode !== 0) {
      bounded = false;
      break;
    }
    for (const rec of ls.stdout.split('\0')) {
      const m = /^\d{6} blob ([0-9a-f]{40,64})\t([^\0]+)$/.exec(rec);
      if (!m) continue;
      if (++entries > 200_000) {
        bounded = false;
        break;
      }
      base.set(normalizePosixPath(m[2]!), m[1]!);
    }
  }
  if (!bounded) return cached.stdout;
  const out: string[] = [];
  for (const chunk of cached.stdout.split(/(?=^diff --git )/m)) {
    if (!chunk.startsWith('diff --git')) continue;
    const pm = /^\+\+\+ b\/(.+)$/m.exec(chunk) ?? /^diff --git a\/(.*) b\/\1$/m.exec(chunk);
    const om = /\.\.([0-9a-f]{40,64})/.exec(chunk);
    const p = pm ? normalizePosixPath(pm[1]!) : null;
    if (p === null || !om || !(base.get(p) ?? '').startsWith(om[1]!)) out.push(chunk);
  }
  return out.join('');
}
