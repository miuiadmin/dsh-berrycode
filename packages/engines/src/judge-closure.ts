/**
 * 传递式测试底座闭包计算与复核、工作树摘要计算（Layer 1，零 DSH 依赖）。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { execHardenedGit, listDirtyPaths, realpathOf as safeReal, toPosixPath as normPath } from './git-workspace.js';
import {
  extractJsDeps,
  isAbsentFile,
  parsePyRelativeImport,
  pyImportCandidates,
  resolvePyDep,
  unresolvedKeyOf,
  type ResolvedDep,
} from './judge-closure-imports.js';

export interface ClosureVerifyResult {
  readonly ok: boolean;
  readonly tamperedPaths: readonly string[];
  readonly shadowPaths: readonly string[];
  /** 实时重算后出现、但锁定闭包里没有的键（闭包外新增依赖）。 */
  readonly newPaths?: readonly string[];
  /** 锁定闭包里有、实时重算却不再出现的键（依赖消失）。 */
  readonly vanishedPaths?: readonly string[];
  /** 锁定闭包里记录的、仍然解析不到的说明符。 */
  readonly unresolvedSpecs?: readonly string[];
  /** 锁定时缺失、复核时已补齐的依赖（可重锁，不再阻断）。 */
  readonly reLockedPaths?: readonly string[];
  readonly detail?: string;
}

export const MAX_CLOSURE_FILES = 5_000;
/** 解析不到的说明符在闭包里的键前缀；值为 {@link UNRESOLVED_VALUE}。 */
export const UNRESOLVED_PREFIX = 'UNRESOLVED:';
export const UNRESOLVED_VALUE = 'UNRESOLVED';

const ROOT_CONFIG_RE = new RegExp(
  [
    'package\.json',
    'tsconfig(?:\.[^.]+)?\.json',
    '(?:vitest|jest)\.config\.[cm]?[jt]s',
    'pytest\.ini',
    'pyproject\.toml',
    'go\.(?:mod|work)',
    'Cargo\.toml',
    'pnpm-lock\.yaml',
    'package-lock\.json',
    'yarn\.lock',
    '\.env(?:\..+)?',
  ].join('|'),
  'u',
);
/** 根配置文件名判定（整名精确匹配，`.`/`\` 均不计转义差异）。 */
const ROOT_CONFIG_TEST = (name: string): boolean => ROOT_CONFIG_RE.test(name);
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;
const JS_SOURCE_RE = /\.[cm]?[jt]s$/;
const SETUP_FIELD_RE = /(?:setupFiles|setupFilesAfterEnv|globalSetup)\s*:\s*(\[[\s\S]*?\]|['"][^'"]+['"]|[^,\n}\]]+)/g;
const SHADOW_FILE_RE = /(?:conftest\.py|\.[cm]?[jt]sx?$|\.py$|_test\.go$)/i;

function stripJsonc(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ' '))
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (m) => (m[0] === '"' ? m : ''));
}

export const sha256File = (abs: string): string => createHash('sha256').update(readFileSync(abs)).digest('hex');

