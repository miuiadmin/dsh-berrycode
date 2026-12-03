/**
 * 传递式测试底座闭包计算与复核、工作树摘要计算（Layer 1，零 DSH 依赖）。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { execHardenedGit, listDirtyPaths, realpathOf as safeReal, toPosixPath as normPath } from './git-workspace.js';

export interface ClosureVerifyResult {
  readonly ok: boolean;
  readonly tamperedPaths: readonly string[];
  readonly shadowPaths: readonly string[];
  readonly detail?: string;
}

export const MAX_CLOSURE_FILES = 5_000;

const ROOT_CONFIG_RE =
  /^(?:package\.json|tsconfig(?:\.[^.]+)?\.json|(?:vitest|jest)\.config\.[cm]?[jt]s|pytest\.ini|pyproject\.toml|go\.(?:mod|work)|Cargo\.toml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|\.env(?:\..+)?)$/;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;
const JS_STATIC_IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const JS_CALL_IMPORT_RE = /(?:require|import)\s*\(\s*(?:['"]([^'"]+)['"]|`([^`]+)`)\s*(?:,|\))/g;
const PY_REL_IMPORT_RE = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm;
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
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export const isDir = (p: string): boolean => {
  try {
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

function resolveModuleCandidate(base: string): string | null {
  const cands = [base];
  if (/\.[cm]?js$/.test(base)) {
    const s = base.replace(/\.[cm]?js$/, '');
    cands.push(`${s}.ts`, `${s}.tsx`, `${s}.mts`, `${s}.cts`, `${s}.d.ts`, `${s}.d.mts`, `${s}.d.cts`);
  }
  for (const ext of JS_EXTS) cands.push(`${base}${ext}`, join(base, `index${ext}`));
  return cands.find(isFile) ?? null;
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

function extractJsSpecifiers(text: string): string[] {
  const specs: string[] = [];
  for (const m of text.matchAll(JS_STATIC_IMPORT_RE)) {
    if (m[1]) specs.push(m[1]);
  }
  for (const m of text.matchAll(JS_CALL_IMPORT_RE)) {
    if (m[1]) specs.push(m[1]);
    else if (m[2] && !m[2].includes('${')) specs.push(m[2]);
  }
  return specs;
}

function extractStaticDeps(absFile: string, resolveAlias?: (fromDir: string, spec: string) => string | null): string[] {
  const deps: string[] = [];
  const dir = dirname(absFile);
  const ext = extname(absFile).toLowerCase();
  const text = readFileSync(absFile, 'utf8');
  if (ext === '.py') {
    for (const m of text.matchAll(PY_REL_IMPORT_RE)) {
      let anchor = dir;
      for (let i = 1; i < (m[1] ?? '.').length; i += 1) anchor = dirname(anchor);
      const targets = (m[2] ?? '').trim()
        ? [(m[2] as string).trim().replace(/\./g, '/')]
        : (m[3] ?? '')
            .split(',')
            .map((s) => s.trim().split(/\s+/)[0] ?? '')
            .filter(Boolean);
      for (const t of targets) {
        const hit = [join(anchor, `${t}.py`), join(anchor, t, '__init__.py')].find(isFile);
        if (hit) deps.push(hit);
      }
    }
  } else if (/\.[cm]?[jt]sx?$/.test(ext)) {
    for (const spec of extractJsSpecifiers(text)) {
      const hit = resolveLocalModule(dir, spec) ?? resolveAlias?.(dir, spec) ?? null;
      if (hit) deps.push(hit);
    }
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

/** 静态计算传递式测试底座闭包 SHA-256 哈希表（仓内相对路径 -> hex）。 */
export function computeTestClosureHashes(repoRoot: string, lockedTestPaths: readonly string[]): Record<string, string> {
  const rawRoot = resolve(repoRoot);
  const absRoot = safeReal(repoRoot);
  const hashes: Record<string, string> = {};
  const queue: string[] = [];
  const visited = new Set<string>();
  const seenTs = new Set<string>();
  const tsDirCache = new Map<string, string | null>();
  const tsCfgCache = new Map<string, TsconfigResolution | null>();
  let entryCount = 0;

  const record = (absPath: string, traverse: boolean): void => {
    if (entryCount >= MAX_CLOSURE_FILES) return;
    const logicalAbs = toLogical(absPath, rawRoot, absRoot);
    const logicalInside = isInsideRoot(logicalAbs, absRoot);
    const real = safeReal(logicalAbs);
    if (!isInsideRoot(real, absRoot) || !isFile(real)) {
      if (logicalInside) {
        try {
          const st = lstatSync(logicalAbs);
          if (st.isSymbolicLink() || (!isInsideRoot(real, absRoot) && st.isFile())) {
            const lRel = normPath(relative(absRoot, logicalAbs));
            if (!(lRel in hashes)) entryCount += 1;
            hashes[lRel] = 'SYMLINK_ESCAPE';
          }
        } catch {
          // ENOENT
        }
      }
      return;
    }
    const sha = sha256File(real);
    const rel = normPath(relative(absRoot, real));
    if (!(rel in hashes)) {
      if (entryCount >= MAX_CLOSURE_FILES) return;
      hashes[rel] = sha;
      entryCount += 1;
    }
    if (logicalInside) {
      const lRel = normPath(relative(absRoot, logicalAbs));
      if (!(lRel in hashes) && entryCount < MAX_CLOSURE_FILES) {
        hashes[lRel] = sha;
        entryCount += 1;
      }
    }
    if (traverse && !visited.has(real)) {
      visited.add(real);
      queue.push(real);
    }
  };

  const resolveAlias = (fromDir: string, spec: string): string | null => {
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..' || isAbsolute(spec)) return null;
    const cfgPath = findNearestTsconfig(fromDir, absRoot, tsDirCache);
    if (!cfgPath) return null;
    const res = loadTsconfigResolution(cfgPath, rawRoot, absRoot, tsCfgCache, seenTs, record);
    return res ? resolveTsconfigSpecifier(spec, res, rawRoot, absRoot) : null;
  };

  const scanDir = (dir: string): void => {
    const realDir = safeReal(dir);
    if (!existsSync(dir) || (realDir !== absRoot && !isInsideRoot(realDir, absRoot))) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!(e.isFile() || e.isSymbolicLink()) || !ROOT_CONFIG_RE.test(e.name)) continue;
      const full = join(dir, e.name);
      const isRunnerCfg = /^(?:vitest|jest)\.config\.[cm]?[jt]s$/.test(e.name);
      record(full, isRunnerCfg);
      if (/^tsconfig(?:\.[^.]+)?\.json$/i.test(e.name)) followTsconfigExtends(full, rawRoot, absRoot, seenTs, record);
      if (isRunnerCfg && isFile(full) && isInsideRoot(safeReal(full), absRoot)) {
        recordRunnerSetupFiles(full, dir, absRoot, record);
      }
    }
  };

  scanDir(absRoot);
  recordRunnerPackages(absRoot, record);

  for (const relTest of lockedTestPaths) {
    const absTest = isAbsolute(relTest) ? toLogical(relTest, rawRoot, absRoot) : resolve(absRoot, relTest);
    record(absTest, true);
    for (let cur = dirname(absTest); cur === absRoot || isInsideRoot(cur, absRoot); cur = dirname(cur)) {
      scanDir(cur);
      record(join(cur, 'conftest.py'), true);
      if (cur === absRoot || dirname(cur) === cur) break;
    }
  }
  while (queue.length > 0 && entryCount < MAX_CLOSURE_FILES) {
    for (const dep of extractStaticDeps(queue.shift() as string, resolveAlias)) record(dep, true);
  }
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
}

