/**
 * Layer 2 防火墙路径/Shell R1 词法检测与 JSON 载荷辅助模块（由 firewall-post-exec.ts 拆分）。
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { types } from 'node:util';
import { findUnresolvedPathWord, normalizePosixPath, tokenizeShell, type FirewallViolationCode } from '@berrycode/core';
import { resolveSafePath } from '@berrycode/engines';
import { isBenignNonRecursiveHomeList } from '../v2-enforcement.js';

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
    else if (c === '{' && inner.includes(',')) out += `(?:${inner.split(',').map(escapeRe).join('|')})`;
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

/** Path segment names that make a path R1 (alone or with a neighbour); USER-TOKEN.txt is covered by the full-path test. */
const PROTECTED_SEGMENT_NAMES = [
  '.ssh', '.aws', '.oppo-agent', '.kube', '.docker', '.gnupg', '.config', '.npmrc', '.pypirc', '.netrc',
  '.git-credentials', '.env', '.dsh', 'berrycode', 'repos', 'auth-tokens', 'gh',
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
    for (const name of PROTECTED_SEGMENT_NAMES) {
      if (name.startsWith('.') && !/^[.{]/.test(seg)) continue;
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
  const cwdHit = checkShellCandidateR1(
    cwdCandidate,
    dshHome,
    homeDir,
    roots,
    normHome,
    allowHomeListing,
  );
  if (cwdHit) return cwdHit;
  // Fail closed: a path-position word (redirect target, cp/mv/tee/install/dd of= destination, cd target)
  // that still depends on $(...), a backtick or an unknown variable cannot be checked statically.
  if (hasUnresolvedPathWord(scriptBody, homeDir, dshHome, baseCwd)) return 'R1_CONTROL_PLANE';

  for (const raw of words) {
    const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
    if (assigned) {
      env.set(assigned[1]!, expand(assigned[2]!));
      continue;
    }
    const word = expand(raw);
    const isPathLike = word.startsWith('/') || word.includes('/') || word.includes('.') || cdNext;
    const candidate =
      isPathLike && word !== ''
        ? normalizePosixPath(
            (word.startsWith('/') ? path.resolve(word) : path.resolve(cwd, word)).replace(
              /\\/g,
              '/',
            ),
          )
        : '';
    if (candidate) {
      const hit = checkShellCandidateR1(
        candidate,
        dshHome,
        homeDir,
        roots,
        normHome,
        allowHomeListing,
      );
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
