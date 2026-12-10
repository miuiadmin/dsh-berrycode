/**
 * Rung 2 仓内原生增量分析器与退役残余引用校验（Layer 1，零 DSH 依赖）。
 * 契约见 docs/ARCHITECTURE.md §3.3 & §4.3 与 .agents/plans/engines/design.md §4。
 */
import { execFile, type ExecFileOptions } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AnalyzerFinding, AnalyzerReport, CancelSignal } from '@berrycode/core';
import { findArchManifestPath, runArchFitnessCheck } from './arch-fitness.js';
import { execHardenedGit, gitPathKey, inspectGitHead, resolveSafePath, sanitizeChildEnv } from './git-workspace.js';
import { boundedSet } from './internal.js';

export type NativeAnalyzerName = 'curia-docs' | 'tsc' | 'oxlint' | 'biome' | 'eslint' | 'ruff' | 'cargo-clippy' | 'go-vet';

export interface AnalyzerCommandSpec {
  readonly name: NativeAnalyzerName;
  readonly command: string;
  readonly args: readonly string[];
}

export interface CommandExecInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: CancelSignal | undefined;
}

export interface CommandExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted?: boolean;
}

export type CommandExecutor = (input: CommandExecInput) => Promise<CommandExecResult>;

export interface DetectAnalyzersOptions {
  readonly hasBinary?: ((name: string) => boolean) | undefined;
}

export interface NativeAnalyzerOptions extends DetectAnalyzersOptions {
  readonly signal?: CancelSignal | undefined;
  readonly retiredSymbols?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly execCommand?: CommandExecutor | undefined;
  /** V2-R10 `archFitnessMode`: `off` skips arch-fitness, `strict`/`warn` are forwarded to runArchFitnessCheck. */
  readonly archFitnessMode?: 'warn' | 'strict' | 'off' | undefined;
}

type SpecExecOutcome = readonly [string, readonly AnalyzerFinding[], boolean, boolean];
type HeadSpecials = { readonly syms: readonly string[]; readonly subs: readonly string[] };

const DEFAULT_TIMEOUT_MS = 30_000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const TS_RE = /\.[cm]?tsx?$/i;
/** 「被跳过但可选」的源文件后缀：HEAD 里指向目录、却带这些后缀的符号链接会让摘要失效（见 `validateSpecialSymlinks`）。 */
const TSC_SPECIAL_SOURCE_RE = /\.[cm]?[jt]sx?$/i;
const JS_TS_RE = /\.[cm]?[jt]sx?$/i;
const PY_RE = /\.pyi?$/i;
const RS_RE = /\.rs$/i;
const GO_RE = /\.go$/i;
const BIOME_CONFIGS = ['biome.json', 'biome.jsonc'] as const;
const RUFF_CONFIGS = ['pyproject.toml', 'ruff.toml', '.ruff.toml'] as const;
const ESLINT_CONFIGS = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yml',
  '.eslintrc.yaml',
] as const;
const CHECK_DOCS_RE = /^\[组\s*\d+\s*·\s*[^\]]+\]\s+(.+?)(?::(\d+))?\s+—\s+(.+)$/;
const TSC_DIAG_RE = /^(.+?)\((\d+),\d+\):\s*(error|warning)\s+(TS\d+:\s*.+)$/;
const COLON_DIAG_RE = /^([^:\s][^:]*?):(\d+)(?::\d+)?(?::|\s+-)\s+(.+)$/;
const WARN_MSG_RE = /^(?:warning|warn)\b|\[Warning\//i;
const TSC_CLEAN_CACHE = new Map<string, string>();
/** HEAD 里的符号链接 / 子模块路径（已是 `gitPathKey` 比较键）。 */
const TSC_HEAD_SPECIALS = new Map<string, HeadSpecials>();
const TSC_CFG_RE = /\.jsonc?$|(?:^|\/)(?:pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/i;
const DTS_RE = /\.d\.[cm]?ts$/i;
const SKIP_SCAN = new Set(['node_modules', '.git', 'dist', 'lib', 'build', 'target']);

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const localBin = (repoRoot: string, tool: string): string => join(repoRoot, 'node_modules', '.bin', tool);
const hasAnyFile = (repoRoot: string, names: readonly string[]): boolean => names.some((n) => existsSync(join(repoRoot, n)));
const isCuriaPath = (p: string): boolean => {
  const key = gitPathKey(p);
  return key === 'AGENTS.md' || key.startsWith('.agents/') || key.startsWith('docs/');
};

/** Curia `check-docs.mjs` 候选位，按优先级：私有工作区 `.agents/tools/` → 公开镜像 `evals/fixtures/`（publish-public 的落点）。 */
const CURIA_DOCS_PATHS = ['.agents/tools/check-docs.mjs', 'evals/fixtures/check-docs.mjs'] as const;

const isCancelSignal = (v: NativeAnalyzerOptions | CancelSignal | undefined): v is CancelSignal =>
  v !== undefined && 'aborted' in v && typeof v.aborted === 'boolean';

const realNative = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};

const isSafeTsconfig = (repoRoot: string, cfg: string): boolean => {
  const s = resolveSafePath(repoRoot, cfg);
  try {
    return s.insideRepo && !s.nestedSubmodule && statSync(s.resolvedPath).isFile();
  } catch {
    return false;
  }
};

const hasTsRefs = (fp: string): boolean => {
  try {
    const stripped = readFileSync(fp, 'utf8')
      .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''))
      .replace(/,\s*([}\]])/g, '$1');
    const j = JSON.parse(stripped) as { references?: unknown };
    return Array.isArray(j.references) && j.references.length > 0;
  } catch {
    return false;
  }
};

