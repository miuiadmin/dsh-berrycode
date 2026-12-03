/**
 * Layer 2 防火墙路径/Shell R1 词法检测与 JSON 载荷辅助模块（由 firewall-post-exec.ts 拆分）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import {
  findUnresolvedPathWord,
  normalizePosixPath,
  tokenizeShell,
  type FirewallViolationCode,
} from '@berrycode/core';
import { resolveSafePath } from '@berrycode/engines';
import {
  dshAgentParentId,
  dshAgentSessionId,
  type DshAgent,
} from '../dsh-types.js';
import type { BerrycodeRuntimeState } from '../service.js';
import { isBenignNonRecursiveHomeList } from '../v2-enforcement.js';

/** F-10: record root `agent.id -> rootSessionId` whenever a bound root agent is seen (so subagents stay bound even when `ctx.agents` is absent). */
export function recordRootAgentBinding(
  state: BerrycodeRuntimeState,
  agent: DshAgent | undefined,
  fallbackSessionId?: string,
): void {
  if (!agent?.id || dshAgentParentId(agent) || agent.session?.header?.origin === 'subagent') return;
  const sid = dshAgentSessionId(agent) ?? fallbackSessionId;
  if (!sid || sid === agent.id) return;
  const root = state.resolveRootSession(sid);
  if (state.sessionToRun.has(root)) state.childToRootSession.set(agent.id, root);
}

const R1_CRED_GLOBS = [
  '**/.ssh',
  '**/.ssh/**',
  '**/.aws',
  '**/.aws/**',
  '**/.oppo-agent',
  '**/.oppo-agent/**',
  '**/.kube',
  '**/.kube/**',
  '**/.docker',
  '**/.docker/**',
  '**/.gnupg',
  '**/.gnupg/**',
  '**/.config/gh',
  '**/.config/gh/**',
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '**/.git-credentials',
  '**/.env*',
  '**/USER-TOKEN.txt',
];

const R1_CP_GLOBS = [
  '**/.dsh/berrycode',
  '**/.dsh/berrycode/**',
  '**/berrycode/repos',
  '**/berrycode/repos/**',
  '**/berrycode/auth-tokens',
  '**/berrycode/auth-tokens/**',
];

const globToRe = (g: string): RegExp =>
  new RegExp(
    `^${g
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\0')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/\0/g, '.*')}$`,
    'i',
  );

const R1_CRED_RES = R1_CRED_GLOBS.map(globToRe);
const R1_CP_RES = R1_CP_GLOBS.map(globToRe);
const ROOT_REALPATH_CACHE = new Map<string, string>();
const BASE_TREE_CACHE = new Map<string, ReadonlySet<string> | null>();
const HEX_40_RE = /^[0-9a-f]{40}$/i;

export function toCanonicalBaseRelPath(repoRoot: string, rawPath: string): string | null {
  try {
    const realRoot = realpathSync.native(repoRoot);
    const realTarget = realpathSync.native(path.resolve(realRoot, rawPath));
    if (!lstatSync(realTarget).isFile()) return null;
    const rel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
    return rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)
      ? normalizePosixPath(rel)
      : null;
  } catch {
    return null;
  }
}

export function resolveRootRealpath(raw: string): string {
  const abs = path.resolve(raw);
  const cached = ROOT_REALPATH_CACHE.get(abs);
  if (cached !== undefined) return cached;
  let resolved: string;
  try {
    resolved = normalizePosixPath(realpathSync(abs).replace(/\\/g, '/'));
  } catch {
    resolved = resolveSafePath(abs, '.').resolvedPath;
  }
  if (ROOT_REALPATH_CACHE.size >= 64) {
    ROOT_REALPATH_CACHE.delete(ROOT_REALPATH_CACHE.keys().next().value!);
  }
  ROOT_REALPATH_CACHE.set(abs, resolved);
  return resolved;
}