/** 复核锁定闭包每一项 SHA-256，并可选检查指定测试目录无未登记遮蔽文件。 */
export function verifyTestClosureHashes(
  repoRoot: string,
  lockedClosureHashes: Readonly<Record<string, string>>,
  knownShadowCheckDirs?: readonly string[],
): ClosureVerifyResult {
  const rawRoot = resolve(repoRoot);
  const absRoot = safeReal(repoRoot);
  const tamperedPaths: string[] = [];
  const shadowPaths: string[] = [];
  for (const [rel, expected] of Object.entries(lockedClosureHashes)) {
    const real = safeReal(resolve(absRoot, rel));
    if (!isInsideRoot(real, absRoot) || !isFile(real) || sha256File(real) !== expected) {
      tamperedPaths.push(normPath(rel));
    }
  }
  if (knownShadowCheckDirs) {
    const recorded = new Set(Object.keys(lockedClosureHashes).map(normPath));
    for (const d of knownShadowCheckDirs) {
      const logicalDir = isAbsolute(d) ? toLogical(d, rawRoot, absRoot) : resolve(absRoot, d);
      const dirReal = safeReal(logicalDir);
      if (dirReal === absRoot || isInsideRoot(dirReal, absRoot)) {
        walkFiles(dirReal, absRoot, (full, name) => {
          const rel = normPath(relative(absRoot, full));
          if ((isSym(full) && !isInsideRoot(safeReal(full), absRoot)) || (SHADOW_FILE_RE.test(name) && !recorded.has(rel))) {
            shadowPaths.push(rel);
          }
        });
      } else if (logicalDir === absRoot || isInsideRoot(logicalDir, absRoot)) {
        shadowPaths.push(normPath(relative(absRoot, logicalDir)));
      }
    }
  }
  if (tamperedPaths.length === 0 && shadowPaths.length === 0) return { ok: true, tamperedPaths, shadowPaths };
  const parts = [
    ...(tamperedPaths.length ? [`tampered: ${tamperedPaths.join(', ')}`] : []),
    ...(shadowPaths.length ? [`shadow: ${shadowPaths.join(', ')}`] : []),
  ];
  return { ok: false, tamperedPaths, shadowPaths, detail: `Test closure violation (${parts.join('; ')})` };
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