const TS_VFS_BUILD_SCRIPT = [
  "const fs = require('node:fs');",
  "const p = require('node:path');",
  "const { createRequire } = require('node:module');",
  'const tryR = (fn) => { try { return fn(); } catch { return null; } };',
  "const bin = p.resolve('node_modules/.bin/tsc');",
  'const realBin = tryR(() => fs.realpathSync(bin)) || bin;',
  "let ts = tryR(() => createRequire(realBin)('../lib/typescript.js'))",
  "  || tryR(() => createRequire(realBin)('typescript'))",
  "  || tryR(() => createRequire(p.resolve('package.json'))('typescript'));",
  'if (!ts) {',
  "  const sh = tryR(() => fs.readFileSync(realBin, 'utf8')) || '';",
  '  const bd = p.dirname(realBin);',
  '  const res = (s) => {',
  '    const c = s.replace(/\\$\\{?(?:basedir|DIR|SCRIPT_DIR)\\}?/gi, bd);',
  '    return p.isAbsolute(c) ? c : p.resolve(bd, c);',
  '  };',
  '  const tsPathRe = /(?:"([^"\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js))"' +
    "|'([^'\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js))'" +
    '|([^\\s\'"\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js)))/i;',
  '  const m = tsPathRe.exec(sh);',
  '  if (m) {',
  '    const t = res(m[1] || m[2] || m[3]);',
  "    ts = tryR(() => createRequire(tryR(() => fs.realpathSync(t)) || t)('../lib/typescript.js'));",
  '  }',
  '  if (!ts) {',
  '    for (const nm of sh.matchAll(/NODE_PATH=(?:"([^"\\r\\n]+)"|\'([^\'\\r\\n]+)\'|([^\\s\'"\\r\\n;]+))/g)) {',
  '      for (const seg of (nm[1] || nm[2] || nm[3]).split(p.delimiter)) {',
  '        const s = seg.trim();',
  '        if (!s || /^\\$\\{?NODE_PATH\\}?$/.test(s)) continue;',
  '        const d = res(s);',
  "        ts = tryR(() => require(p.join(d, 'typescript', 'lib', 'typescript.js')))",
  "          || tryR(() => createRequire(p.join(d, '_'))('typescript'));",
  '        if (ts) break;',
  '      }',
  '      if (ts) break;',
  '    }',
  '  }',
  '}',
  "if (!ts) throw new Error('Cannot resolve typescript from ' + bin);",
  'const rc = new Map();',
  'const realAnc = (x) => {',
  '  const t = [];',
  '  let c = p.resolve(x);',
  '  for (;;) {',
  '    if (rc.has(c)) {',
  '      const r = rc.get(c);',
  '      return t.length ? p.join(r, ...t.reverse()) : r;',
  '    }',
  '    try {',
  '      const r = fs.realpathSync.native(c);',
  '      rc.set(c, r);',
  '      return t.length ? p.join(r, ...t.reverse()) : r;',
  '    } catch {',
  '      const pr = p.dirname(c);',
  '      if (pr === c) return p.resolve(x);',
  '      t.push(p.basename(c));',
  '      c = pr;',
  '    }',
  '  }',
  '};',
  'const k = (x) => {',
  '  const a = realAnc(x);',
  '  return ts.sys.useCaseSensitiveFileNames ? a : a.toLowerCase();',
  '};',
  'const vfs = new Map();',
  'const mt = new Map();',
  'const dirs = new Set();',
  'const addD = (d) => {',
  "  for (let c = k(d), pr = ''; c && c !== pr; pr = c, c = p.dirname(c)) dirs.add(c);",
  '};',
  'const sys = {',
  '  ...ts.sys,',
  '  realpath: realAnc,',
  '  createDirectory: addD,',
  '  directoryExists: (d) => dirs.has(k(d)) || ts.sys.directoryExists(d),',
  '  fileExists: (f) => {',
  '    const n = k(f);',
  '    return vfs.has(n) ? vfs.get(n) !== null : ts.sys.fileExists(f);',
  '  },',
  '  readFile: (f, e) => {',
  '    const n = k(f);',
  '    return vfs.has(n) ? (vfs.get(n) ?? undefined) : ts.sys.readFile(f, e);',
  '  },',
  '  writeFile: (f, d) => {',
  '    const n = k(f);',
  '    vfs.set(n, d);',
  '    mt.set(n, new Date());',
  '    addD(p.dirname(f));',
  '  },',
  '  deleteFile: (f) => {',
  '    const n = k(f);',
  '    vfs.set(n, null);',
  '    mt.delete(n);',
  '  },',
  '  getModifiedTime: (f) => {',
  '    const n = k(f);',
  '    return vfs.has(n) ? (vfs.get(n) === null ? undefined : mt.get(n)) : ts.sys.getModifiedTime?.(f);',
  '  },',
  '  setModifiedTime: (f, t) => {',
  '    const n = k(f);',
  '    if (vfs.has(n) && vfs.get(n) !== null) mt.set(n, t);',
  '  },',
  '  getFileSize: (f) => {',
  '    const n = k(f);',
  "    return vfs.has(n) ? (vfs.get(n) === null ? 0 : Buffer.byteLength(vfs.get(n), 'utf8')) : (ts.sys.getFileSize?.(f) ?? 0);",
  '  },',
  '};',
  'const fh = {',
  '  getCanonicalFileName: (f) => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()),',
  '  getCurrentDirectory: () => sys.getCurrentDirectory(),',
  "  getNewLine: () => '\\n',",
  '};',
  'let errs = 0;',
  'const host = ts.createSolutionBuilderHost(',
  '  sys,',
  '  undefined,',
  '  (d) => {',
  '    if (d.category === ts.DiagnosticCategory.Error) errs++;',
  '    process.stdout.write(ts.formatDiagnostic(d, fh));',
  '  },',
  '  () => {},',
  ');',
  'const st = ts.createSolutionBuilder(host, process.argv.slice(1), { force: true }).build();',
  'process.exitCode = st || errs ? 1 : 0;',
].join('\n');