export const isFile = (p: string): boolean => {
  try {
    if (typeof p !== 'string' || p === '') return false;
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export const isDir = (p: string): boolean => {
  try {
    if (typeof p !== 'string' || p === '') return false;
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export const isSym = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

const hashEntry = (p: string): string => {
  try {
    const st = lstatSync(p);
    return st.isSymbolicLink() ? `L:${readlinkSync(p)}` : st.isFile() ? sha256File(p) : '';
  } catch {
    return '';
  }
};

export const isInsideRoot = (abs: string, root: string): boolean => {
  const r = relative(root, abs);
  return r !== '' && !r.startsWith('..') && !isAbsolute(r);
};

export const toLogical = (p: string, rawRoot: string, absRoot: string): string => {
  const a = resolve(p);
  if (a === rawRoot) return absRoot;
  return isInsideRoot(a, rawRoot) ? join(absRoot, relative(rawRoot, a)) : a;
};

export function walkFiles(
  dir: string,
  absRoot: string,
  onFile: (abs: string, name: string) => void,
  seen = new Set<string>(),
): void {
  const realDir = safeReal(dir);
  if (!existsSync(dir) || (realDir !== absRoot && !isInsideRoot(realDir, absRoot)) || seen.has(realDir)) return;
  seen.add(realDir);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      walkFiles(f, absRoot, onFile, seen);
    } else if (e.isFile()) {
      onFile(f, e.name);
    } else if (e.isSymbolicLink()) {
      try {
        if (statSync(f).isDirectory() && isInsideRoot(safeReal(f), absRoot)) walkFiles(f, absRoot, onFile, seen);
        else onFile(f, e.name);
      } catch {
        onFile(f, e.name);
      }
    }
  }
}

/** 结构候选（按 Node/TS 解析顺序）：原样 → `.js`↔TS 源映射 → 补扩展名 → `index.*`。 */
function moduleCandidates(base: string): string[] {
  const cands = [base];
  if (/\.[cm]?js$/.test(base)) {
    const s = base.replace(/\.[cm]?js$/, '');
    cands.push(`${s}.ts`, `${s}.tsx`, `${s}.mts`, `${s}.cts`, `${s}.d.ts`, `${s}.d.mts`, `${s}.d.cts`);
  }
  for (const ext of JS_EXTS) {
    cands.push(`${base}${ext}`, join(base, `index${ext}`));
  }
  return cands;
}

/** 命中文件即返回；候选**全部明确不存在**才返回 null；权限/超长路径等解析异常直接抛出（不降级为脱锁）。 */
function resolveModuleCandidate(base: string): string | null {
  for (const cand of moduleCandidates(base)) {
    if (!isAbsentFile(cand)) return cand;
  }
  return null;
}

function resolveLocalModule(fromDir: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') return null;
  return resolveModuleCandidate(resolve(fromDir, spec));
}

interface TsconfigResolution {
  readonly baseUrlDir: string | null;
  readonly pathsBaseDir: string;
  readonly paths: Readonly<Record<string, readonly string[]>>;
}

function extractStaticDeps(
  absFile: string,
  resolveSpec: (fromDir: string, spec: string) => string | null,
): { readonly deps: readonly ResolvedDep[]; readonly dynamic: number } {
  const dir = dirname(absFile);
  const ext = extname(absFile).toLowerCase();
  const text = readFileSync(absFile, 'utf8');
  if (ext === '.py') return { deps: extractPyDeps(text, dir), dynamic: 0 };
  if (!JS_SOURCE_RE.test(ext)) return { deps: [], dynamic: 0 };
  return jsDepsOf(dir, text, resolveSpec);
}

/** 通用 Set 构造（避免对流式表达式直接建 Set）。 */
function asSet(values: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const v of values) out.add(v);
  return out;
}

/** JS/TS 静态依赖：`import type` / `export type` 只作闭包覆盖、不参与失败关闭（运行时并不存在）。 */
function jsDepsOf(
  fromDir: string,
  text: string,
  resolveSpec: SpecResolver,
): { readonly deps: readonly ResolvedDep[]; readonly dynamic: number } {
  const { specs, dynamic, declared } = extractJsDeps(text);
  const declaredSet = asSet(declared);
  const deps = specs.map((spec): ResolvedDep => depOf(spec, declaredSet.has(spec), fromDir, resolveSpec));
  return { deps, dynamic };
}

/** 单条 JS 依赖：命中仓内文件即覆盖；解析不到的只有运行时真实存在的说明符才失败关闭（`import type` 除外）。 */
function depOf(spec: string, isDeclared: boolean, fromDir: string, resolveSpec: SpecResolver): ResolvedDep {
  const hit = isAbsolute(spec) ? null : resolveSpec(fromDir, spec);
  if (hit) return { kind: 'file', path: hit };
  return isDeclared ? { kind: 'file', path: '' } : { kind: 'unresolved', spec };
}

/** `depOf` 的「仅类型」占位：不指向任何文件，调用方只用来跳过记录。 */
const isTypeOnlyDep = (dep: ResolvedDep): boolean => dep.kind === 'file' && dep.path === '';

/** python 相对 import 逐行解析；解析不到的模块同样记账为 unresolved（不静默丢弃）。 */
function extractPyDeps(text: string, dir: string): ResolvedDep[] {
  const deps: ResolvedDep[] = [];
  for (const line of text.split('\n')) {
    const imp = parsePyRelativeImport(line);
    if (imp) for (const name of imp.names) deps.push(resolvePyDep(dir, imp, name));
  }
  return deps;
}

function unwrapPkgExport(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return undefined;
  const obj = v as Record<string, unknown>;
  return unwrapPkgExport(obj.default ?? obj.import ?? obj.require ?? Object.values(obj)[0]);
}

function pickTsconfigCandidate(
  base: string,
  relExt: boolean,
  absRoot: string,
  record: (absPath: string, traverse: boolean) => void,
): string | undefined {
  if (relExt && isSym(base) && isDir(base) && !isInsideRoot(safeReal(base), absRoot)) {
    record(base, false);
    return undefined;
  }
  return [base, `${base}.json`, join(base, 'tsconfig.json')].find((c) => isFile(c) || (isSym(c) && !isDir(c)));
}

function resolvePackageTsconfig(
  d: string,
  spec: string,
  absRoot: string,
  record: (absPath: string, traverse: boolean) => void,
): string | undefined {
  const direct = pickTsconfigCandidate(join(d, 'node_modules', spec), false, absRoot, record);
  if (direct) return direct;
  const parts = spec.split('/');
  const pLen = spec.startsWith('@') ? 2 : 1;
  const pkgDir = join(d, 'node_modules', parts.slice(0, pLen).join('/'));
  const pkgJson = join(pkgDir, 'package.json');
  if (!isFile(pkgJson) || !isInsideRoot(safeReal(pkgJson), absRoot)) return undefined;
  try {
    const m = JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: unknown; tsconfig?: unknown; main?: unknown };
    const sub = parts.length > pLen ? `./${parts.slice(pLen).join('/')}` : '.';
    let ex: string | undefined;
    if (typeof m.exports === 'string') {
      ex = sub === '.' ? m.exports : undefined;
    } else if (m.exports && typeof m.exports === 'object') {
      const expObj = m.exports as Record<string, unknown>;
      const fallback = sub === '.' && !Object.keys(expObj).some((k) => k.startsWith('.')) ? expObj : undefined;
      ex = unwrapPkgExport(expObj[sub] ?? expObj[`${sub}.json`] ?? fallback);
    }
    const mainFallback = sub === '.' ? (typeof m.tsconfig === 'string' ? m.tsconfig : typeof m.main === 'string' ? m.main : undefined) : undefined;
    const ep = ex ?? mainFallback;
    return ep ? pickTsconfigCandidate(resolve(pkgDir, ep), false, absRoot, record) : undefined;
  } catch {
    return undefined;
  }
}

function followTsconfigExtends(
  absCfg: string,
  rawRoot: string,
  absRoot: string,
  seenTs: Set<string>,
  record: (absPath: string, traverse: boolean) => void,
): void {
  const real = safeReal(toLogical(absCfg, rawRoot, absRoot));
  if (seenTs.has(real) || !isInsideRoot(real, absRoot) || !isFile(real)) return;
  seenTs.add(real);
  try {
    const j = JSON.parse(stripJsonc(readFileSync(real, 'utf8'))) as { extends?: unknown };
    const exts =
      typeof j.extends === 'string'
        ? [j.extends]
        : Array.isArray(j.extends)
          ? j.extends.filter((x): x is string => typeof x === 'string')
          : [];
    for (const ext of exts) {
      if (ext.startsWith('.')) {
        const hit = pickTsconfigCandidate(resolve(dirname(real), ext), true, absRoot, record);
        if (hit) {
          record(hit, false);
          followTsconfigExtends(hit, rawRoot, absRoot, seenTs, record);
        }
      } else if (!isAbsolute(ext)) {
        for (let d = dirname(real); d === absRoot || isInsideRoot(d, absRoot); d = dirname(d)) {
          const hit = resolvePackageTsconfig(d, ext, absRoot, record);
          if (hit) {
            if (isInsideRoot(safeReal(hit), absRoot)) {
              record(hit, false);
              followTsconfigExtends(hit, rawRoot, absRoot, seenTs, record);
            }
            break;
          }
          if (d === absRoot || dirname(d) === d) break;
        }
      }
    }
  } catch {
    // ignore invalid json
  }
}