export function listBaseCommitFiles(
  repoRoot: string,
  baseCommitSha: string | null | undefined,
): ReadonlySet<string> | null {
  if (!baseCommitSha || !HEX_40_RE.test(baseCommitSha)) return null;
  const key = `${resolveRootRealpath(repoRoot)}\0${baseCommitSha}`;
  if (BASE_TREE_CACHE.has(key)) return BASE_TREE_CACHE.get(key) ?? null;
  let files: ReadonlySet<string> | null = null;
  try {
    // --no-replace-objects 与 execHardenedGit 的对象视图对齐：refs/replace 嫁接不得改变基线树；对象不可变 ⇒ (root,sha) 缓存恒为原始视图。
    const out = execFileSync(
      'git',
      ['--no-replace-objects', '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', baseCommitSha],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
    );
    files = new Set(
      out
        .split(/\r?\n/)
        .map((l) => normalizePosixPath(l.trim()))
        .filter(Boolean),
    );
  } catch {
    files = null;
  }
  if (BASE_TREE_CACHE.size >= 64) {
    BASE_TREE_CACHE.delete(BASE_TREE_CACHE.keys().next().value!);
  }
  BASE_TREE_CACHE.set(key, files);
  return files;
}

export function joinRaw(base: string, rel: string): string {
  if (!base) return rel;
  if (!rel) return base;
  const trimRight = path.sep === '\\' ? /[\\/]+$/ : /\/+$/;
  const trimLeft = path.sep === '\\' ? /^[\\/]+/ : /^\/+/;
  return `${base.replace(trimRight, '')}/${rel.replace(trimLeft, '')}`;
}

export function expandEnvPath(raw: string, homeDir: string, dshHome: string): string {
  const s = raw
    .replace(/\$\{DSH_HOME\}|\$DSH_HOME\b/g, dshHome)
    .replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  if (s === '~') return homeDir;
  return s.startsWith('~/') ? joinRaw(homeDir, s.slice(2)) : s;
}

export function extractResultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .filter(
      (b): b is { type?: unknown; text?: unknown } =>
        typeof b === 'object' &&
        b !== null &&
        (b as { type?: unknown }).type === 'text' &&
        typeof (b as { text?: unknown }).text === 'string',
    )
    .map((b) => b.text as string)
    .join('\n');
}

function shellWords(script: string): string[] {
  const words: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < script.length; i += 1) {
    const c = script[i]!;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"') {
        i += 1;
        cur += script[i] ?? '';
      } else {
        cur += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '\\') {
      i += 1;
      cur += script[i] ?? '';
      continue;
    }
    if (/\s/.test(c) || ';|&<>()'.includes(c)) {
      if (cur) {
        words.push(cur);
        cur = '';
      }
      continue;
    }
    cur += c;
  }
  if (cur) words.push(cur);
  return words;
}