export const sanitizeEnv = sanitizeChildEnv;

/**
 * 仅供测试的内部钩子（不属于公开契约）：暴露 tsc 摘要与其子步骤（head-specials、status 记录、子模块摘要），
 * 用于断言子模块 / 符号链接一律按 `gitPathKey` 归一键参与比较。正常调用只走 `runNativeAnalyzers`，这里不改语义。
 */
export const __testing = {
  tscRepoDigest,
  computeSubmoduleDigests,
  digestPorcelainV2ForTsc,
  /** 当前实现的 head-specials 缓存（只读查看，供断言「命中缓存时不再 ls-tree」）。 */
  headSpecialsCache: TSC_HEAD_SPECIALS,
  /** 缓存键：`realpath(commonDir)\0headOid`（与 `loadHeadSpecials` / `tscRepoDigest` 内部一致）。 */
  headSpecialsKey: (repoRoot: string): string | null => {
    const hi = inspectGitHead(realNative(repoRoot));
    return hi.ok && hi.headOid ? `${realNative(hi.commonDir)}\0${hi.headOid}` : null;
  },
  gitPathKey,
  /** 走一次 `loadHeadSpecials`（命中缓存则直接返回），用来断言 head-specials 的键确实过了 `gitPathKey`。 */
  loadHeadSpecials: async (repoRoot: string): Promise<HeadSpecials | null> => {
    const hi = inspectGitHead(realNative(repoRoot));
    return hi.ok && hi.headOid ? loadHeadSpecials(realNative(repoRoot), hi.commonDir, hi.headOid) : null;
  },
} as const;

function filterSafePaths(repoRoot: string, paths: readonly string[]): { readonly rel: string; readonly abs: string }[] {
  const realRoot = resolveSafePath(repoRoot, '.').resolvedPath;
  const out: { rel: string; abs: string }[] = [];
  for (const raw of paths) {
    const res = resolveSafePath(repoRoot, raw);
    if (!res.insideRepo || res.nestedSubmodule || !existsSync(res.resolvedPath)) continue;
    const rel = normPath(relative(realRoot, res.resolvedPath));
    if (rel && !rel.startsWith('..')) out.push({ rel, abs: res.resolvedPath });
  }
  return out;
}

function isBinaryOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // next
    }
  }
  return false;
}

function toRelPath(repoRoot: string, raw: string): string {
  const t = raw.trim();
  if (!t) return '.';
  const abs = isAbsolute(t);
  const root = abs ? resolveSafePath(repoRoot, '.').resolvedPath : resolve(repoRoot);
  const target = abs ? resolveSafePath(repoRoot, t).resolvedPath : resolve(root, normPath(t));
  return normPath(relative(root, target) || '.');
}

async function loadHeadSpecials(realRoot: string, commonDir: string, headOid: string): Promise<HeadSpecials | null> {
  const key = `${realNative(commonDir)}\0${headOid}`;
  const hit = TSC_HEAD_SPECIALS.get(key);
  if (hit) return hit;
  const ls = await execHardenedGit(realRoot, ['--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD']);
  if (ls.exitCode !== 0) return null;
  const syms: string[] = [];
  const subs: string[] = [];
  for (const rec of ls.stdout.split('\0')) {
    const t = rec.indexOf('\t');
    if (t <= 0) continue;
    if (rec.startsWith('120000 ')) syms.push(gitPathKey(rec.slice(t + 1)));
    else if (rec.startsWith('160000 ')) subs.push(gitPathKey(rec.slice(t + 1)));
  }
  return boundedSet(TSC_HEAD_SPECIALS, key, { syms, subs }, 64);
}

const matchTscPath = (rel: string, inDist: boolean): boolean =>
  inDist ? DTS_RE.test(rel) : JS_TS_RE.test(rel) || TSC_CFG_RE.test(rel);

const isSubmoduleDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory() && existsSync(join(p, '.git'));
  } catch {
    return false;
  }
};