function recordRunnerSetupFiles(
  full: string,
  dir: string,
  absRoot: string,
  record: (absPath: string, traverse: boolean) => void,
): void {
  for (const m of readFileSync(full, 'utf8').matchAll(SETUP_FIELD_RE)) {
    for (const q of (m[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)) {
      const raw = q[1] ?? '';
      if (!raw || raw.startsWith('@') || raw.includes('*')) continue;
      const hit = [dir, absRoot]
        .map((b) => (isFile(resolve(b, raw)) ? resolve(b, raw) : resolveLocalModule(b, raw.startsWith('.') ? raw : `./${raw}`)))
        .find(Boolean);
      if (hit) record(hit, true);
    }
  }
}

function recordRunnerPackages(absRoot: string, record: (absPath: string, traverse: boolean) => void): void {
  for (const pkg of ['vitest', 'jest']) {
    const pkgDir = join(absRoot, 'node_modules', pkg);
    const pkgJson = join(pkgDir, 'package.json');
    record(pkgJson, false);
    record(join(absRoot, 'node_modules', '.bin', pkg), false);
    if (!isFile(pkgJson) || !isInsideRoot(safeReal(pkgJson), absRoot)) continue;
    try {
      const m = JSON.parse(readFileSync(pkgJson, 'utf8')) as { bin?: string | Record<string, string>; main?: string };
      const binEps =
        typeof m.bin === 'string' ? [m.bin] : m.bin && typeof m.bin === 'object' ? Object.values(m.bin) : [];
      const eps = [...binEps, ...(typeof m.main === 'string' ? [m.main] : [])];
      for (const ep of eps) {
        if (ep) record(resolve(pkgDir, ep), false);
      }
    } catch {
      // ignore
    }
  }
}

function resolveTsExtendsHit(
  ext: string,
  fromReal: string,
  absRoot: string,
  record: (absPath: string, traverse: boolean) => void,
): string | undefined {
  if (ext.startsWith('.')) return pickTsconfigCandidate(resolve(dirname(fromReal), ext), true, absRoot, record);
  if (isAbsolute(ext)) return undefined;
  for (let d = dirname(fromReal); d === absRoot || isInsideRoot(d, absRoot); d = dirname(d)) {
    const hit = resolvePackageTsconfig(d, ext, absRoot, record);
    if (hit) return isInsideRoot(safeReal(hit), absRoot) ? hit : undefined;
    if (d === absRoot || dirname(d) === d) break;
  }
  return undefined;
}

function buildTsconfigResolution(
  cfgDir: string,
  rawCo: unknown,
  inherited: TsconfigResolution | null,
): TsconfigResolution {
  const co = rawCo && typeof rawCo === 'object' ? (rawCo as { baseUrl?: unknown; paths?: unknown }) : {};
  const ownBase = typeof co.baseUrl === 'string' ? resolve(cfgDir, co.baseUrl) : null;
  const baseUrlDir = ownBase ?? inherited?.baseUrlDir ?? null;
  const ownPaths = parsePathsRecord(co.paths);
  const pathsBaseDir = ownPaths ? (ownBase ?? cfgDir) : (inherited?.pathsBaseDir ?? baseUrlDir ?? cfgDir);
  return { baseUrlDir, pathsBaseDir, paths: ownPaths ?? inherited?.paths ?? {} };
}

function loadTsconfigResolution(
  absCfg: string,
  rawRoot: string,
  absRoot: string,
  cfgCache: Map<string, TsconfigResolution | null>,
  seenTs: Set<string>,
  record: (absPath: string, traverse: boolean) => void,
  depth = 0,
): TsconfigResolution | null {
  const logical = toLogical(absCfg, rawRoot, absRoot);
  const real = safeReal(logical);
  if (isSym(logical) && !isInsideRoot(real, absRoot)) {
    record(logical, false);
    return null;
  }
  if (depth > 10 || !isInsideRoot(real, absRoot) || !isFile(real)) return null;
  if (cfgCache.has(real)) return cfgCache.get(real)!;
  cfgCache.set(real, null);
  record(logical, false);
  followTsconfigExtends(logical, rawRoot, absRoot, seenTs, record);
  try {
    const j = JSON.parse(stripJsonc(readFileSync(real, 'utf8'))) as { extends?: unknown; compilerOptions?: unknown };
    const exts = typeof j.extends === 'string' ? [j.extends] : Array.isArray(j.extends) ? j.extends.filter((x): x is string => typeof x === 'string') : [];
    let inherited: TsconfigResolution | null = null;
    for (const ext of exts) {
      const hit = resolveTsExtendsHit(ext, real, absRoot, record);
      if (hit) inherited = loadTsconfigResolution(hit, rawRoot, absRoot, cfgCache, seenTs, record, depth + 1) ?? inherited;
    }
    const out = buildTsconfigResolution(dirname(real), j.compilerOptions, inherited);
    cfgCache.set(real, out);
    return out;
  } catch {
    return null;
  }
}

function parsePathsRecord(raw: unknown): Readonly<Record<string, readonly string[]>> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string');
  }
  return out;
}

function findNearestTsconfig(fromDir: string, absRoot: string, dirCache: Map<string, string | null>): string | null {
  const trail: string[] = [];
  for (let cur = fromDir; cur === absRoot || isInsideRoot(cur, absRoot); cur = dirname(cur)) {
    if (dirCache.has(cur)) {
      const hit = dirCache.get(cur) ?? null;
      for (const d of trail) dirCache.set(d, hit);
      return hit;
    }
    trail.push(cur);
    const cand = join(cur, 'tsconfig.json');
    if (isFile(cand) || isSym(cand)) {
      for (const d of trail) dirCache.set(d, cand);
      return cand;
    }
    if (cur === absRoot || dirname(cur) === cur) break;
  }
  for (const d of trail) dirCache.set(d, null);
  return null;
}