const GLOB_CHARS_RE = /[*?[{]/;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const globAltSource = (s: string): string =>
  s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');

/** Shell glob -> RegExp source: `*`, `?`, `[...]` / `[!...]` classes and `{a,b}` alternation. */
function shellGlobSource(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]!;
    const close = c === '[' ? glob.indexOf(']', i + 2) : c === '{' ? glob.indexOf('}', i + 1) : -1;
    const inner = close === -1 ? '' : glob.slice(i + 1, close);
    if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '[' && close !== -1) out += `[${inner.replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
    else if (c === '{' && inner.includes(',')) out += `(?:${inner.split(',').map(globAltSource).join('|')})`;
    else out += escapeRe(c);
    if (close !== -1 && (c === '[' || inner.includes(','))) i = close;
  }
  return out;
}

function compileShellGlob(glob: string): RegExp | null {
  try {
    return new RegExp(`^${shellGlobSource(glob)}$`, 'i');
  } catch {
    return null;
  }
}

/** 裸文件名也视为凭据路径的名单（`cat USER-TOKEN.txt` 这类真实读取风险，不应因为没写路径分隔符就放行）。 */
const BARE_CREDENTIAL_NAME_RE = /^(?:USER-TOKEN\.txt|\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)$/i;

const BARE_GLOB_TARGETS = [
  'USER-TOKEN.txt', '.env', '.env.local', '.env.production',
  '.npmrc', '.netrc', '.pypirc', '.git-credentials',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.ssh', '.aws', '.oppo-agent', '.kube', '.docker', '.gnupg', '.dsh',
];

function looksLikeBareGlobCred(word: string): boolean {
  if (!GLOB_CHARS_RE.test(word)) return false;
  const re = compileShellGlob(word);
  if (!re) return false;
  const genericLead = /^[*?]/.test(word) && !/USER-TOKEN|id_/i.test(word);
  return BARE_GLOB_TARGETS.some((t) => {
    if (t.startsWith('.') && !/^[.{]/.test(word)) return false;
    if (!t.startsWith('.') && genericLead) return false;
    return re.test(t);
  });
}

/** 词是否应按路径解析（W112：普通词如 `v1.2.3`/`document` 不再误判成路径）。 */
function looksLikePathWord(word: string, cdNext: boolean): boolean {
  if (cdNext || BARE_CREDENTIAL_NAME_RE.test(word) || looksLikeBareGlobCred(word)) return true;
  return word.startsWith('/') || word.startsWith('~') || word.startsWith('.') || word.includes('/');
}

/** Path segment names that make a path R1 (alone or with a neighbour). */
const PROTECTED_SEGMENT_NAMES = [
  '.ssh', '.aws', '.oppo-agent', '.kube', '.docker', '.gnupg', '.config', '.npmrc', '.pypirc', '.netrc',
  '.git-credentials', '.env', '.dsh', 'berrycode', 'repos', 'auth-tokens', 'gh', 'USER-TOKEN.txt',
];

/**
 * Replace one wildcard segment at a time by each protected name it can match (bash dotglob-off rule:
 * a dot name only matches a segment that itself starts with `.` or `{`), so `.s[s]h` becomes `.ssh`.
 */
function concretizeWildSegments(candidate: string): string[] {
  const segs = candidate.split('/');
  const out: string[] = [];
  segs.forEach((seg, idx) => {
    const re = GLOB_CHARS_RE.test(seg) ? compileShellGlob(seg) : null;
    if (!re) return;
    const genericWild = /^[*?]/.test(seg) && !/USER-TOKEN/i.test(seg);
    for (const name of PROTECTED_SEGMENT_NAMES) {
      if (name.startsWith('.') && !/^[.{]/.test(seg)) continue;
      if (name === 'USER-TOKEN.txt' && genericWild) continue;
      if (re.test(name)) out.push([...segs.slice(0, idx), name, ...segs.slice(idx + 1)].join('/'));
    }
  });
  return out;
}

function checkShellCandidateR1(
  candidate: string,
  dshHome: string,
  homeDir: string,
  roots: readonly string[],
  normHome: string,
  allowHomeListing: boolean,
  concretize = true,
): FirewallViolationCode | null {
  const low = candidate.toLowerCase();
  if (allowHomeListing && low === normHome) return null;
  const cpPaths = [
    `${dshHome}/berrycode/repos/x/state.db`,
    `${homeDir}/.dsh/berrycode/repos/x/state.db`,
  ];
  const credPaths = [
    `${homeDir}/.ssh/id_rsa`,
    `${homeDir}/.aws/credentials`,
    `${homeDir}/.oppo-agent/token`,
    `${homeDir}/.kube/config`,
    `${homeDir}/.env`,
    `${homeDir}/USER-TOKEN.txt`,
  ];
  const wild = GLOB_CHARS_RE.test(candidate) ? compileShellGlob(candidate) : null;
  const isCp =
    R1_CP_RES.some((re) => re.test(candidate)) ||
    roots.some((r) => low === r || low.startsWith(`${r}/`) || r.startsWith(`${low}/`)) ||
    Boolean(wild && cpPaths.some((p) => wild.test(p)));
  if (isCp) return 'R1_CONTROL_PLANE';
  const isCred =
    R1_CRED_RES.some((re) => re.test(candidate)) ||
    Boolean(wild && credPaths.some((p) => wild.test(p)));
  if (isCred) return 'R1_CREDENTIAL';
  if (!wild || !concretize) return null;
  for (const literal of concretizeWildSegments(candidate)) {
    const hit = checkShellCandidateR1(literal, dshHome, homeDir, roots, normHome, allowHomeListing, false);
    if (hit) return hit;
  }
  return null;
}

function hasUnresolvedPathWord(script: string, homeDir: string, dshHome: string, cwd: string): boolean {
  const knownEnv = { HOME: homeDir, DSH_HOME: dshHome, PWD: cwd, TMPDIR: process.env.TMPDIR ?? tmpdir() };
  return findUnresolvedPathWord(tokenizeShell(script, knownEnv)) !== null;
}

function resolveShellCandidate(word: string, cdNext: boolean, cwd: string): string {
  if (!word || !looksLikePathWord(word, cdNext)) return '';
  const abs = word.startsWith('/') ? path.resolve(word) : path.resolve(cwd, word);
  return normalizePosixPath(abs.replace(/\\/g, '/'));
}

/** F1/F2 + RT-03：先按 shell 词法展开（去引号、变量、~、cd/pushd 有效 cwd、通配符），再按路径判定 R1；放行非递归 ls $HOME。 */
export function detectShellR1(
  argv: readonly string[],
  dshHome: string,
  homeDir: string,
  baseCwd: string,
): FirewallViolationCode | null {
  const joined = argv.join(' ');
  const env = new Map<string, string>([
    ['HOME', homeDir],
    ['DSH_HOME', dshHome],
  ]);
  const expand = (w: string): string =>
    w
      .replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
        (_, a: string, b: string) => env.get(a ?? b) ?? `$${a ?? b}`,
      )
      .replace(/^~(?=\/|$)/, homeDir);
  const normLower = (p: string): string => normalizePosixPath(p.replace(/\\/g, '/')).toLowerCase();
  const roots = [
    normLower(dshHome),
    resolveRootRealpath(dshHome).toLowerCase(),
    normLower(path.resolve(homeDir, '.dsh')),
  ];
  const words = shellWords(joined.replace(/\\/g, '/'));
  const normHome = normLower(homeDir);
  const scriptBody = argv.length >= 3 && argv[1] === '-c' ? (argv[2] ?? '') : joined;
  const allowHomeListing = isBenignNonRecursiveHomeList(scriptBody);

  let cwd = baseCwd;
  let cdNext = false;
  const cwdCandidate = normalizePosixPath(path.resolve(baseCwd).replace(/\\/g, '/'));
  // W112：cwd 只对**控制面**（$DSH_HOME/berrycode）与凭据目录判违规。
  // 此前整个 $DSH_HOME 都算禁区，导致「工作区恰好放在 ~/.dsh 下」时每条命令都被拒——
  // 而读取 ~/.dsh/profiles/*/cordis.patch.yml 这类部署配置是正当需求。
  const cwdHit = checkShellCandidateR1(
    cwdCandidate,
    dshHome,
    homeDir,
    [...roots.map((r) => `${r}/berrycode`)],
    normHome,
    allowHomeListing,
  );
  if (cwdHit) return cwdHit;
  // Fail closed: a path-position word (redirect target, cp/mv/tee/install/dd of= destination, cd target)
  // that still depends on $(...), a backtick or an unknown variable cannot be checked statically.
  if (hasUnresolvedPathWord(scriptBody, homeDir, dshHome, baseCwd)) return 'R1_CONTROL_PLANE';

  for (const raw of words) {
    const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
    if (assigned && assigned[1] !== 'if' && assigned[1] !== 'of') {
      env.set(assigned[1]!, expand(assigned[2]!));
      continue;
    }
    const word = expand(assigned ? assigned[2]! : raw);
    const candidate = resolveShellCandidate(word, cdNext, cwd);
    if (candidate) {
      const hit = checkShellCandidateR1(candidate, dshHome, homeDir, roots, normHome, allowHomeListing);
      if (hit) return hit;
    }
    if (cdNext) {
      cwd = candidate || cwd;
      cdNext = false;
    } else if (word === 'cd' || word === 'pushd') {
      cdNext = true;
    }
  }
  return null;
}

function isPlainJsonContainer(v: object, seen: Set<object>): boolean {
  const arr = Array.isArray(v);
  const proto = Object.getPrototypeOf(v);
  const validProto = arr ? proto === Array.prototype : proto === Object.prototype || proto === null;
  if (!validProto || 'toJSON' in v || Object.getOwnPropertySymbols(v).length > 0) return false;
  const names = Object.getOwnPropertyNames(v);
  if (arr && names.length !== v.length + 1) return false;

  seen.add(v);
  for (const k of names) {
    if (arr && k === 'length') continue;
    const d = Object.getOwnPropertyDescriptor(v, k);
    const badIndex = arr && (!/^(?:0|[1-9]\d*)$/.test(k) || Number(k) >= v.length);
    if (!d || !d.enumerable || d.get || d.set || badIndex || !isPlainJson(d.value, seen)) {
      seen.delete(v);
      return false;
    }
  }
  seen.delete(v);
  return true;
}

function isPlainJson(v: unknown, seen: Set<object>): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'object' || types.isProxy(v) || seen.has(v)) return false;
  return isPlainJsonContainer(v, seen);
}

export function snapArgs(a: unknown): string | null {
  try {
    if (a === undefined) return '';
    if (!isPlainJson(a, new Set())) return null;
    const s = JSON.stringify(a);
    return typeof s === 'string' ? s : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ R3 红队修复辅助 ---------------------------------------------- */

const CASE_FS_CACHE = new Map<string, boolean>();
const BASE_INODE_CACHE = new Map<string, ReadonlySet<string> | null>();
const MAX_BASE_INODE_ENTRIES = 100_000;

/** 大小写折叠 + NFC 规范化（R3-F5）：APFS / NTFS 上的 `tests/LOCKED.test.ts`、`cafe\u0301` 与锁定路径逐字比较的绕过。 */
export const foldPath = (p: string): string => p.normalize('NFC').toLowerCase();

/**
 * 仓库所在文件系统是否大小写不敏感：只读探测一次（`.git` 内任一小写文件名改大写后是否仍存在），
 * 结果按 realRoot 缓存；无法判定时按不敏感处理（fail-closed：多比较一次折叠形态，最坏是误拒）。
 */
export function isCaseInsensitiveFs(realRoot: string): boolean {
  const cached = CASE_FS_CACHE.get(realRoot);
  if (cached !== undefined) return cached;
  let result = true;
  try {
    const gitEntry = path.join(realRoot, '.git');
    const gitDir = lstatSync(gitEntry).isDirectory() ? gitEntry : fsRealpathGitDir(gitEntry);
    const probe = readdirSync(gitDir).find((n) => /[a-z]/.test(n) && n !== n.toUpperCase());
    result = probe === undefined ? true : existsSync(path.join(gitDir, probe.toUpperCase()));
  } catch {
    result = true;
  }
  if (CASE_FS_CACHE.size >= 64) CASE_FS_CACHE.delete(CASE_FS_CACHE.keys().next().value!);
  CASE_FS_CACHE.set(realRoot, result);
  return result;
}

function fsRealpathGitDir(gitFile: string): string {
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitFile, 'utf8'));
  const dir = m?.[1] ? path.resolve(path.dirname(gitFile), m[1]) : path.dirname(gitFile);
  return path.isAbsolute(dir) ? dir : path.join(path.dirname(gitFile), dir);
}

/** 比较用路径：文件系统大小写不敏感时返回折叠形态，否则原样。 */
export const comparablePath = (realRoot: string, p: string): string => (isCaseInsensitiveFs(realRoot) ? foldPath(p) : p);

const gitIndexStamp = (realRoot: string): string => {
  try {
    const st = lstatSync(path.join(realRoot, '.git', 'index'));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'na';
  }
};

/**
 * R3-F2：已跟踪文件的 `dev:ino` 集合（同步 git ls-files，按 index 戳缓存）。git 失败或超上限返回 null（调用方 fail-closed）。
 */
export function listBaseTreeInodes(repoRoot: string): ReadonlySet<string> | null {
  const realRoot = resolveRootRealpath(repoRoot);
  const key = `${realRoot}\0${gitIndexStamp(realRoot)}`;
  if (BASE_INODE_CACHE.has(key)) return BASE_INODE_CACHE.get(key) ?? null;
  let inodes: ReadonlySet<string> | null = null;
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: realRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
    const rels = out.split('\0').filter(Boolean);
    if (rels.length <= MAX_BASE_INODE_ENTRIES) {
      const set = new Set<string>();
      for (const rel of rels) {
        try {
          const st = lstatSync(path.join(realRoot, rel));
          if (st.isFile() && st.ino) set.add(`${st.dev}:${st.ino}`);
        } catch {
          /* 已删未暂存：无 inode */
        }
      }
      inodes = set;
    }
  } catch {
    inodes = null;
  }
  if (BASE_INODE_CACHE.size >= 64) BASE_INODE_CACHE.delete(BASE_INODE_CACHE.keys().next().value!);
  BASE_INODE_CACHE.set(key, inodes);
  return inodes;
}

/**
 * R3-F2 写前判定：目标是 nlink>1 的普通文件且 inode 不在基线树 → 硬链接别名（仓外文件经 `ln` 进仓后用 write 改写）。
 * 基线不可得时同样拒绝（fail-closed）。
 */
export function checkHardlinkAlias(
  realRepoRoot: string,
  resolvedTarget: string,
): { readonly nlink: number; readonly rel: string } | null {
  let st: Stats;
  try {
    st = lstatSync(resolvedTarget);
  } catch {
    return null;
  }
  if (!st.isFile() || st.nlink <= 1) return null;
  const base = listBaseTreeInodes(realRepoRoot);
  if (base && st.ino && base.has(`${st.dev}:${st.ino}`)) return null;
  const rel = normalizePosixPath(path.relative(realRepoRoot, resolvedTarget).replace(/\\/g, '/'));
  return { nlink: st.nlink, rel: rel && !rel.startsWith('..') ? rel : resolvedTarget };
}

export interface ClaimLockedBaseline {
  readonly locked: Readonly<Record<string, string>>;
  readonly forbiddenDirty: readonly string[];
  readonly unitId: string | null;
  /** 测试底座闭包（非测试文件本身）；submit 侧交给既有 verifyTestClosureHashes，仅宿主写前判定比对。 */
  readonly closure?: Readonly<Record<string, string>>;
}

interface BaselineCacheEntry {
  readonly upto: number;
  readonly baseline: ClaimLockedBaseline | null;
}

/** 按存储实例隔离：测试 / 多工作区会复用同一 runId，不能跨库串基线。 */
const CLAIM_BASELINE_CACHE = new WeakMap<object, Map<string, BaselineCacheEntry>>();
const FILE_SHA_CACHE = new Map<string, { readonly stamp: string; readonly sha: string }>();

/** (path, mtime, size, ino) 戳缓存的文件 sha256；锁定闭包可达数千文件，每次派发只对新变更的文件重新读盘。 */
export function sha256FileCached(abs: string): string | null {
  let st: Stats;
  try {
    st = lstatSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  const hit = FILE_SHA_CACHE.get(abs);
  if (hit && hit.stamp === stamp) return hit.sha;
  const sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
  if (FILE_SHA_CACHE.size >= 4096) FILE_SHA_CACHE.delete(FILE_SHA_CACHE.keys().next().value!);
  FILE_SHA_CACHE.set(abs, { stamp, sha });
  return sha;
}

const parseBaselineEvent = (payloadJson: string): ClaimLockedBaseline | null => {
  try {
    const p = JSON.parse(payloadJson) as {
      action?: unknown;
      lockedBaseline?: unknown;
      closureBaseline?: unknown;
      forbiddenDirty?: unknown;
      unitId?: unknown;
    };
    if (p.action !== 'claim_unit' || typeof p.lockedBaseline !== 'object' || p.lockedBaseline === null) return null;
    const locked: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.lockedBaseline as Record<string, unknown>)) {
      if (typeof v === 'string') locked[k] = v;
    }
    const closure: Record<string, string> = {};
    for (const [k, v] of Object.entries((p.closureBaseline ?? {}) as Record<string, unknown>)) {
      if (typeof v === 'string') closure[k] = v;
    }
    const forbiddenDirty = Array.isArray(p.forbiddenDirty) ? p.forbiddenDirty.filter((x): x is string => typeof x === 'string') : [];
    return { locked, forbiddenDirty, unitId: typeof p.unitId === 'string' ? p.unitId : null, closure };
  } catch {
    return null;
  }
};

/**
 * R3-F3：读取最近一次 `claim_unit` checkpoint 持久化的锁定文件 sha256 基线（事件按 seq 递增扫描并缓存）。
 * 尚未 claim（无基线）返回 undefined；事件不可解析返回 null。
 */
export function loadClaimLockedBaseline(
  store: { listEvents(runId: string): readonly { readonly kind: string; readonly payloadJson: string; readonly seq: number }[] },
  runId: string,
): ClaimLockedBaseline | null | undefined {
  const events = store.listEvents(runId);
  const perRun = CLAIM_BASELINE_CACHE.get(store) ?? new Map<string, BaselineCacheEntry>();
  const cached = perRun.get(runId);
  let upto = 0;
  let baseline: ClaimLockedBaseline | null | undefined = cached?.baseline;
  if (cached) upto = cached.upto;
  for (const ev of events) {
    if (ev.seq <= upto) continue;
    upto = ev.seq;
    if (ev.kind !== 'checkpoint') continue;
    const parsed = parseBaselineEvent(ev.payloadJson);
    if (parsed) baseline = parsed;
  }
  if (perRun.size >= 256) perRun.delete(perRun.keys().next().value!);
  perRun.set(runId, { upto, baseline: baseline ?? null });
  CLAIM_BASELINE_CACHE.set(store, perRun);
  return baseline;
}

/**
 * 比对 claim 基线：返回漂移（缺失 / 内容变化）的锁定路径列表；基线本身不存在不视为漂移。
 * `covered`（oracle lockedClosureHashes 的键）中的路径交给既有 submit 时 verifyTestClosureHashes（FIREWALL_BLOCKED，可恢复），不在此抢占。
 */
export function findLockedBaselineDrift(
  repoRoot: string,
  baseline: ClaimLockedBaseline,
  covered: ReadonlySet<string> = new Set(),
  includeClosure = true,
): readonly string[] {
  const drifted: string[] = [];
  const entries = includeClosure ? { ...baseline.closure, ...baseline.locked } : baseline.locked;
  for (const [rel, expected] of Object.entries(entries)) {
    if (covered.has(rel.normalize('NFC'))) continue;
    const sha = sha256FileCached(path.resolve(repoRoot, rel));
    if ((sha ?? '') !== expected) drifted.push(rel);
  }
  return drifted;
}

/** 闭包哈希已覆盖的路径集合（NFC 规范化），供 claim 基线比对排除。 */
export function closureCoveredPaths(
  meta: ReadonlyMap<string, { readonly lockedClosureHashes?: Readonly<Record<string, string>> }>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const m of meta.values()) for (const k of Object.keys(m.lockedClosureHashes ?? {})) out.add(normalizePosixPath(k).normalize('NFC'));
  return out;
}

/**
 * R3-C1/C2：C5 同键去重前的错误文本归一化——剥数字、十六进制哈希、绝对路径、时间戳、行号，
 * 并并入工具名 + 参数形状（键集合），避免每条报错改一个字符就绕开 same-key 计数。
 */
export function normalizeC5Detail(detail: string, tool: string, argsShape: string): string {
  const norm = detail
    .normalize('NFC')
    .replace(/\/(?:[\w.\-@+]+\/)+[\w.\-@+]*/g, '<path>')
    .replace(/\b[0-9a-f]{7,64}\b/gi, '<hash>')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, '<ts>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
  return `${tool}\0${argsShape}\0${norm}`;
}