function walkTscDir(realRoot: string, d: string, inDist: boolean, seenDirs: Set<string>, h: Hash): boolean {
  const dk = d.replace(/\/+$/, '');
  if (seenDirs.has(dk)) return true;
  seenDirs.add(dk);
  const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const abs = join(d, e.name);
    const m = matchTscPath(e.name, inDist);
    if (e.isSymbolicLink()) {
      if (m) return false;
      try {
        if (statSync(abs).isDirectory()) return false;
      } catch {
        return false;
      }
      continue;
    }
    if (e.isDirectory()) {
      if (!walkTscDir(realRoot, abs, inDist || e.name === 'dist', seenDirs, h)) return false;
    } else if (e.isFile() && m) {
      h.update(relative(realRoot, abs)).update('\0').update(readFileSync(abs)).update('\0');
    }
  }
  return true;
}

function hashTscEntry(realRoot: string, rel: string, seenDirs: Set<string>, h: Hash): boolean {
  const inDist = /(?:^|\/)dist(?:\/|$)/.test(rel);
  const m = matchTscPath(rel, inDist);
  const abs = join(realRoot, rel);
  try {
    const s = lstatSync(abs);
    if (s.isSymbolicLink()) {
      if (m) return false;
      try {
        if (statSync(abs).isDirectory()) return false;
      } catch {
        return false;
      }
      return true;
    }
    if (s.isDirectory()) return walkTscDir(realRoot, abs, inDist, seenDirs, h);
    if (s.isFile() && m) h.update(rel).update('\0').update(readFileSync(abs)).update('\0');
  } catch {
    h.update(`D:${rel}\0`);
  }
  return true;
}

function digestPorcelainV2ForTsc(
  realRoot: string,
  statusStdout: string,
  subSet: ReadonlySet<string>,
  seenDirs: Set<string>,
  h: Hash,
): boolean {
  const toks = statusStdout.split('\0');
  const afterSp = (s: string, n: number): string | null => {
    let p = -1;
    for (let k = 0; k < n; k += 1) {
      p = s.indexOf(' ', p + 1);
      if (p < 0) return null;
    }
    return s.slice(p + 1);
  };
  for (let i = 0; i < toks.length; i += 1) {
    const rec = toks[i];
    if (!rec) continue;
    if (rec.startsWith('! ')) {
      const p = rec.slice(2);
      if (/(?:^|\/)(?:node_modules|\.git)(?:\/|$)/.test(p)) continue;
      if (p.endsWith('/')) {
        const dir = join(realRoot, p.slice(0, -1));
        try {
          if (lstatSync(dir).isSymbolicLink()) return false;
        } catch {
          continue;
        }
        if (!walkTscDir(realRoot, dir, /(?:^|\/)dist\/$/.test(p), seenDirs, h)) return false;
      } else if (!hashTscEntry(realRoot, p, seenDirs, h)) {
        return false;
      }
    } else {
      let p: string | null = null;
      if (rec.startsWith('? ')) p = rec.slice(2);
      else if (rec.startsWith('1 ')) p = afterSp(rec, 8);
      else if (rec.startsWith('2 ')) {
        i += 1;
        p = afterSp(rec, 9);
      } else if (rec.startsWith('u ')) p = afterSp(rec, 10);
      if (p) {
        h.update(rec).update('\0');
        if (!subSet.has(gitPathKey(p)) && !hashTscEntry(realRoot, p, seenDirs, h)) return false;
      }
    }
  }
  return true;
}