function matchTsconfigPattern(spec: string, paths: Readonly<Record<string, readonly string[]>>): { targets: readonly string[]; matched: string } {
  let bestLen = -1;
  let targets: readonly string[] = [];
  let matched = '';
  for (const [pat, list] of Object.entries(paths)) {
    const star = pat.indexOf('*');
    if (star < 0 && spec === pat && pat.length > bestLen) {
      bestLen = pat.length;
      targets = list;
      matched = '';
    } else if (star >= 0) {
      const pre = pat.slice(0, star);
      const suf = pat.slice(star + 1);
      if (pre.length >= bestLen && spec.length >= pre.length + suf.length && spec.startsWith(pre) && spec.endsWith(suf)) {
        bestLen = pre.length;
        targets = list;
        matched = spec.slice(pre.length, spec.length - suf.length);
      }
    }
  }
  return { targets, matched };
}

function resolveTsconfigSpecifier(spec: string, res: TsconfigResolution, rawRoot: string, absRoot: string): string | null {
  if (!spec || spec.startsWith('.') || isAbsolute(spec)) return null;
  const inside = (hit: string): boolean => {
    const logical = toLogical(hit, rawRoot, absRoot);
    return isInsideRoot(safeReal(logical), absRoot) || isInsideRoot(logical, absRoot);
  };
  const { targets, matched } = matchTsconfigPattern(spec, res.paths);
  for (const t of targets) {
    const hit = resolveModuleCandidate(resolve(res.pathsBaseDir, t.replace('*', matched)));
    if (hit && inside(hit)) return hit;
  }
  if (res.baseUrlDir) {
    const hit = resolveModuleCandidate(resolve(res.baseUrlDir, spec));
    if (hit && inside(hit)) return hit;
  }
  return null;
}

/** VERIFY 侧实时重算（按锁定键集重扫）：只用于键集双向比对，不把新解析失败写成 UNRESOLVED。 */
function recomputeLiveClosure(repoRoot: string, lockedKeys: readonly string[]): Record<string, string> {
  return scanClosure(repoRoot, testKeysOf(lockedKeys), false).finish();
}

/** 闭包扫描的句柄：`record` 追加入口，`finish` 产出排序后的冻结副本。 */
interface ClosureScan {
  readonly record: (absPath: string, traverse: boolean) => void;
  readonly finish: () => Record<string, string>;
}

/** 单次扫描的不可变上下文。 */
interface ClosureCtx {
  readonly rawRoot: string;
  readonly absRoot: string;
  readonly seenTs: Set<string>;
  readonly tsDirCache: Map<string, string | null>;
  readonly tsCfgCache: Map<string, TsconfigResolution | null>;
  readonly record: (absPath: string, traverse: boolean) => void;
  readonly scanDir: (dir: string) => void;
  readonly resolveSpec: (fromDir: string, spec: string) => string | null;
  readonly recordUnresolved: (fromDir: string, spec: string) => boolean;
}

const isRelativeSpec = (spec: string): boolean =>
  spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || isAbsolute(spec);

/**
 * 一次闭包扫描（LOCK 与 VERIFY 共用同一实现，保证键集可比）。
 * `recordUnresolved` 决定是否把解析不到的说明符写成 `UNRESOLVED:<spec>`。
 */
function scanClosure(repoRoot: string, lockedTestPaths: readonly string[], recordUnresolved: boolean): ClosureScan {
  const hashes: Record<string, string> = {};
  const state = { entryCount: 0 };
  const queue: string[] = [];
  const visited = new Set<string>();
  const ctx = createClosureCtx(repoRoot, state, queue, visited, recordUnresolved, hashes);
  ctx.scanDir(ctx.absRoot);
  recordRunnerPackages(ctx.absRoot, ctx.record);
  const entryCtx = ctx;
  for (const relTest of testKeysOf(lockedTestPaths)) recordTestEntry(relTest, entryCtx);
  pruneStaleUnresolved(hashes, ctx);
  expandClosureQueue(queue, state, ctx);
  return { record: ctx.record, finish: () => sortedClosureCopy(hashes) };
}

const sortedClosureCopy = (hashes: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));

/** 说明符是否命中 tsconfig `paths` 模式（`*` 通配）。 */
function matchesPathsPattern(spec: string, pat: string): boolean {
  const star = pat.indexOf('*');
  if (star < 0) return spec === pat;
  return spec.startsWith(pat.slice(0, star)) && spec.endsWith(pat.slice(star + 1));
}

/** 最近的 tsconfig 里所有 `paths` 模式（未找到配置时为空）。 */
function aliasScopesAt(ctx: Pick<ClosureCtx, 'rawRoot' | 'absRoot' | 'tsDirCache' | 'tsCfgCache' | 'seenTs' | 'record'>, fromDir: string): string[] {
  const cfgPath = findNearestTsconfig(fromDir, ctx.absRoot, ctx.tsDirCache);
  if (!cfgPath) return [];
  const res = loadTsconfigResolution(cfgPath, ctx.rawRoot, ctx.absRoot, ctx.tsCfgCache, ctx.seenTs, ctx.record);
  return res ? Object.keys(res.paths) : [];
}

