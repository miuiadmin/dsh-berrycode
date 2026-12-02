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

const ROOT_CONFIG_RE =
  /^(?:package\.json|tsconfig(?:\.[^.]+)?\.json|(?:vitest|jest)\.config\.[cm]?[jt]s|pytest\.ini|pyproject\.toml|go\.(?:mod|work)|Cargo\.toml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|\.env(?:\..+)?)$/;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;
const JS_IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const PY_REL_IMPORT_RE = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm;
const SETUP_FIELD_RE = /(?:setupFiles|setupFilesAfterEnv|globalSetup)\s*:\s*(\[[\s\S]*?\]|['"][^'"]+['"]|[^,\n}\]]+)/g;
const SHADOW_FILE_RE = /(?:conftest\.py|\.[cm]?[jt]sx?$|\.py$|_test\.go$)/i;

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

function resolveLocalModule(fromDir: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') return null;
  const base = resolve(fromDir, spec);
  const cands = [base];
  if (/\.[cm]?js$/.test(base)) {
    const s = base.replace(/\.[cm]?js$/, '');
    cands.push(`${s}.ts`, `${s}.tsx`, `${s}.mts`, `${s}.cts`);
  }
  for (const ext of JS_EXTS) cands.push(`${base}${ext}`, join(base, `index${ext}`));
  return cands.find(isFile) ?? null;
}

function extractStaticDeps(absFile: string): string[] {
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
    for (const m of text.matchAll(JS_IMPORT_RE)) {
      const hit = resolveLocalModule(dir, m[1] ?? m[2] ?? '');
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
    const cleanJson = readFileSync(real, 'utf8')
      .replace(/^\uFEFF/, '')
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''))
      .replace(/,\s*([}\]])/g, '$1');
    const j = JSON.parse(cleanJson) as { extends?: unknown };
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

/** 静态计算传递式测试底座闭包 SHA-256 哈希表（仓内相对路径 -> hex）。 */
export function computeTestClosureHashes(repoRoot: string, lockedTestPaths: readonly string[]): Record<string, string> {
  const rawRoot = resolve(repoRoot);
  const absRoot = safeReal(repoRoot);
  const hashes: Record<string, string> = {};
  const queue: string[] = [];
  const visited = new Set<string>();
  const seenTs = new Set<string>();

  const record = (absPath: string, traverse: boolean): void => {
    const logicalAbs = toLogical(absPath, rawRoot, absRoot);
    const logicalInside = isInsideRoot(logicalAbs, absRoot);
    const real = safeReal(logicalAbs);
    if (!isInsideRoot(real, absRoot) || !isFile(real)) {
      if (logicalInside) {
        try {
          const st = lstatSync(logicalAbs);
          if (st.isSymbolicLink() || (!isInsideRoot(real, absRoot) && st.isFile())) {
            hashes[normPath(relative(absRoot, logicalAbs))] = 'SYMLINK_ESCAPE';
          }
        } catch {
          // ENOENT
        }
      }
      return;
    }
    const sha = sha256File(real);
    const rel = normPath(relative(absRoot, real));
    if (!(rel in hashes)) hashes[rel] = sha;
    if (logicalInside) {
      const lRel = normPath(relative(absRoot, logicalAbs));
      if (!(lRel in hashes)) hashes[lRel] = sha;
    }
    if (traverse && !visited.has(real)) {
      visited.add(real);
      queue.push(real);
    }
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
  while (queue.length > 0) {
    for (const dep of extractStaticDeps(queue.shift() as string)) record(dep, true);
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