function validateSpecialSymlinks(realRoot: string, syms: readonly string[]): boolean {
  for (const rel of syms) {
    const abs = join(realRoot, rel);
    if (matchTscPath(rel, /(?:^|\/)dist\//.test(rel))) return false;
    // 带 JS/TS 后缀的符号链接若指向目录，说明「本该被摘要的源文件」实际是个目录：一律失效，不按跳过处理。
    if (TSC_SPECIAL_SOURCE_RE.test(rel)) {
      try {
        if (statSync(abs).isDirectory()) return false;
      } catch {
        return false;
      }
      continue;
    }
    try {
      if (statSync(abs).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function computeSubmoduleDigests(
  realRoot: string,
  subs: readonly string[],
  depth: number,
): Promise<readonly (readonly [string, string | null | undefined])[]> {
  return Promise.all(
    subs.map(async (rawRel) => {
      const rel = gitPathKey(rawRel);
      const subAbs = join(realRoot, rel);
      const sd = depth < 4 && isSubmoduleDir(subAbs) ? await tscRepoDigest(subAbs, depth + 1) : undefined;
      return [rel, sd] as const;
    }),
  );
}

async function tscRepoDigest(realRoot: string, depth = 0): Promise<string | null> {
  const h = createHash('sha256');
  const seenDirs = new Set<string>();
  const hi = inspectGitHead(realRoot);
  if (hi.ok && hi.headOid) {
    const cachedSp = TSC_HEAD_SPECIALS.get(`${realNative(hi.commonDir)}\0${hi.headOid}`);
    const stP = execHardenedGit(realRoot, [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '-uall',
      '--ignored=matching',
      '--ignore-submodules=none',
    ]);
    const spP = cachedSp ? Promise.resolve(cachedSp) : loadHeadSpecials(realRoot, hi.commonDir, hi.headOid);
    const subP = cachedSp && depth === 0 ? computeSubmoduleDigests(realRoot, cachedSp.subs, depth) : null;
    const [st, special] = await Promise.all([stP, spP]);
    if (st.exitCode === 0 && special) {
      if (!validateSpecialSymlinks(realRoot, special.syms)) return null;
      const subDigests = subP ? await subP : await computeSubmoduleDigests(realRoot, special.subs, depth);
      for (const [rel, sd] of subDigests) {
        if (sd === null) return null;
        if (sd !== undefined) h.update('SUB:').update(rel).update('\0').update(sd).update('\0');
        else if (!hashTscEntry(realRoot, rel, seenDirs, h)) return null;
      }
      h.update(hi.headOid).update('\0');
      const ok = digestPorcelainV2ForTsc(realRoot, st.stdout, new Set(special.subs), seenDirs, h);
      return ok ? h.digest('hex') : null;
    }
  }
  try {
    return walkTscDir(realRoot, realRoot, false, seenDirs, h) ? h.digest('hex') : null;
  } catch {
    return null;
  }
}

function findAllTsconfigs(repoRoot: string): string[] {
  const found: string[] = [];
  const realRoot = realNative(repoRoot);
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || SKIP_SCAN.has(e.name)) continue;
      const abs = join(dir, e.name);
      const cfg = `${normPath(relative(realRoot, abs))}/tsconfig.json`;
      if (existsSync(join(abs, '.git'))) continue;
      if (existsSync(join(abs, 'tsconfig.json'))) {
        if (isSafeTsconfig(repoRoot, cfg)) found.push(cfg);
      } else {
        walk(abs, depth + 1);
      }
    }
  };
  try {
    walk(realRoot, 1);
  } catch {
    // ignore
  }
  return found.sort();
}

function findNearestTsconfigs(repoRoot: string, tsPaths: readonly string[]): string[] {
  const found = new Set<string>();
  const realRoot = realNative(repoRoot);
  for (const rel of tsPaths) {
    let prev = '';
    for (
      let dir = posix.dirname(normPath(rel));
      dir && dir !== '.' && dir !== '..' && !dir.startsWith('../') && dir !== prev;
      prev = dir, dir = posix.dirname(dir)
    ) {
      const cfg = `${dir}/tsconfig.json`;
      if (existsSync(join(repoRoot, cfg))) {
        if (isSafeTsconfig(repoRoot, cfg)) {
          const d = normPath(relative(realRoot, realNative(join(repoRoot, dir))));
          if (d && !d.startsWith('..')) found.add(`${d}/tsconfig.json`);
        }
        break;
      }
    }
  }
  return [...found].sort();
}

/** 按 CURIA_DOCS_PATHS 顺序 + 两者 cwd 相对变体取首个仍过 isSafeTsconfig 的候选（仓内、非嵌套子模块、真实文件；symlink 逃逸不选），返回仓内相对路径；全不命中为 null（按「缺工具」契约不注册）。 */
function findCuriaDocsChecker(repoRoot: string): string | null {
  const realRoot = resolveSafePath(repoRoot, '.').resolvedPath;
  const cands = [...CURIA_DOCS_PATHS, ...CURIA_DOCS_PATHS.map((p) => resolve(process.cwd(), p))];
  for (const c of cands) {
    if (!isSafeTsconfig(repoRoot, c)) continue;
    const rel = normPath(relative(realRoot, resolveSafePath(repoRoot, c).resolvedPath));
    if (rel) return rel;
  }
  return null;
}

function appendTscSpecs(
  specs: AnalyzerCommandSpec[],
  repoRoot: string,
  allMode: boolean,
  normalized: readonly string[],
): void {
  const tscBin = localBin(repoRoot, 'tsc');
  if (!existsSync(tscBin)) return;
  if (isSafeTsconfig(repoRoot, 'tsconfig.json')) {
    specs.push(
      hasTsRefs(join(repoRoot, 'tsconfig.json'))
        ? { name: 'tsc', command: 'node', args: ['-e', TS_VFS_BUILD_SCRIPT, '--', 'tsconfig.json'] }
        : { name: 'tsc', command: tscBin, args: ['--noEmit'] },
    );
    return;
  }
  const bCfgs: string[] = [];
  const cfgs = allMode
    ? findAllTsconfigs(repoRoot)
    : findNearestTsconfigs(repoRoot, normalized.filter((p) => TS_RE.test(p)));
  for (const cfg of cfgs) {
    if (hasTsRefs(join(repoRoot, cfg))) bCfgs.push(cfg);
    else specs.push({ name: 'tsc', command: tscBin, args: ['-p', cfg, '--noEmit'] });
  }
  if (bCfgs.length > 0) {
    specs.push({ name: 'tsc', command: 'node', args: ['-e', TS_VFS_BUILD_SCRIPT, '--', ...bCfgs] });
  }
}

function appendJsTsLinterSpecs(
  specs: AnalyzerCommandSpec[],
  repoRoot: string,
  jsTsArgs: readonly string[],
): void {
  const oxlintBin = localBin(repoRoot, 'oxlint');
  if (existsSync(oxlintBin)) {
    specs.push({ name: 'oxlint', command: oxlintBin, args: ['--format', 'unix', '--', ...jsTsArgs] });
  }
  const biomeBin = localBin(repoRoot, 'biome');
  if (existsSync(biomeBin) && hasAnyFile(repoRoot, BIOME_CONFIGS)) {
    specs.push({ name: 'biome', command: biomeBin, args: ['check', '--', ...jsTsArgs] });
  }
  const eslintBin = localBin(repoRoot, 'eslint');
  if (existsSync(eslintBin) && hasAnyFile(repoRoot, ESLINT_CONFIGS)) {
    specs.push({ name: 'eslint', command: eslintBin, args: ['--format', 'unix', '--', ...jsTsArgs] });
  }
}

/** Same inputs appendTscSpecs uses, minus the checker byte. Returns the config
 * tsc would have run, or null when nothing was expected (no config, skipped dir). */
function expectedTscConfig(repoRoot: string, allMode: boolean, normalized: readonly string[]): string | null {
  const tsPaths = allMode ? [] : normalized.filter((p) => TS_RE.test(p));
  if (!allMode && tsPaths.length === 0) return null;
  if (isSafeTsconfig(repoRoot, 'tsconfig.json')) return 'tsconfig.json';
  const cfgs = allMode ? findAllTsconfigs(repoRoot) : findNearestTsconfigs(repoRoot, tsPaths);
  return cfgs.find((cfg) => !cfg.split('/').some((part) => SKIP_SCAN.has(part))) ?? null;
}

/** Warn only where tsc registration was expected (TypeScript gate armed, no tsc
 * spec, local tsc absent, an existing config needs it), never after cancellation. */
function appendMissingTscWarn(findings: AnalyzerFinding[], repoRoot: string, changedPaths: readonly string[], signal?: CancelSignal): void {
  if (signal?.aborted) return;
  if (findings.some((f) => f.analyzer === 'tsc') || existsSync(localBin(repoRoot, 'tsc'))) return;
  const allMode = changedPaths.length === 0;
  const normalized = allMode ? [] : filterSafePaths(repoRoot, changedPaths).map((p) => p.rel);
  const cfg = expectedTscConfig(repoRoot, allMode, normalized);
  if (cfg !== null) pushMissingTscFinding(findings, cfg);
}

function abortedAnalyzerReport(start: number): AnalyzerReport {
  return { ok: false, analyzersRun: [], durationMs: Math.round(performance.now() - start), findings: [] };
}

function pushMissingTscFinding(findings: AnalyzerFinding[], config: string): void {
  findings.push({
    analyzer: 'tsc',
    severity: 'warn',
    path: '.',
    message: `tsc did not run: ${config} needs TypeScript, but node_modules/.bin/tsc is absent`,
  });
}
export function detectNativeAnalyzers(
  repoRoot: string,
  changedPaths: readonly string[],
  options?: DetectAnalyzersOptions,
): AnalyzerCommandSpec[] {
  const allMode = changedPaths.length === 0;
  const normalized = allMode ? [] : filterSafePaths(repoRoot, changedPaths).map((p) => p.rel);
  const hasMatch = (re: RegExp): boolean => allMode || normalized.some((p) => re.test(p));
  const hasBin = options?.hasBinary ?? ((name: string) => isBinaryOnPath(name));
  const specs: AnalyzerCommandSpec[] = [];

  const curiaDocs = findCuriaDocsChecker(repoRoot);
  if (curiaDocs !== null && (allMode || normalized.some(isCuriaPath))) {
    specs.push({ name: 'curia-docs', command: 'node', args: [curiaDocs, '--strict'] });
  }
  if (hasMatch(TS_RE)) appendTscSpecs(specs, repoRoot, allMode, normalized);
  if (hasMatch(JS_TS_RE)) {
    const jsTsTargets = normalized.filter((p) => JS_TS_RE.test(p));
    appendJsTsLinterSpecs(specs, repoRoot, jsTsTargets.length > 0 ? jsTsTargets : ['.']);
  }
  if (hasAnyFile(repoRoot, RUFF_CONFIGS) && hasBin('ruff') && hasMatch(PY_RE)) {
    const pyTargets = normalized.filter((p) => PY_RE.test(p));
    specs.push({
      name: 'ruff',
      command: 'ruff',
      args: ['check', '--output-format', 'concise', '--', ...(pyTargets.length > 0 ? pyTargets : ['.'])],
    });
  }
  if (existsSync(join(repoRoot, 'Cargo.toml')) && hasBin('cargo') && hasMatch(RS_RE)) {
    specs.push({ name: 'cargo-clippy', command: 'cargo', args: ['clippy', '--message-format=short'] });
  }
  if (existsSync(join(repoRoot, 'go.mod')) && hasBin('go') && hasMatch(GO_RE)) {
    specs.push({ name: 'go-vet', command: 'go', args: ['vet', ...goVetPackages(normalized)] });
  }
  return specs;
}

/** Diff-scoped `go vet` targets: the package directory of each changed `.go` file, or `./...` in all-mode. */
function goVetPackages(normalized: readonly string[]): string[] {
  const dirs = [...new Set(normalized.filter((p) => GO_RE.test(p)).map((p) => posix.dirname(p)))].sort();
  return dirs.length > 0 ? dirs.map((d) => (d === '.' ? '.' : `./${d}`)) : ['./...'];
}

export function parseAnalyzerOutput(analyzer: string, output: string, repoRoot: string): AnalyzerFinding[] {
  const findings: AnalyzerFinding[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_RE, '').trim();
    if (!line) continue;
    const docsMatch = CHECK_DOCS_RE.exec(line);
    if (docsMatch?.[1] && docsMatch[3]) {
      const lineNo = docsMatch[2] ? Number(docsMatch[2]) : undefined;
      findings.push({
        analyzer,
        severity: 'error',
        path: toRelPath(repoRoot, docsMatch[1]),
        ...(lineNo !== undefined ? { line: lineNo } : {}),
        message: docsMatch[3].trim(),
      });
      continue;
    }
    const tscMatch = TSC_DIAG_RE.exec(line);
    if (tscMatch?.[1] && tscMatch[2] && tscMatch[4]) {
      findings.push({
        analyzer,
        severity: tscMatch[3] === 'warning' ? 'warn' : 'error',
        path: toRelPath(repoRoot, tscMatch[1]),
        line: Number(tscMatch[2]),
        message: tscMatch[4].trim(),
      });
      continue;
    }
    const colonMatch = COLON_DIAG_RE.exec(line);
    if (colonMatch?.[1] && colonMatch[2] && colonMatch[3]) {
      const msg = colonMatch[3].trim();
      findings.push({
        analyzer,
        severity: WARN_MSG_RE.test(msg) ? 'warn' : 'error',
        path: toRelPath(repoRoot, colonMatch[1]),
        line: Number(colonMatch[2]),
        message: msg,
      });
    }
  }
  return findings;
}

function defaultExecCommand(input: CommandExecInput): Promise<CommandExecResult> {
  return new Promise((resolvePromise) => {
    if (input.signal?.aborted) {
      resolvePromise({ exitCode: 130, stdout: '', stderr: '', aborted: true });
      return;
    }
    const bin = input.command === 'node' ? process.execPath : input.command;
    const execOpts: ExecFileOptions = {
      cwd: input.cwd,
      env: input.env,
      timeout: input.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...(input.signal instanceof AbortSignal ? { signal: input.signal } : {}),
    };
    execFile(bin, [...input.args], execOpts, (err, stdout, stderr) => {
      const out = String(stdout ?? '');
      const errOut = String(stderr ?? '');
      if (!err) {
        resolvePromise({ exitCode: 0, stdout: out, stderr: errOut });
        return;
      }
      const e = err as NodeJS.ErrnoException & { code?: number | string };
      const aborted = Boolean(input.signal?.aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR');
      resolvePromise({
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: out,
        stderr: errOut || (aborted ? '' : e.message),
        ...(aborted ? { aborted: true } : {}),
      });
    });
  });
}

function scanRetiredSymbols(
  repoRoot: string,
  changedPaths: readonly string[],
  symbols: readonly string[],
  signal?: CancelSignal,
): AnalyzerFinding[] {
  const compiled = symbols.map((symbol) => {
    const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pre = /^[A-Za-z0-9_$]/.test(symbol) ? '(?<![A-Za-z0-9_$])' : '';
    const post = /[A-Za-z0-9_$]$/.test(symbol) ? '(?![A-Za-z0-9_$])' : '';
    return { symbol, re: new RegExp(`${pre}${esc}${post}`) };
  });
  const findings: AnalyzerFinding[] = [];
  for (const { rel, abs } of filterSafePaths(repoRoot, changedPaths)) {
    if (signal?.aborted) break;
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const { symbol, re } of compiled) {
        if (re.test(lines[i] ?? '')) {
          findings.push({
            analyzer: 'retired-refs',
            severity: 'error',
            path: rel,
            line: i + 1,
            message: `Stale reference to retired symbol "${symbol}"`,
          });
        }
      }
    }
  }
  return findings;
}

interface SpecRunCtx {
  readonly repoRoot: string;
  readonly realRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: CancelSignal | undefined;
  readonly execCommand: CommandExecutor;
  readonly useCache: boolean;
  readonly repoDigest: string | null;
}

async function executeAnalyzerSpec(spec: AnalyzerCommandSpec, ctx: SpecRunCtx): Promise<SpecExecOutcome> {
  const cfg = spec.name === 'tsc' ? spec.args.join('\0') : '';
  const cacheKey = ctx.useCache && spec.name === 'tsc' ? `${ctx.realRoot}\0${cfg}` : null;
  const digest = cacheKey && ctx.repoDigest ? `${ctx.repoDigest}\0${cfg}` : null;
  if (cacheKey && digest && TSC_CLEAN_CACHE.get(cacheKey) === digest) {
    return [spec.name, [], false, true];
  }
  const res = await ctx.execCommand({
    command: spec.command,
    args: spec.args,
    cwd: ctx.repoRoot,
    env: ctx.env,
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  });
  if (res.aborted || ctx.signal?.aborted) return [spec.name, [], true, false];
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
  const parsed = parseAnalyzerOutput(spec.name, combined, ctx.repoRoot);
  if (res.exitCode !== 0 && !parsed.some((f) => f.severity === 'error')) {
    const firstLine = combined
      .replace(ANSI_RE, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    parsed.push({
      analyzer: spec.name,
      severity: 'error',
      path: '.',
      message: firstLine || `${spec.name} exited with code ${res.exitCode}`,
    });
  }
  if (cacheKey && digest && res.exitCode === 0 && parsed.length === 0) {
    boundedSet(TSC_CLEAN_CACHE, cacheKey, digest, 64);
  } else if (cacheKey) {
    TSC_CLEAN_CACHE.delete(cacheKey);
  }
  return [spec.name, parsed, false, false];
}

function recordSpecOutcome(
  r: SpecExecOutcome | undefined,
  analyzersRun: string[],
  cachedAnalyzers: string[],
  findings: AnalyzerFinding[],
): boolean {
  if (!r) return false;
  if (r[2]) return true;
  if (!analyzersRun.includes(r[0])) analyzersRun.push(r[0]);
  if (r[3] && !cachedAnalyzers.includes(r[0])) cachedAnalyzers.push(r[0]);
  findings.push(...r[1]);
  return false;
}

async function runTscBatch(batch: readonly AnalyzerCommandSpec[], ctx: SpecRunCtx): Promise<(SpecExecOutcome | undefined)[]> {
  const out: (SpecExecOutcome | undefined)[] = new Array(batch.length);
  let k = 0;
  let batchAborted = false;
  await Promise.all(
    Array.from({ length: Math.min(4, batch.length) }, async () => {
      while (k < batch.length && !batchAborted && !ctx.signal?.aborted) {
        const idx = k++;
        const res = await executeAnalyzerSpec(batch[idx]!, ctx);
        out[idx] = res;
        if (res[2]) batchAborted = true;
      }
    }),
  );
  return out;
}

function shouldWarnMissingCuriaDocs(repoRoot: string, changedPaths: readonly string[]): boolean {
  if (!existsSync(join(repoRoot, '.agents')) || findCuriaDocsChecker(repoRoot) !== null) return false;
  return changedPaths.length === 0 || filterSafePaths(repoRoot, changedPaths).some((p) => isCuriaPath(p.rel));
}

async function executeSpecQueue(
  specs: readonly AnalyzerCommandSpec[],
  ctx: SpecRunCtx,
  analyzersRun: string[],
  cachedAnalyzers: string[],
  findings: AnalyzerFinding[],
): Promise<boolean> {
  let aborted = false;
  for (let i = 0; i < specs.length && !aborted && !ctx.signal?.aborted; ) {
    if (specs[i]!.name === 'tsc') {
      let j = i;
      while (j < specs.length && specs[j]!.name === 'tsc') j += 1;
      const out = await runTscBatch(specs.slice(i, j), ctx);
      for (const r of out) {
        if (recordSpecOutcome(r, analyzersRun, cachedAnalyzers, findings)) aborted = true;
      }
      i = j;
      continue;
    }
    const r = await executeAnalyzerSpec(specs[i++]!, ctx);
    if (recordSpecOutcome(r, analyzersRun, cachedAnalyzers, findings)) aborted = true;
  }
  return aborted;
}

export async function runNativeAnalyzers(
  repoRoot: string,
  changedPaths: readonly string[],
  optionsOrSignal?: NativeAnalyzerOptions | CancelSignal,
): Promise<AnalyzerReport> {
  const start = performance.now();
  const opts: NativeAnalyzerOptions = isCancelSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const { signal, retiredSymbols, timeoutMs = DEFAULT_TIMEOUT_MS, execCommand = defaultExecCommand, hasBinary } = opts;
  const archMode = opts.archFitnessMode ?? 'warn';
  if (signal?.aborted) return abortedAnalyzerReport(start);
  const specs = detectNativeAnalyzers(repoRoot, changedPaths, { hasBinary });
  const env = sanitizeEnv();
  const analyzersRun: string[] = [];
  const cachedAnalyzers: string[] = [];
  const findings: AnalyzerFinding[] = [];
  const useCache = opts.execCommand === undefined;
  const realRoot = realNative(repoRoot);
  const repoDigest = useCache && specs.some((s) => s.name === 'tsc') ? await tscRepoDigest(realRoot) : null;
  appendMissingTscWarn(findings, repoRoot, changedPaths, signal);
  const ctx: SpecRunCtx = { repoRoot, realRoot, env, timeoutMs, signal, execCommand, useCache, repoDigest };
  let aborted = await executeSpecQueue(specs, ctx, analyzersRun, cachedAnalyzers, findings);

  const activeRetired = retiredSymbols?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!aborted && !signal?.aborted && activeRetired.length > 0) {
    analyzersRun.push('retired-refs');
    findings.push(...scanRetiredSymbols(repoRoot, changedPaths, activeRetired, signal));
    if (signal?.aborted) aborted = true;
  }
  if (!aborted && !signal?.aborted && archMode !== 'off' && findArchManifestPath(repoRoot) !== null) {
    analyzersRun.push('arch-manifest');
    findings.push(...runArchFitnessCheck(repoRoot, changedPaths, { mode: archMode }));
  }
  // 缺工具与其它分析器一致：不注册、不失败（空仓契约要求 ok: true）；但 Curia 工作区（有 `.agents/`）少了检查器 = 文档验证能力静默消失，用 warn 把原因写进报告。
  // 顺序即成本：`.agents` 与检查器解析都只碰几个 stat，全量 changedPaths 的边界扫描放在最后，正常仓（含公开树）永不触发。
  if (!aborted && !signal?.aborted && shouldWarnMissingCuriaDocs(repoRoot, changedPaths)) {
    findings.push({
      analyzer: 'curia-docs',
      severity: 'warn',
      path: '.',
      message: 'curia-docs did not run: no check-docs.mjs at .agents/tools/ or evals/fixtures/ (Curia workspace present)',
    });
  }
  return {
    ok: !aborted && findings.every((f) => f.severity !== 'error'),
    analyzersRun,
    cachedAnalyzers,
    durationMs: Math.round(performance.now() - start),
    findings,
  };
}