/** 组装一次扫描的全部位点：record 去重并受 MAX_CLOSURE_FILES 约束，其余位点按 need 顺序引用。 */
function createClosureCtx(
  repoRoot: string,
  state: { entryCount: number },
  queue: string[],
  visited: Set<string>,
  recordUnresolved: boolean,
  hashes: Record<string, string>,
): ClosureCtx {
  const rawRoot = resolve(repoRoot);
  const absRoot = safeReal(repoRoot);
  const seenTs = new Set<string>();
  const tsDirCache = new Map<string, string | null>();
  const tsCfgCache = new Map<string, TsconfigResolution | null>();
  const addEntry = (key: string, value: string): void => {
    if (key in hashes || state.entryCount >= MAX_CLOSURE_FILES) return;
    hashes[key] = value;
    state.entryCount += 1;
  };
  const record = (absPath: string, traverse: boolean): void => {
    if (state.entryCount >= MAX_CLOSURE_FILES) return;
    recordClosureEntry(absPath, traverse, { rawRoot, absRoot, queue, visited, addEntry });
  };
  const base = { rawRoot, absRoot, record, seenTs };
  const mk = createCtxParts({ rawRoot, absRoot, record, seenTs, tsDirCache, tsCfgCache, addEntry, recordUnresolved });
  return { ...base, tsDirCache, tsCfgCache, scanDir: mk.scanDir, resolveSpec: mk.resolveSpec, recordUnresolved: mk.recordUnresolved };
}

/** `createClosureCtx` 的位点分步构造（便于保持语句数与 CC 上限，且避免与闭包捕获的顺序问题）。 */
function createCtxParts(p: {
  readonly rawRoot: string;
  readonly absRoot: string;
  readonly record: (absPath: string, traverse: boolean) => void;
  readonly seenTs: Set<string>;
  readonly tsDirCache: Map<string, string | null>;
  readonly tsCfgCache: Map<string, TsconfigResolution | null>;
  readonly addEntry: (key: string, value: string) => void;
  readonly recordUnresolved: boolean;
}): Pick<ClosureCtx, 'scanDir' | 'resolveSpec' | 'recordUnresolved'> {
  const scope = { rawRoot: p.rawRoot, absRoot: p.absRoot, record: p.record, seenTs: p.seenTs };
  return {
    scanDir: makeDirScanner(scope),
    resolveSpec: makeSpecResolver({
      absRoot: p.absRoot,
      rawRoot: p.rawRoot,
      tsDirCache: p.tsDirCache,
      tsCfgCache: p.tsCfgCache,
      seenTs: p.seenTs,
      record: p.record,
    }),
    recordUnresolved: (fromDir, spec) => {
      if (!p.recordUnresolved || !isInRepoUnresolved(spec, fromDir, p.absRoot)) return false;
      p.addEntry(unresolvedKeyOf(spec), UNRESOLVED_VALUE);
      return true;
    },
  };
}

/**
 * 只有仍落在仓内的相对路径（`./` `../`，或仓外绝对路径）解析不到才算脱锁：
 * 裸包 / `node:` 由 lockfile 与 node_modules 管理，不进闭包键集。
 */
function isInRepoUnresolved(spec: string, fromDir: string, absRoot: string): boolean {
  if (!isRelativeSpec(spec)) return false;
  const target = resolve(fromDir, spec);
  return isInsideRoot(safeReal(target), absRoot) || isInsideRoot(target, absRoot) || !target.startsWith(dirname(absRoot));
}

/** 记录一个文件：真实路径与（仓内）逻辑路径各记一条；符号链接逃逸记 `SYMLINK_ESCAPE`；可遍历文件入队。 */
function recordClosureEntry(
  absPath: string,
  traverse: boolean,
  ctx: {
    readonly rawRoot: string;
    readonly absRoot: string;
    readonly queue: string[];
    readonly visited: Set<string>;
    readonly addEntry: (key: string, value: string) => void;
  },
): void {
  const { rawRoot, absRoot, queue, visited, addEntry } = ctx;
  const logicalAbs = toLogical(absPath, rawRoot, absRoot);
  const logicalInside = isInsideRoot(logicalAbs, absRoot);
  const real = safeReal(logicalAbs);
  if (!isInsideRoot(real, absRoot) || !isFile(real)) {
    if (logicalInside) recordEscape(logicalAbs, real, absRoot, addEntry);
    return;
  }
  const sha = sha256File(real);
  addEntry(normPath(relative(absRoot, real)), sha);
  if (logicalInside) addEntry(normPath(relative(absRoot, logicalAbs)), sha);
  if (traverse && !visited.has(real)) {
    visited.add(real);
    queue.push(real);
  }
}

/** 逻辑路径在仓内、真实路径在仓外（或非普通文件）时记 `SYMLINK_ESCAPE`；文件本就缺失时留给键集比对兜底。 */
function recordEscape(logicalAbs: string, real: string, absRoot: string, addEntry: (key: string, value: string) => void): void {
  try {
    const st = lstatSync(logicalAbs);
    if (st.isSymbolicLink() || (!isInsideRoot(real, absRoot) && st.isFile())) addEntry(normPath(relative(absRoot, logicalAbs)), 'SYMLINK_ESCAPE');
  } catch {
    // ENOENT
  }
}

/** 说明符解析器：命中仓内文件返回绝对路径，落空返回 null。 */
type SpecResolver = (fromDir: string, spec: string) => string | null;

/** 解析一条说明符：相对路径先走本地解析，其余再走最近的 tsconfig paths/baseUrl；都落空返回 null。 */
function makeSpecResolver(ctx: {
  readonly absRoot: string;
  readonly rawRoot: string;
  readonly tsDirCache: Map<string, string | null>;
  readonly tsCfgCache: Map<string, TsconfigResolution | null>;
  readonly seenTs: Set<string>;
  readonly record: (absPath: string, traverse: boolean) => void;
}): SpecResolver {
  return (fromDir, spec) => {
    const local = resolveLocalModule(fromDir, spec);
    if (local || isRelativeSpec(spec)) return local;
    const cfgPath = findNearestTsconfig(fromDir, ctx.absRoot, ctx.tsDirCache);
    if (!cfgPath) return null;
    const res = loadTsconfigResolution(cfgPath, ctx.rawRoot, ctx.absRoot, ctx.tsCfgCache, ctx.seenTs, ctx.record);
    return res ? resolveTsconfigSpecifier(spec, res, ctx.rawRoot, ctx.absRoot) : null;
  };
}

/** 目录扫描：tsconfig extends、runner 配置（可遍历）与其 setupFiles/globalSetup。 */
function makeDirScanner(ctx: {
  readonly rawRoot: string;
  readonly absRoot: string;
  readonly seenTs: Set<string>;
  readonly record: (absPath: string, traverse: boolean) => void;
}): (dir: string) => void {
  return (dir) => {
    const { rawRoot, absRoot, seenTs, record } = ctx;
    const realDir = safeReal(dir);
    if (!existsSync(dir) || (realDir !== absRoot && !isInsideRoot(realDir, absRoot))) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!(e.isFile() || e.isSymbolicLink()) || !ROOT_CONFIG_TEST(e.name)) continue;
      const full = join(dir, e.name);
      const isRunnerCfg = /^(?:vitest|jest)\.config\.[cm]?[jt]s$/.test(e.name);
      record(full, isRunnerCfg);
      if (/^tsconfig(?:\.[^.]+)?\.json$/i.test(e.name)) followTsconfigExtends(full, rawRoot, absRoot, seenTs, record);
      if (isRunnerCfg && isFile(full) && isInsideRoot(safeReal(full), absRoot)) recordRunnerSetupFiles(full, dir, absRoot, record);
    }
  };
}

/** 记录一个锁定测试文件，并从其目录向上逐级扫描配置与 conftest.py。 */
function recordTestEntry(relTest: string, ctx: Pick<ClosureCtx, 'rawRoot' | 'absRoot' | 'record' | 'scanDir'>): void {
  const { rawRoot, absRoot, record, scanDir } = ctx;
  const absTest = isAbsolute(relTest) ? toLogical(relTest, rawRoot, absRoot) : resolve(absRoot, relTest);
  record(absTest, true);
  for (let cur = dirname(absTest); cur === absRoot || isInsideRoot(cur, absRoot); cur = dirname(cur)) {
    scanDir(cur);
    record(join(cur, 'conftest.py'), true);
    if (cur === absRoot || dirname(cur) === cur) break;
  }
}

/** 把队列里所有可遍历源文件展开完（受 MAX_CLOSURE_FILES 约束），命中文件继续入队。 */
function expandClosureQueue(queue: string[], state: { entryCount: number }, ctx: ClosureCtx): void {
  let guard = 0;
  while (queue.length > 0 && state.entryCount < MAX_CLOSURE_FILES && guard < MAX_CLOSURE_FILES * 4) {
    const abs = queue.shift();
    if (abs === undefined) break;
    drainQueue(abs, ctx);
    guard += 1;
  }
}

/** 展开一个源文件的静态依赖：命中文件交给 `record`（会继续遍历），解析不到的说明符记 `UNRESOLVED:<spec>`。 */
function drainQueue(abs: string, ctx: Pick<ClosureCtx, 'resolveSpec' | 'record' | 'recordUnresolved'>): void {
  for (const dep of extractStaticDeps(abs, ctx.resolveSpec).deps) {
    if (isTypeOnlyDep(dep)) continue;
    if (dep.kind === 'file') ctx.record(dep.path, true);
    else ctx.recordUnresolved(dirname(abs), dep.spec);
  }
}

/** 静态计算传递式测试底座闭包 SHA-256 哈希表（仓内相对路径 -> hex；解析不到的说明符 -> `UNRESOLVED`）。 */
export function computeTestClosureHashes(repoRoot: string, lockedTestPaths: readonly string[]): Record<string, string> {
  return scanClosure(repoRoot, lockedTestPaths, true).finish();
}

/** 复核锁定闭包每一项 SHA-256，并可选检查指定测试目录无未登记遮蔽文件。 */
export function verifyTestClosureHashes(
  repoRoot: string,
  lockedClosureHashes: Readonly<Record<string, string>>,
  knownShadowCheckDirs?: readonly string[],
  extraClosureDirs?: readonly string[],
): ClosureVerifyResult {
  const rawRoot = resolve(repoRoot);
  const absRoot = safeReal(repoRoot);
  const tamperedPaths: string[] = [];
  const shadowPaths: string[] = [];
  const recordedUnresolved: string[] = [];
  for (const [rel, expected] of Object.entries(lockedClosureHashes)) {
    if (rel.startsWith(UNRESOLVED_PREFIX)) recordedUnresolved.push(rel.slice(UNRESOLVED_PREFIX.length));
    else if (!isClosureEntryIntact(absRoot, rel, expected)) tamperedPaths.push(normPath(rel));
  }
  const testKeys: string[] = [];
  for (const k of Object.keys(lockedClosureHashes)) {
    if (!k.startsWith(UNRESOLVED_PREFIX)) testKeys.push(normPath(k));
  }
  // 展期口径：锁时缺失的仓内依赖若此刻已在（宿主/unit 在锁定后补齐），按可重锁放行并记入 `reLockedPaths`；
  // 只有仍然缺失的才失败关闭。build 产物另走 `judge-closure-relock.relockResolvedUnresolved`（宿主在 build 后重锁）。
  const unresolvedSpecs: string[] = [];
  const reLocked: string[] = [];
  for (const spec of recordedUnresolved) {
    if (isSpecPresentNow(absRoot, spec, testKeys)) reLocked.push(normPath(spec));
    else unresolvedSpecs.push(spec);
  }
  const mergedDirs = [...(extraClosureDirs ?? [])];
  for (const rel of testKeys) mergedDirs.push(dirname(rel));
  const recorded = new Set(Object.keys(lockedClosureHashes).map(normPath));
  for (const rel of collectShadowPaths(rawRoot, absRoot, knownShadowCheckDirs, recorded)) shadowPaths.push(rel);
  const movedSet = new Set<string>();
  for (const spec of recordedUnresolved) movedSet.add(normPath(spec));
  const keys = diffClosureKeys(repoRoot, lockedClosureHashes, tamperedPaths.length > 0 || shadowPaths.length > 0, mergedDirs, movedSet);
  const full: ViolationBuckets = {
    tamperedPaths,
    shadowPaths,
    newPaths: keys.newPaths,
    vanishedPaths: keys.vanishedPaths,
    unresolvedSpecs,
  };
  const clean = closureIsClean(full);
  const extra = reLocked.length > 0 ? { reLockedPaths: [...reLocked].sort((a, b) => a.localeCompare(b)) } : {};
  if (!clean) return { ok: false, ...presentBuckets(full), ...extra, detail: closureViolationDetail(full) };
  return { ok: true, ...presentBuckets(full), ...extra };
}

/** 复核结果里的违规桶（空桶在返回对象里省略，保持既有返回形状）。 */
interface ViolationBuckets {
  readonly tamperedPaths: readonly string[];
  readonly shadowPaths: readonly string[];
  readonly newPaths: readonly string[];
  readonly vanishedPaths: readonly string[];
  readonly unresolvedSpecs: readonly string[];
}

/** 只保留非空桶：全部干净时返回对象与历史形状 `{ ok, tamperedPaths: [], shadowPaths: [] }` 一致。 */
function presentBuckets(b: ViolationBuckets): Pick<ClosureVerifyResult, 'tamperedPaths' | 'shadowPaths'> & Partial<ViolationBuckets> {
  const out: { -readonly [K in keyof ViolationBuckets]?: ViolationBuckets[K] } = {
    tamperedPaths: b.tamperedPaths,
    shadowPaths: b.shadowPaths,
  };
  if (b.newPaths.length > 0) out.newPaths = b.newPaths;
  if (b.vanishedPaths.length > 0) out.vanishedPaths = b.vanishedPaths;
  if (b.unresolvedSpecs.length > 0) out.unresolvedSpecs = b.unresolvedSpecs;
  return out as Pick<ClosureVerifyResult, 'tamperedPaths' | 'shadowPaths'> & Partial<ViolationBuckets>;
}

/** 复核通过的唯一条件：无篡改、无遮蔽、键集双向一致、且没有锁定时就已解析不到的说明符。 */
function closureIsClean(out: {
  readonly tamperedPaths: readonly string[];
  readonly shadowPaths: readonly string[];
  readonly newPaths: readonly string[];
  readonly vanishedPaths: readonly string[];
  readonly unresolvedSpecs: readonly string[];
}): boolean {
  if (out.unresolvedSpecs.length > 0) return false;
  return out.tamperedPaths.length + out.shadowPaths.length + out.newPaths.length + out.vanishedPaths.length === 0;
}

/** 锁定时记作 `UNRESOLVED` 的说明符现在是否已能解析（仓根相对或仓内相对两种基准都试，命中即可）。 */
export function resolvePathForProbe(repoRoot: string, spec: string): string[] {
  const absRoot = safeReal(repoRoot);
  return [String(resolveModuleCandidate(resolve(dirname(absRoot), spec))), String(resolveModuleCandidate(resolve(absRoot, spec)))];
}

/** 说明符现在是否已能解析：以测试文件所在目录（仓的父目录下的 `repo/` → 仓根相对）为基准逐个候选探测。 */
export function isSpecPresentNow(absRoot: string, spec: string, testKeys: readonly string[]): boolean {

  if (spec.startsWith('PY:')) return isPySpecResolvable(spec, absRoot);
  for (const key of testKeys) {
    for (const cand of moduleCandidates(resolve(absRoot, dirname(safeReal(resolve(absRoot, key))), spec))) {
      if (isFile(cand)) return true;
    }
  }
  for (const cand of moduleCandidates(resolve(absRoot, spec))) {
    if (isFile(cand)) return true;
  }
  return false;
}

/** 单条锁定项的现状：必须仍在仓内、仍是文件、SHA 与锁定值一致（`SYMLINK_ESCAPE` 等记号值永远视为已损坏）。 */
function isClosureEntryIntact(absRoot: string, rel: string, expected: string): boolean {
  const real = safeReal(resolve(absRoot, rel));
  return isInsideRoot(real, absRoot) && isFile(real) && sha256File(real) === expected;
}

/** 指定测试目录下未登记的遮蔽文件（与指向仓外的符号链接）。 */
function collectShadowPaths(
  rawRoot: string,
  absRoot: string,
  dirs: readonly string[] | undefined,
  recorded: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const d of dirs ?? []) {
    const logicalDir = isAbsolute(d) ? toLogical(d, rawRoot, absRoot) : resolve(absRoot, d);
    const dirReal = safeReal(logicalDir);
    if (dirReal === absRoot || isInsideRoot(dirReal, absRoot)) {
      walkFiles(dirReal, absRoot, (full, name) => {
        const rel = normPath(relative(absRoot, full));
        if ((isSym(full) && !isInsideRoot(safeReal(full), absRoot)) || (SHADOW_FILE_RE.test(name) && !recorded.has(rel))) out.push(rel);
      });
    } else if (logicalDir === absRoot || isInsideRoot(logicalDir, absRoot)) {
      out.push(normPath(relative(absRoot, logicalDir)));
    }
  }
  return out;
}

/**
 * 键集完整性：实时重算闭包，与锁定键集双向比对——闭包外新增依赖（新键）与旧键消失都判失败关闭。
 * 调用方传入 `alreadyFailing`（逐项校验/遮蔽检查已判死）时跳过重算：结论已定，不必再付整棵闭包的读盘成本。
 */
function diffClosureKeys(
  repoRoot: string,
  locked: Readonly<Record<string, string>>,
  alreadyFailing: boolean,
  extraDirs: readonly string[],
  resolvedSinceLock: ReadonlySet<string> = new Set<string>(),
): { readonly newPaths: readonly string[]; readonly vanishedPaths: readonly string[] } {
  if (Object.keys(locked).length === 0) return { newPaths: [], vanishedPaths: [] };
  const lockedKeys = testKeysOf(Object.keys(locked));
  const live = recomputeLiveClosure(repoRoot, lockedKeys);
  const liveKeys = Object.keys(live);
  const roots = closureDirectories(lockedKeys, extraDirs);
  const addedKeys = liveKeys
    .filter((k) => lockedKeys.indexOf(k) < 0 && roots.has(dirname(normPath(k))) && !resolvedSinceLock.has(normPath(k)))
    .filter((k) => !isConfigLikePath(k))
    .sort((a, b) => a.localeCompare(b));
  const vanishedPaths: string[] = [];
  for (const k of lockedKeys) {
    if (liveKeys.indexOf(k) >= 0) continue;
    if (isVanishedEntry(repoRoot, k, locked[k] ?? '')) vanishedPaths.push(k);
  }
  vanishedPaths.sort((a, b) => a.localeCompare(b));
  return { newPaths: addedKeys, vanishedPaths };
}

/** 配置/清单类文件（package.json、tsconfig*、lockfile…）：命中它们只是配置可达性差异，不算「新增依赖」。 */
const isConfigLikePath = (rel: string): boolean => ROOT_CONFIG_TEST(normPath(rel).slice(normPath(rel).lastIndexOf('/') + 1));

/**
 * 锁定闭包里出现过的目录集合：只有新增依赖落进这些目录，才代表「闭包内某个文件的依赖图被改写」；
 * 落了新文件到完全无关的目录（新建测试、构建产物等）不算闭包外新增依赖——目录里的既有文件要么本身
 * 在闭包里，要么由其哈希覆盖的父文件决定，后者显式重算测试时同样可见。
 */
function closureDirectories(keys: readonly string[], extraDirs: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const k of keys) dirs.add(dirname(normPath(k)));
  for (const d of extraDirs) dirs.add(normPath(d).replace(/\/+$/, ''));
  return dirs;
}

/**
 * 旧键现在仍读得到（仓内文件、可读）→ 说明只是没被扫描到，键集差异成立；
 * 已删除/移出的文件由逐项校验报 tampered。
 */
function isVanishedEntry(repoRoot: string, key: string, expected: string): boolean {
  const real = safeReal(resolve(safeReal(repoRoot), key));
  return expected !== '' && isFile(real) && sha256File(real).length > 0;
}

/** 锁定键集里的真实文件键（排除 `UNRESOLVED:` 记号）；VERIFY 侧实时重算的根就是它。 */
const testKeysOf = (keys: readonly string[]): string[] => keys.filter((k) => !k.startsWith(UNRESOLVED_PREFIX));

/** 去除过期的 UNRESOLVED 条目：该说明符在实时环境里已经能解析（模块被补上）时，锁定键不再代表现状。 */
function pruneStaleUnresolved(hashes: Record<string, string>, ctx: ClosureCtx): void {
  for (const key of Object.keys(hashes)) {
    if (!key.startsWith(UNRESOLVED_PREFIX) || hashes[key] !== UNRESOLVED_VALUE) continue;
    const spec = key.slice(UNRESOLVED_PREFIX.length);
    if (isStaleUnresolved(spec, ctx)) delete hashes[key];
  }
}

/** JS/TS 说明符按仓根重新解析（相对说明符的基准目录由此归一到仓根，只用于判断「是否已补上」）。 */
function isStaleUnresolved(spec: string, ctx: ClosureCtx): boolean {
  if (spec.startsWith('PY:')) return isPySpecResolvable(spec, ctx.absRoot);
  return ctx.resolveSpec(ctx.absRoot, spec) !== null || resolveModuleCandidate(resolve(ctx.absRoot, spec)) !== null;
}

/** python 相对说明符按仓根解析：命中 `<name>.py` / `<name>/__init__.py` 即视为已补上。 */
function isPySpecResolvable(spec: string, absRoot: string): boolean {
  const name = spec.slice('PY:'.length).replace(/^\.+/, '');
  return pyImportCandidates(absRoot, { depth: 1, module: name, names: [name] }, name).some(isFile);
}

function closureViolationDetail(out: {
  readonly tamperedPaths: readonly string[];
  readonly shadowPaths: readonly string[];
  readonly newPaths: readonly string[];
  readonly vanishedPaths: readonly string[];
  readonly unresolvedSpecs: readonly string[];
}): string {
  const parts = [
    ...(out.tamperedPaths.length ? [`tampered: ${out.tamperedPaths.join(', ')}`] : []),
    ...(out.newPaths.length ? [`new deps outside locked closure: ${out.newPaths.join(', ')}`] : []),
    ...(out.vanishedPaths.length ? [`missing from live closure: ${out.vanishedPaths.join(', ')}`] : []),
    ...(out.unresolvedSpecs.length ? [`unresolved imports (re-lock required): ${out.unresolvedSpecs.join(', ')}`] : []),
    ...(out.shadowPaths.length ? [`shadow: ${out.shadowPaths.join(', ')}`] : []),
  ];
  return `Test closure violation (${parts.join('; ')})`;
}

/** 统一工作树摘要：HEAD + 排序后的 dirty 状态/路径/内容 SHA；`throwOnError` 供调用方自行降级。 */
export async function computeWorktreeDigest(repoRoot: string, skipIgnored = false, throwOnError = false): Promise<string> {
  const absRoot = safeReal(repoRoot);
  const hashDir = (): string => {
    const h = createHash('sha256');
    walkFiles(absRoot, absRoot, (f) => {
      h.update(normPath(relative(absRoot, f))).update('\0').update(hashEntry(f)).update('\n');
    });
    return h.digest('hex');
  };
  if (!existsSync(join(absRoot, '.git'))) return hashDir();
  try {
    const [head, dirty] = await Promise.all([execHardenedGit(absRoot, ['rev-parse', '--verify', 'HEAD']), listDirtyPaths(absRoot)]);
    const h = createHash('sha256').update(head.exitCode === 0 ? head.stdout.trim() : '<unborn>').update('\0');
    const sorted = [...dirty].sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status));
    for (const d of sorted) {
      if (!skipIgnored || d.status !== '!') {
        h.update(d.status).update('\0').update(d.path).update('\0').update(hashEntry(resolve(absRoot, d.path))).update('\n');
      }
    }
    return h.digest('hex');
  } catch (err) {
    if (throwOnError) throw err;
    return hashDir();
  }
}
