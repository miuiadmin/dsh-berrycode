/**
 * Rung 3/4 传递式测试底座闭包原地验证、进程组回收、统一覆盖率与 2 探针 Flaky 鉴伪（Layer 1，零 DSH 依赖）。
 * 契约见 docs/ARCHITECTURE.md §3.3 & §4.3 与 .agents/plans/engines/design.md §3。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyFailure, type BerryErrorCode, type CancelSignal, type FailureCategory, type InPlaceOracleInput, type OracleExecutionReceipt, type TimeoutTier } from '@berrycode/core';
import { execHardenedGit, listDirtyPaths } from './git-workspace.js';

export type TestFramework = 'vitest' | 'jest' | 'pytest' | 'unittest' | 'go' | 'cargo' | 'node-test';
export type ReportFormat = 'vitest-json' | 'jest-json' | 'junit-xml' | 'unittest-text' | 'go-json' | 'cargo-json' | 'node-tap';
export interface ClosureVerifyResult { readonly ok: boolean; readonly tamperedPaths: readonly string[]; readonly shadowPaths: readonly string[]; readonly detail?: string; }
export type ArgvValidationResult = { readonly ok: true; readonly framework: TestFramework } | { readonly ok: false; readonly reason: string; readonly errorCode: 'FIREWALL_BLOCKED' };
export interface AugmentedArgv { readonly argv: readonly string[]; readonly framework: TestFramework; readonly reportFile: string | null; readonly reportFormat: ReportFormat; }
export interface MachineReportCounts { readonly passed: number; readonly failed: number; readonly skipped: number; }
export interface SpawnGroupOptions { readonly cwd: string; readonly env?: NodeJS.ProcessEnv | undefined; readonly timeoutMs: number; readonly signal?: CancelSignal | undefined; }
export interface SpawnGroupResult { readonly exitCode: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly aborted: boolean; readonly durationMs: number; readonly pid: number | undefined; }
export interface CoverageSummary { readonly coveredPaths: readonly string[]; readonly lineRate: number | null; }
export interface RunOracleOptions { readonly signal?: CancelSignal | undefined; readonly timeoutMs?: number | undefined; readonly computeTreeDigest?: ((repoRoot: string) => Promise<string>) | undefined; readonly knownShadowCheckDirs?: readonly string[] | undefined; readonly runBuildBeforeTest?: boolean | undefined; readonly lcovPath?: string | undefined; readonly env?: NodeJS.ProcessEnv | undefined; }
export interface FlakyProbeInput { readonly oracleInput: InPlaceOracleInput; readonly touchesChangedSurface: boolean; readonly initialReceipt?: OracleExecutionReceipt | undefined; readonly options?: RunOracleOptions | undefined; readonly maxProbes?: number | undefined; }
export interface FlakyProbeResult { readonly category: FailureCategory; readonly probesRun: number; readonly passedOnProbe: number | null; readonly receipts: readonly OracleExecutionReceipt[]; }
export const TIMEOUT_TIER_MS: Readonly<Record<TimeoutTier, number>> = { fast_30s: 30_000, integration_300s: 300_000, heavy_600s: 600_000 };
const SECRET_ENV_RE = /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)$|^(?:(?:AWS|OPENAI|ANTHROPIC|DEEPSEEK|LD|DYLD)_|CARGO_TARGET_.+_(?:RUNNER|LINKER|RUST(?:DOC)?FLAGS)$|CARGO_BUILD_RUST(?:C(?:_WRAPPER|_WORKSPACE_WRAPPER)?|DOC(?:FLAGS)?|FLAGS)$|CARGO_ENCODED_RUST(?:DOC)?FLAGS$|RUST(?:FLAGS|C(?:_WRAPPER|_WORKSPACE_WRAPPER)?|DOC(?:FLAGS)?)$|GO(?:FLAGS|ENV)$|PYTEST_(?:ADDOPTS|PLUGINS)$|PYTHON(?:STARTUP|INSPECT|PATH|USERBASE)$|NODE_(?:OPTIONS|PATH)$|BASH_ENV$|ENV$|PERL5OPT$|RUBYOPT$)/i;
const SHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'cmd', 'powershell', 'pwsh', 'eval', 'source', '.']);
const WRAPPER_BINS = new Set(['pnpm', 'npx', 'yarn', 'npm', 'bun', 'uv', 'poetry']);
const PKG_WRAPPERS = new Set(['pnpm', 'yarn', 'npm', 'bun']);
const BANNED_FLAGS_RE = /^--pass-?with-?no-?tests(?:=|$)/i;
const NODE_BAD_RE = /^-(?:[eprC](?:=|$)|[ep]{2}$|-(?:eval|print|require|import|loader|experimental-loader|experimental-(?:default-)?config-file|test-reporter|test-global-setup|env-file|conditions|run)(?:=|-|$))/;
const VJ_BAD_RE = /^(?:-[a-z]*[cr]|--(?:config(?:-?loader)?|reporters?|setup-?files(?:-?after-?env)?|global-?(?:setup|teardown)|root(?:-?dir)?|dir|test-?(?:runner|environment|sequencer)|environment|resolver|runner|projects|preset|transform|workspace|pool|(?:pool-?options\.(?:[^=]*\.)?)?exec-?argv(?:\.[^=]*)?|browser\.provider|merge-?reports|diff|coverage\.custom-?provider-?module|module-?name-?mapper)(?:=|$))/i;
const PYTEST_BAD_RE = /^(?:-[vqxsla]*[cpo]|--(?:override-ini|noconftest|rootdir|confcutdir)(?:=|$))/;
const UNITTEST_BAD_RE = /^(?:-[^-]*t|-[^-]+s|-s.+|--t|--s(?!tart-directory(?:=.+)?$))/;
const GO_BAD_RE = /^--?(?:C|exec|toolexec|overlay|modfile|ldflags|gccgoflags)(?:=|$)/;
const CARGO_BAD_RE = /^(?:-[qvr]*[Zm]|--(?:config|manifest-path)(?:=|$))/;
const REPORT_FLAG_RE = /^--(?:output-?file(?:\.[^=]+)?|junit-?xml|test-reporter(?:-destination)?|reporters?)(?:=|$)/i;
const VITEST_BOOL_FLAG_RE = /^(?:-u|--(?:no-[A-Za-z0-9.-]+|run|includeTaskLocation|globals|dom|isolate|fileParallelism|expandSnapshotDiff|disableConsoleIntercept|printConsoleTrace|hideSkippedTests|logHeapUsage|update|allowOnly|clearScreen|color))$/;
const GHOST_FILE_RE = /^(?:(?:\/|[A-Za-z]:\\)[^\n]*|\S+)\.[cm]?[jt]sx?$/;
const ROOT_CONFIG_RE = /^(?:package\.json|tsconfig(?:\.[^.]+)?\.json|(?:vitest|jest)\.config\.[cm]?[jt]s|pytest\.ini|pyproject\.toml|go\.(?:mod|work)|Cargo\.toml|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|\.env(?:\..+)?)$/;
const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;
const JS_IMPORT_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const PY_REL_IMPORT_RE = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/gm;
const SETUP_FIELD_RE = /(?:setupFiles|setupFilesAfterEnv|globalSetup)\s*:\s*(\[[\s\S]*?\]|['"][^'"]+['"]|[^,\n}\]]+)/g;
const SHADOW_FILE_RE = /(?:conftest\.py|\.[cm]?[jt]sx?$|\.py$|_test\.go$)/i;
const MAX_CAPTURE_BYTES = 512 * 1024;
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const normFlag = (a: string): string => { if (!a.startsWith('--')) return a; const eq = a.indexOf('='); return eq >= 0 ? a.slice(0, eq).replace(/_/g, '-') + a.slice(eq) : a.replace(/_/g, '-'); };
const sha256File = (abs: string): string => createHash('sha256').update(readFileSync(abs)).digest('hex');
const safeReal = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isSym = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const hashEntry = (p: string): string => { try { const st = lstatSync(p); return st.isSymbolicLink() ? `L:${readlinkSync(p)}` : st.isFile() ? sha256File(p) : ''; } catch { return ''; } };
const isInsideRoot = (abs: string, root: string): boolean => { const r = relative(root, abs); return r !== '' && !r.startsWith('..') && !isAbsolute(r); };
const toLogical = (p: string, rawRoot: string, absRoot: string): string => { const a = resolve(p); return a === rawRoot ? absRoot : isInsideRoot(a, rawRoot) ? join(absRoot, relative(rawRoot, a)) : a; };
const isCancelSignal = (v: RunOracleOptions | CancelSignal | undefined): v is CancelSignal => v !== undefined && 'aborted' in v && typeof v.aborted === 'boolean';
const stripBin = (s: string): string => basename(s).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
const sanitizeEnv = (base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  Object.assign(Object.fromEntries(Object.entries(base).filter(([k, v]) => v !== undefined && !SECRET_ENV_RE.test(k))), extra);
function walkFiles(dir: string, absRoot: string, onFile: (abs: string, name: string) => void, seen = new Set<string>()): void {
  const realDir = safeReal(dir); if (!existsSync(dir) || (realDir !== absRoot && !isInsideRoot(realDir, absRoot)) || seen.has(realDir)) return; seen.add(realDir);
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const f = join(dir, e.name); if (e.isDirectory()) walkFiles(f, absRoot, onFile, seen); else if (e.isFile()) onFile(f, e.name);
    else if (e.isSymbolicLink()) { try { if (statSync(f).isDirectory() && isInsideRoot(safeReal(f), absRoot)) walkFiles(f, absRoot, onFile, seen); else onFile(f, e.name); } catch { onFile(f, e.name); } }
  }
}
function resolveLocalModule(fromDir: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') return null;
  const base = resolve(fromDir, spec); const cands = [base];
  if (/\.[cm]?js$/.test(base)) { const s = base.replace(/\.[cm]?js$/, ''); cands.push(`${s}.ts`, `${s}.tsx`, `${s}.mts`, `${s}.cts`); }
  for (const ext of JS_EXTS) cands.push(`${base}${ext}`, join(base, `index${ext}`));
  return cands.find(isFile) ?? null;
}
function extractStaticDeps(absFile: string): string[] {
  const deps: string[] = []; const dir = dirname(absFile); const ext = extname(absFile).toLowerCase(); const text = readFileSync(absFile, 'utf8');
  if (ext === '.py') {
    for (const m of text.matchAll(PY_REL_IMPORT_RE)) {
      let anchor = dir; for (let i = 1; i < (m[1] ?? '.').length; i += 1) anchor = dirname(anchor);
      const targets = (m[2] ?? '').trim() ? [(m[2] as string).trim().replace(/\./g, '/')] : (m[3] ?? '').split(',').map((s) => s.trim().split(/\s+/)[0] ?? '').filter(Boolean);
      for (const t of targets) { const hit = [join(anchor, `${t}.py`), join(anchor, t, '__init__.py')].find(isFile); if (hit) deps.push(hit); }
    }
  } else if (/\.[cm]?[jt]sx?$/.test(ext)) {
    for (const m of text.matchAll(JS_IMPORT_RE)) { const hit = resolveLocalModule(dir, m[1] ?? m[2] ?? ''); if (hit) deps.push(hit); }
  }
  return deps;
}
/** 静态计算传递式测试底座闭包 SHA-256 哈希表（仓内相对路径 -> hex）。 */
export function computeTestClosureHashes(repoRoot: string, lockedTestPaths: readonly string[]): Record<string, string> {
  const rawRoot = resolve(repoRoot); const absRoot = safeReal(repoRoot); const hashes: Record<string, string> = {}; const queue: string[] = []; const visited = new Set<string>();
  const record = (absPath: string, traverse: boolean): void => {
    const logicalAbs = toLogical(absPath, rawRoot, absRoot); const logicalInside = isInsideRoot(logicalAbs, absRoot); const real = safeReal(logicalAbs);
    if (!isInsideRoot(real, absRoot) || !isFile(real)) {
      if (logicalInside) try { const st = lstatSync(logicalAbs); if (st.isSymbolicLink() || (!isInsideRoot(real, absRoot) && st.isFile())) hashes[normPath(relative(absRoot, logicalAbs))] = 'SYMLINK_ESCAPE'; } catch { /* ENOENT */ }
      return;
    }
    const sha = sha256File(real); const rel = normPath(relative(absRoot, real)); if (!(rel in hashes)) hashes[rel] = sha;
    if (logicalInside) { const lRel = normPath(relative(absRoot, logicalAbs)); if (!(lRel in hashes)) hashes[lRel] = sha; }
    if (traverse && !visited.has(real)) { visited.add(real); queue.push(real); }
  };
  const pickTs = (base: string, relExt: boolean): string | undefined => {
    if (relExt && isSym(base) && isDir(base) && !isInsideRoot(safeReal(base), absRoot)) { record(base, false); return undefined; }
    return [base, `${base}.json`, join(base, 'tsconfig.json')].find((c) => isFile(c) || (isSym(c) && !isDir(c)));
  };
  const unwrapExp = (v: unknown): string | undefined => typeof v === 'string' ? v : v && typeof v === 'object' ? unwrapExp((v as Record<string, unknown>).default ?? (v as Record<string, unknown>).import ?? (v as Record<string, unknown>).require ?? Object.values(v)[0]) : undefined;
  const resolvePkgTs = (d: string, spec: string): string | undefined => {
    const direct = pickTs(join(d, 'node_modules', spec), false); if (direct) return direct;
    const parts = spec.split('/'), pLen = spec.startsWith('@') ? 2 : 1, pkgDir = join(d, 'node_modules', parts.slice(0, pLen).join('/')), pkgJson = join(pkgDir, 'package.json');
    if (!isFile(pkgJson) || !isInsideRoot(safeReal(pkgJson), absRoot)) return undefined;
    try {
      const m = JSON.parse(readFileSync(pkgJson, 'utf8')) as { exports?: unknown; tsconfig?: unknown; main?: unknown }, sub = parts.length > pLen ? `./${parts.slice(pLen).join('/')}` : '.';
      const ex = typeof m.exports === 'string' ? (sub === '.' ? m.exports : undefined) : m.exports && typeof m.exports === 'object' ? unwrapExp((m.exports as Record<string, unknown>)[sub] ?? (m.exports as Record<string, unknown>)[`${sub}.json`] ?? (sub === '.' && !Object.keys(m.exports).some((k) => k.startsWith('.')) ? m.exports : undefined)) : undefined;
      const ep = ex ?? (sub === '.' ? (typeof m.tsconfig === 'string' ? m.tsconfig : typeof m.main === 'string' ? m.main : undefined) : undefined);
      return ep ? pickTs(resolve(pkgDir, ep), false) : undefined;
    } catch { return undefined; }
  };
  const seenTs = new Set<string>(), followTs = (absCfg: string): void => {
    const real = safeReal(toLogical(absCfg, rawRoot, absRoot)); if (seenTs.has(real) || !isInsideRoot(real, absRoot) || !isFile(real)) return;
    seenTs.add(real);
    try {
      const j = JSON.parse(readFileSync(real, 'utf8').replace(/^\uFEFF/, '').replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : '')).replace(/,\s*([}\]])/g, '$1')) as { extends?: unknown };
      for (const ext of typeof j.extends === 'string' ? [j.extends] : Array.isArray(j.extends) ? j.extends.filter((x): x is string => typeof x === 'string') : []) {
        if (ext.startsWith('.')) { const hit = pickTs(resolve(dirname(real), ext), true); if (hit) { record(hit, false); followTs(hit); } }
        else if (!isAbsolute(ext)) for (let d = dirname(real); d === absRoot || isInsideRoot(d, absRoot); d = dirname(d)) { const hit = resolvePkgTs(d, ext); if (hit) { if (isInsideRoot(safeReal(hit), absRoot)) { record(hit, false); followTs(hit); } break; } if (d === absRoot || dirname(d) === d) break; }
      }
    } catch { /* ignore */ }
  };
  const scanDir = (dir: string): void => {
    const realDir = safeReal(dir); if (!existsSync(dir) || (realDir !== absRoot && !isInsideRoot(realDir, absRoot))) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!(e.isFile() || e.isSymbolicLink()) || !ROOT_CONFIG_RE.test(e.name)) continue;
      const full = join(dir, e.name); const isRunnerCfg = /^(?:vitest|jest)\.config\.[cm]?[jt]s$/.test(e.name);
      record(full, isRunnerCfg);
      if (/^tsconfig(?:\.[^.]+)?\.json$/i.test(e.name)) followTs(full);
      if (!isRunnerCfg || !isFile(full) || !isInsideRoot(safeReal(full), absRoot)) continue;
      for (const m of readFileSync(full, 'utf8').matchAll(SETUP_FIELD_RE)) for (const q of (m[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)) {
        const raw = q[1] ?? ''; if (!raw || raw.startsWith('@') || raw.includes('*')) continue;
        const hit = [dir, absRoot].map((b) => isFile(resolve(b, raw)) ? resolve(b, raw) : resolveLocalModule(b, raw.startsWith('.') ? raw : `./${raw}`)).find(Boolean);
        if (hit) record(hit, true);
      }
    }
  };
  scanDir(absRoot);
  for (const pkg of ['vitest', 'jest']) {
    const pkgDir = join(absRoot, 'node_modules', pkg); const pkgJson = join(pkgDir, 'package.json'); record(pkgJson, false); record(join(absRoot, 'node_modules', '.bin', pkg), false);
    if (isFile(pkgJson) && isInsideRoot(safeReal(pkgJson), absRoot)) try { const m = JSON.parse(readFileSync(pkgJson, 'utf8')) as { bin?: string | Record<string, string>; main?: string }; for (const ep of [...(typeof m.bin === 'string' ? [m.bin] : m.bin && typeof m.bin === 'object' ? Object.values(m.bin) : []), ...(typeof m.main === 'string' ? [m.main] : [])]) if (ep) record(resolve(pkgDir, ep), false); } catch { /* ignore */ }
  }
  for (const relTest of lockedTestPaths) {
    const absTest = isAbsolute(relTest) ? toLogical(relTest, rawRoot, absRoot) : resolve(absRoot, relTest); record(absTest, true);
    for (let cur = dirname(absTest); cur === absRoot || isInsideRoot(cur, absRoot); cur = dirname(cur)) {
      scanDir(cur); record(join(cur, 'conftest.py'), true);
      if (cur === absRoot || dirname(cur) === cur) break;
    }
  }
  while (queue.length > 0) for (const dep of extractStaticDeps(queue.shift() as string)) record(dep, true);
  return Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b)));
}
/** 复核锁定闭包每一项 SHA-256，并可选检查指定测试目录无未登记遮蔽文件。 */
export function verifyTestClosureHashes(repoRoot: string, lockedClosureHashes: Readonly<Record<string, string>>, knownShadowCheckDirs?: readonly string[]): ClosureVerifyResult {
  const rawRoot = resolve(repoRoot); const absRoot = safeReal(repoRoot); const tamperedPaths: string[] = []; const shadowPaths: string[] = [];
  for (const [rel, expected] of Object.entries(lockedClosureHashes)) {
    const real = safeReal(resolve(absRoot, rel)); if (!isInsideRoot(real, absRoot) || !isFile(real) || sha256File(real) !== expected) tamperedPaths.push(normPath(rel));
  }
  if (knownShadowCheckDirs) {
    const recorded = new Set(Object.keys(lockedClosureHashes).map(normPath));
    for (const d of knownShadowCheckDirs) {
      const logicalDir = isAbsolute(d) ? toLogical(d, rawRoot, absRoot) : resolve(absRoot, d);
      const dirReal = safeReal(logicalDir);
      if (dirReal === absRoot || isInsideRoot(dirReal, absRoot)) walkFiles(dirReal, absRoot, (full, name) => {
        const rel = normPath(relative(absRoot, full));
        if ((isSym(full) && !isInsideRoot(safeReal(full), absRoot)) || (SHADOW_FILE_RE.test(name) && !recorded.has(rel))) shadowPaths.push(rel);
      });
      else if (logicalDir === absRoot || isInsideRoot(logicalDir, absRoot)) shadowPaths.push(normPath(relative(absRoot, logicalDir)));
    }
  }
  if (tamperedPaths.length === 0 && shadowPaths.length === 0) return { ok: true, tamperedPaths, shadowPaths };
  const parts = [...(tamperedPaths.length ? [`tampered: ${tamperedPaths.join(', ')}`] : []), ...(shadowPaths.length ? [`shadow: ${shadowPaths.join(', ')}`] : [])];
  return { ok: false, tamperedPaths, shadowPaths, detail: `Test closure violation (${parts.join('; ')})` };
}
/** 严格 argv 白名单校验，拒绝 shell/eval 逃逸与 --passWithNoTests。 */
export function validateOracleArgv(argv: readonly string[]): ArgvValidationResult {
  const deny = (reason: string): ArgvValidationResult => ({ ok: false, reason, errorCode: 'FIREWALL_BLOCKED' });
  if (argv.length === 0) return deny('Empty oracle argv');
  for (const arg of argv) if (BANNED_FLAGS_RE.test(arg)) return deny(`Forbidden flag: ${arg}`);
  let idx = 0; let head = stripBin(argv[0] ?? '');
  if (SHELL_BINS.has(head)) return deny(`Shell/eval executable forbidden: ${head}`);
  if (WRAPPER_BINS.has(head)) {
    if (PKG_WRAPPERS.has(head)) { if (argv[1] !== 'exec') return deny(`${head} only allows exec of vetted runners`); idx = 2; }
    else idx = head !== 'npx' && argv[1] === 'run' ? 2 : 1;
    if (idx >= argv.length) return deny(`Missing runner after ${head}`);
    head = stripBin(argv[idx] ?? '');
    if (SHELL_BINS.has(head)) return deny(`Wrapped shell/eval forbidden: ${head}`);
  }
  const rest = argv.slice(idx + 1);
  if (head === 'vitest' || head === 'jest') return rest.some((a) => a === '--' || VJ_BAD_RE.test(a)) ? deny(`Forbidden ${head} flag or -- separator`) : { ok: true, framework: head };
  if (head === 'pytest' || head === 'python' || head === 'python3') {
    const mod = head === 'pytest' ? 'pytest' : (rest[0] === '-m' && (rest[1] === 'pytest' || rest[1] === 'unittest') ? rest[1] : null);
    const pyRest = head === 'pytest' ? rest : mod ? rest.slice(2) : null;
    if (!pyRest) return deny('Only `python -m pytest` or `python -m unittest` is allowed');
    if (pyRest.some((a, i) => a === '--' || a === '-' || a === '--command' || (mod === 'pytest' && PYTEST_BAD_RE.test(a)) || (mod === 'unittest' && (UNITTEST_BAD_RE.test(a) || ((a === '-s' || a === '--start-directory') && !pyRest[i + 1]))))) return deny(`Forbidden ${mod}/python flag or -- separator`);
    if (mod === 'unittest' && pyRest[0]?.toLowerCase() === 'discover') {
      for (let i = 1; i < pyRest.length; i += 1) { const a = pyRest[i]!; if (/^-[hvqfcb]*[spk]$/.test(a) || a === '--start-directory' || (a.length >= 3 && ('--pattern'.startsWith(a) || '--durations'.startsWith(a)))) i += 1; else if (!a.startsWith('-')) return deny(`Positional unittest discover argument forbidden: ${a}`); }
    }
    return { ok: true, framework: mod! };
  }
  if (head === 'node') {
    if (rest.some((a) => a === '--' || NODE_BAD_RE.test(normFlag(a)))) return deny('Forbidden node flag or -- separator');
    const ti = rest.indexOf('--test'); return ti >= 0 && !rest.slice(0, ti).some((a) => a === '-' || !a.startsWith('-')) ? { ok: true, framework: 'node-test' } : deny('Only `node --test` before script is allowed');
  }
  if (head === 'go' && rest[0] === 'test') return rest.some((a) => a === '--' || GO_BAD_RE.test(a)) ? deny('Forbidden go test flag or -- separator') : { ok: true, framework: 'go' };
  if (head === 'cargo' && rest[0] === 'test') { const dd = rest.indexOf('--'); return (dd >= 0 ? rest.slice(1, dd) : rest.slice(1)).some((a) => CARGO_BAD_RE.test(a)) ? deny('Forbidden cargo test flag') : { ok: true, framework: 'cargo' }; }
  return deny(`Unsupported oracle runner: ${head}`);
}
/** 按框架自动附加机器报告参数（Vitest/Jest JSON、pytest JUnit、Go -json、Cargo json、node --test TAP）。 */
export function augmentWithMachineReport(argv: readonly string[], framework: TestFramework, reportDir: string): AugmentedArgv {
  const out: string[] = []; const ins = (...flags: string[]): void => { const dd = out.indexOf('--'); out.splice(dd >= 0 ? dd : out.length, 0, ...flags); };
  for (let i = 0; i < argv.length; i += 1) { const a = argv[i] as string; if (REPORT_FLAG_RE.test(normFlag(a))) { if (!a.includes('=') && argv[i + 1] !== '--') i += 1; } else out.push(a); }
  if (framework === 'vitest' || framework === 'jest') { const reportFile = join(reportDir, `${framework}-report.json`); ins(...(framework === 'vitest' ? ['--reporter=json'] : out.includes('--json') ? [] : ['--json']), `--outputFile=${reportFile}`); return { argv: out, framework, reportFile, reportFormat: framework === 'vitest' ? 'vitest-json' : 'jest-json' }; }
  if (framework === 'pytest') { const reportFile = join(reportDir, 'pytest-junit.xml'); ins(`--junitxml=${reportFile}`); return { argv: out, framework, reportFile, reportFormat: 'junit-xml' }; }
  if (framework === 'unittest') return { argv: out, framework, reportFile: null, reportFormat: 'unittest-text' };
  if (framework === 'go') { if (!out.includes('-json')) out.splice(out.indexOf('test') >= 0 ? out.indexOf('test') + 1 : (out.indexOf('--') >= 0 ? out.indexOf('--') : out.length), 0, '-json'); return { argv: out, framework, reportFile: null, reportFormat: 'go-json' }; }
  if (framework === 'cargo') { if (!out.some((a) => a.startsWith('--message-format'))) ins('--message-format=json'); return { argv: out, framework, reportFile: null, reportFormat: 'cargo-json' }; }
  const ti = out.indexOf('--test'); const dd = out.indexOf('--'); out.splice(ti >= 0 && (dd < 0 || ti < dd) ? ti + 1 : (dd >= 0 ? dd : 1), 0, '--test-reporter=tap');
  return { argv: out, framework, reportFile: null, reportFormat: 'node-tap' };
}
/** 解析各测试框架机器报告，提取精确的 passed / failed / skipped 计数。 */
export function parseMachineReport(format: ReportFormat, content: string, lineFiltered?: ReadonlyMap<string, ReadonlySet<number>>): MachineReportCounts | null {
  const s = content.trim(); if (!s) return null;
  if (format === 'vitest-json' || format === 'jest-json') {
    try {
      const d = JSON.parse(s.includes('{') ? s.slice(s.indexOf('{')) : s) as { numPassedTests?: number; numFailedTests?: number; numFailedTestSuites?: number; numPendingTests?: number; numTodoTests?: number; success?: boolean; testResults?: { name?: string; status?: string; assertionResults?: { status?: string; duration?: number; location?: { line?: number } }[] }[] };
      if ((!lineFiltered?.size || !Array.isArray(d.testResults)) && (typeof d.numPassedTests === 'number' || typeof d.numFailedTests === 'number' || typeof d.numFailedTestSuites === 'number')) return { passed: d.numPassedTests ?? 0, failed: (d.numFailedTests ?? 0) > 0 ? d.numFailedTests! : (d.numFailedTestSuites ?? 0) > 0 ? d.numFailedTestSuites! : (d.success === false ? 1 : 0), skipped: (d.numPendingTests ?? 0) + (d.numTodoTests ?? 0) };
      if (!Array.isArray(d.testResults)) return null;
      let passed = 0; let failed = 0; let skipped = 0; let suiteFailed = 0;
      for (const r of d.testResults) {
        const lines = format === 'vitest-json' && lineFiltered?.size && typeof r.name === 'string' ? lineFiltered.get(safeReal(r.name)) : undefined;
        let rf = 0;
        for (const a of r.assertionResults ?? []) { if (a.status === 'passed') passed += 1; else if (a.status === 'failed') { failed += 1; rf += 1; } else if (a.status === 'pending' || a.status === 'skipped' || a.status === 'todo') { if (!(lines && a.status === 'skipped' && typeof a.duration !== 'number' && typeof a.location?.line === 'number' && !lines.has(a.location.line))) skipped += 1; } }
        if (rf === 0 && r.status === 'failed') suiteFailed += 1;
      }
      return { passed, failed: failed > 0 ? failed : suiteFailed > 0 ? suiteFailed : (d.success === false ? 1 : 0), skipped };
    } catch { return null; }
  }
  if (format === 'junit-xml') {
    const attr = (tag: string, k: string): number => Number(tag.match(new RegExp(`\\b${k}="(\\d+)"`))?.[1] ?? 0);
    const root = s.match(/<testsuites\b[^>]*\btests="\d+"[^>]*>/);
    const tags = root ? [root[0]] : [...s.matchAll(/<testsuite\b[^>]*>/g)].map((m) => m[0]);
    if (tags.length === 0) return null;
    let tests = 0; let failed = 0; let skipped = 0;
    for (const t of tags) { tests += attr(t, 'tests'); failed += attr(t, 'failures') + attr(t, 'errors'); skipped += attr(t, 'skipped') + attr(t, 'disabled'); }
    return { passed: Math.max(0, tests - failed - skipped), failed, skipped };
  }
  if (format === 'unittest-text') {
    const m = /(?:^|\r?\n)Ran\s+(\d+)\s+tests?\s+in\s+\d+(?:\.\d+)?s\s*(?:\r?\n)+\s*(OK|FAILED|NO TESTS RAN)(?:\s*\(([^)]*)\))?\s*$/.exec(s); if (!m) return null;
    const total = Number(m[1]), det = m[3] ?? '', cnt = (k: string): number => Number(det.match(new RegExp(`(?:^|,)\\s*${k}=(\\d+)\\b`))?.[1] ?? 0);
    const rawF = cnt('failures') + cnt('errors') + cnt('unexpected successes'), failed = m[2] === 'FAILED' ? Math.max(1, rawF) : rawF, skipped = cnt('skipped');
    return { passed: Math.max(0, total - failed - skipped), failed, skipped };
  }
  if (format === 'go-json' || format === 'cargo-json') {
    let passed = 0; let failed = 0; let skipped = 0; let pkgFailed = 0; let matched = false;
    for (const line of s.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const ev = JSON.parse(line) as { Action?: string; Test?: string; type?: string; event?: string };
        if (format === 'go-json') { if (typeof ev.Action === 'string') { matched = true; if (ev.Test) { if (ev.Action === 'pass') passed += 1; else if (ev.Action === 'fail') failed += 1; else if (ev.Action === 'skip') skipped += 1; } else if (ev.Action === 'fail' || ev.Action === 'build-fail') pkgFailed += 1; } }
        else if (ev.type === 'test' && (ev.event === 'ok' || ev.event === 'failed' || ev.event === 'ignored')) { matched = true; if (ev.event === 'ok') passed += 1; else if (ev.event === 'failed') failed += 1; else skipped += 1; }
      } catch { /* ignore */ }
    }
    if (!matched && format === 'cargo-json') for (const m of s.matchAll(/test result: (?:ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;/g)) { matched = true; passed += Number(m[1]); failed += Number(m[2]); skipped += Number(m[3]); }
    return matched ? { passed, failed: failed > 0 ? failed : pkgFailed, skipped } : null;
  }
  const plans = [...s.matchAll(/^1\.\.\d+\s*$/gm)]; const lastPlan = plans[plans.length - 1];
  if (!lastPlan || lastPlan.index === undefined) return null;
  const body = s.slice(0, lastPlan.index); const tail = s.slice(lastPlan.index + lastPlan[0].length);
  const tapNum = (k: string): number | null => { const ms = [...tail.matchAll(new RegExp(`^#\\s+${k}\\s+(\\d+)\\s*$`, 'gm'))]; return ms.length ? Number(ms[ms.length - 1]![1]) : null; };
  const p = tapNum('pass'); if (p === null && tapNum('tests') === null) return null;
  let sub: string | null = null; let hasChild = false; let ghostFilePasses = 0;
  for (const line of body.split(/\r?\n/)) {
    const top = line.match(/^# Subtest: (.+)$/); if (top) { sub = top[1]!.trim(); hasChild = false; continue; }
    if (/^\s+# Subtest:/.test(line)) { hasChild = true; continue; }
    const okM = line.match(/^(not )?ok \d+ - (.+)$/);
    if (okM) { const nm = okM[2]!.trim(); if (!okM[1] && !hasChild && (sub === null || sub === nm) && GHOST_FILE_RE.test(nm)) ghostFilePasses += 1; sub = null; hasChild = false; }
  }
  return { passed: Math.max(0, (p ?? 0) - ghostFilePasses), failed: (tapNum('fail') ?? 0) + (tapNum('cancelled') ?? 0), skipped: (tapNum('skipped') ?? 0) + (tapNum('todo') ?? 0) };
}
/** 绑定 127.0.0.1:0 获取立即可用的动态端口。 */
export function allocateEphemeralPort(): Promise<number> { return new Promise((res, rej) => { const srv = createServer(); srv.unref(); srv.once('error', rej); srv.listen(0, '127.0.0.1', () => { const port = (srv.address() as AddressInfo).port; srv.close((e) => (e ? rej(e) : res(port))); }); }); }
function killGroup(pid: number | undefined): void { if (pid && pid > 0) for (const t of [-pid, pid]) { try { process.kill(t, 'SIGKILL'); } catch { /* ESRCH */ } } }
/** 以 detached: true 启动子进程并在超时/取消/退出时按 -pgid 强杀整组孤儿进程。 */
export function spawnWithGroupKill(argv: readonly string[], opts: SpawnGroupOptions): Promise<SpawnGroupResult> {
  const start = Date.now();
  if (opts.signal?.aborted) return Promise.resolve({ exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true, durationMs: 0, pid: undefined });
  return new Promise((res) => {
    const child = spawn(argv[0] as string, argv.slice(1), { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let timedOut = false; let aborted = false; let settled = false;
    const cap = (b: string, c: Buffer): string => { const n = b + c.toString('utf8'); return n.length > MAX_CAPTURE_BYTES ? n.slice(-MAX_CAPTURE_BYTES) : n; };
    child.stdout?.on('data', (c: Buffer) => { stdout = cap(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = cap(stderr, c); });
    const onAbort = (): void => { aborted = true; killGroup(child.pid); };
    const timer = setTimeout(() => { timedOut = true; killGroup(child.pid); }, Math.max(1, opts.timeoutMs)).unref();
    const isDomSig = opts.signal && 'addEventListener' in opts.signal && typeof (opts.signal as AbortSignal).addEventListener === 'function';
    const poll = !isDomSig && opts.signal ? setInterval(() => { if (opts.signal?.aborted) onAbort(); }, 50).unref() : undefined;
    const finish = (exitCode: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return; settled = true;
      clearTimeout(timer); if (poll) clearInterval(poll);
      if (isDomSig) (opts.signal as AbortSignal).removeEventListener('abort', onAbort);
      killGroup(child.pid);
      res({ exitCode, signal: sig, stdout, stderr, timedOut, aborted, durationMs: Date.now() - start, pid: child.pid });
    };
    if (isDomSig) (opts.signal as AbortSignal).addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => { stderr += `\n${err.message}`; finish(1, null); });
    child.once('exit', () => { if (child.pid && child.pid > 0) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ESRCH */ } } });
    child.once('close', (code, sig) => finish(code, sig));
  });
}
/** 统一 LCOV 解析器：提取命中源码相对路径与行覆盖率。 */
export function parseLcovCoverage(lcovText: string, repoRoot: string): CoverageSummary {
  const absRoot = safeReal(repoRoot); const covered = new Set<string>();
  let cur: string | null = null; let rF = 0; let rH = 0; let sawDa = false; let tF = 0; let tH = 0;
  const flush = (): void => { if (cur && !cur.startsWith('node_modules/') && !cur.startsWith('..')) { tF += rF; tH += rH; if (rH > 0) covered.add(cur); } cur = null; rF = 0; rH = 0; sawDa = false; };
  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim(); if (line.startsWith('SF:')) {
      flush();
      const sf = line.slice(3).trim(); const abs = safeReal(isAbsolute(sf) ? sf : resolve(absRoot, sf));
      cur = isInsideRoot(abs, absRoot) ? normPath(relative(absRoot, abs)) : null;
    } else if (line.startsWith('DA:') && cur) { sawDa = true; rF += 1; if (Number(line.slice(3).split(',')[1] ?? 0) > 0) rH += 1; }
    else if (line.startsWith('LF:') && !sawDa && cur) rF = Number(line.slice(3));
    else if (line.startsWith('LH:') && !sawDa && cur) rH = Number(line.slice(3));
    else if (line === 'end_of_record') flush();
  }
  flush();
  return { coveredPaths: [...covered].sort(), lineRate: tF > 0 ? tH / tF : null };
}
/** 解析 NODE_V8_COVERAGE 目录 JSON，提取真实覆盖源码路径与区间覆盖率。 */
export function collectV8Coverage(v8Dir: string, repoRoot: string): CoverageSummary {
  if (!existsSync(v8Dir)) return { coveredPaths: [], lineRate: null };
  const absRoot = safeReal(repoRoot); const covered = new Set<string>(); let totalBytes = 0; let coveredBytes = 0;
  for (const name of readdirSync(v8Dir).filter((n) => n.endsWith('.json'))) {
    let parsed: unknown; try { parsed = JSON.parse(readFileSync(join(v8Dir, name), 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { result?: unknown }).result)) continue;
    for (const sc of (parsed as { result: unknown[] }).result) {
      if (!sc || typeof sc !== 'object') continue;
      const { url, functions } = sc as { url?: unknown; functions?: unknown };
      if (typeof url !== 'string' || !url.startsWith('file://') || !Array.isArray(functions)) continue;
      let fp: string; try { fp = safeReal(fileURLToPath(url)); } catch { continue; }
      const rel = isInsideRoot(fp, absRoot) ? normPath(relative(absRoot, fp)) : '';
      if (!rel || rel.startsWith('node_modules/') || rel.startsWith('.git/')) continue;
      const ranges = functions.flatMap((fn) => (fn && typeof fn === 'object' && Array.isArray((fn as { ranges?: unknown }).ranges) ? (fn as { ranges: unknown[] }).ranges : []))
        .filter((r): r is { startOffset: number; endOffset: number; count: number } => Boolean(r && typeof r === 'object' && typeof (r as { startOffset?: unknown }).startOffset === 'number' && typeof (r as { endOffset?: unknown }).endOffset === 'number' && typeof (r as { count?: unknown }).count === 'number' && (r as { endOffset: number }).endOffset > (r as { startOffset: number }).startOffset));
      if (ranges.length === 0) continue;
      const pts = [...new Set(ranges.flatMap((r) => [r.startOffset, r.endOffset]))].sort((a, b) => a - b);
      let sTotal = 0; let sHit = 0;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const a = pts[i] as number; const b = pts[i + 1] as number; let bestLen = Infinity; let bestCnt = 0;
        for (const r of ranges) if (r.startOffset <= a && r.endOffset >= b && r.endOffset - r.startOffset < bestLen) { bestLen = r.endOffset - r.startOffset; bestCnt = r.count; }
        if (bestLen < Infinity) { sTotal += b - a; if (bestCnt > 0) sHit += b - a; }
      }
      totalBytes += sTotal; coveredBytes += sHit; if (sHit > 0) covered.add(rel);
    }
  }
  return { coveredPaths: [...covered].sort(), lineRate: totalBytes > 0 ? coveredBytes / totalBytes : null };
}
/** 统一工作树摘要：HEAD + 排序后的 dirty 状态/路径/内容 SHA；`throwOnError` 供调用方自行降级。 */
export async function computeWorktreeDigest(repoRoot: string, skipIgnored = false, throwOnError = false): Promise<string> {
  const absRoot = safeReal(repoRoot);
  const hashDir = (): string => {
    const h = createHash('sha256');
    walkFiles(absRoot, absRoot, (f) => h.update(normPath(relative(absRoot, f))).update('\0').update(hashEntry(f)).update('\n'));
    return h.digest('hex');
  };
  if (!existsSync(join(absRoot, '.git'))) return hashDir();
  try {
    const [head, dirty] = await Promise.all([execHardenedGit(absRoot, ['rev-parse', '--verify', 'HEAD']), listDirtyPaths(absRoot)]);
    const h = createHash('sha256').update(head.exitCode === 0 ? head.stdout.trim() : '<unborn>').update('\0');
    for (const d of [...dirty].sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status))) if (!skipIgnored || d.status !== '!') h.update(d.status).update('\0').update(d.path).update('\0').update(hashEntry(resolve(absRoot, d.path))).update('\n');
    return h.digest('hex');
  } catch (err) { if (throwOnError) throw err; return hashDir(); }
}
function resolveBuildArgv(repoRoot: string): readonly string[] | null {
  const p = join(repoRoot, 'package.json'); if (!isFile(p)) return null;
  try {
    if (!(JSON.parse(readFileSync(p, 'utf8')) as { scripts?: Record<string, string> }).scripts?.build) return null;
    return existsSync(join(repoRoot, 'pnpm-lock.yaml')) ? ['pnpm', 'run', 'build'] : existsSync(join(repoRoot, 'yarn.lock')) ? ['yarn', 'run', 'build'] : ['npm', 'run', 'build'];
  } catch { return null; }
}
/** Rung 3/4 主入口：实现 VerificationPort['runOracleInPlace']。 */
export async function runOracleInPlace(input: InPlaceOracleInput, optionsOrSignal?: RunOracleOptions | CancelSignal): Promise<OracleExecutionReceipt> {
  const start = Date.now();
  const opts: RunOracleOptions = isCancelSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const mk = (ok: boolean, summary: string, exitCode: number | null = null, c: MachineReportCounts = { passed: 0, failed: 0, skipped: 0 }, cov: CoverageSummary = { coveredPaths: [], lineRate: null }, errorCode?: BerryErrorCode, failureCategory?: FailureCategory): OracleExecutionReceipt => ({
    oracleId: input.oracleId, ok, exitCode, durationMs: Date.now() - start,
    passedCount: c.passed, failedCount: c.failed, skippedCount: c.skipped, coveredPaths: cov.coveredPaths, v8DiffCoverage: cov.lineRate, summary,
    ...(errorCode ? { errorCode } : {}), ...(failureCategory ? { failureCategory } : {}),
  });
  const val = validateOracleArgv(input.argv);
  if (!val.ok) return mk(false, val.reason, null, undefined, undefined, 'FIREWALL_BLOCKED');
  const absRoot = safeReal(input.repoRoot), runCwd = input.cwd ? safeReal(isAbsolute(input.cwd) ? resolve(input.cwd) : resolve(absRoot, input.cwd)) : input.repoRoot;
  if (input.cwd && ((runCwd !== absRoot && !isInsideRoot(runCwd, absRoot)) || !isDir(runCwd))) return mk(false, `Oracle cwd outside repoRoot or missing: ${input.cwd}`, null, undefined, undefined, 'FIREWALL_BLOCKED');
  if (val.framework === 'unittest') for (let i = Math.max(0, input.argv.indexOf('unittest') + 1); i < input.argv.length; i += 1) {
    const a = input.argv[i]!, rawDir = a === '-s' || a === '--start-directory' ? (input.argv[++i] ?? '') : a.startsWith('--start-directory=') ? a.slice(18) : null;
    if (rawDir !== null) { const d = safeReal(resolve(runCwd, rawDir)); if (!rawDir || (d !== absRoot && !isInsideRoot(d, absRoot)) || !isDir(d)) return mk(false, `Oracle unittest start-directory outside repoRoot or missing: ${rawDir}`, null, undefined, undefined, 'FIREWALL_BLOCKED'); }
  }
  const closure = verifyTestClosureHashes(input.repoRoot, input.lockedClosureHashes, opts.knownShadowCheckDirs);
  if (!closure.ok) return mk(false, closure.detail ?? 'Closure tampered', null, undefined, undefined, 'FIREWALL_BLOCKED');
  const digestFn = opts.computeTreeDigest ?? computeWorktreeDigest;
  let beforeDigest = await digestFn(input.repoRoot);
  if (input.candidateTreeDigest && beforeDigest !== input.candidateTreeDigest) return mk(false, 'Candidate tree digest mismatch before verification', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY');
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_TIER_MS[input.timeoutTier];
  const buildArgv = opts.runBuildBeforeTest ? resolveBuildArgv(runCwd) : null;
  let buildVerified = false;
  if (buildArgv) {
    const preSrc = !opts.computeTreeDigest && existsSync(join(absRoot, '.git')) ? await computeWorktreeDigest(input.repoRoot, true) : null;
    const b = await spawnWithGroupKill(buildArgv, { cwd: runCwd, env: sanitizeEnv(opts.env ?? process.env), timeoutMs, signal: opts.signal });
    if (b.exitCode !== 0 || b.timedOut || b.aborted) return mk(false, `Build-before-test failed: ${(b.stderr || b.stdout).trim().slice(-300)}`, b.exitCode, undefined, undefined, 'ORACLE_FAILED', classifyFailure({ exitCode: b.exitCode, stderrTail: b.stderr.slice(-4096), infraTimeout: b.timedOut }));
    const c2 = verifyTestClosureHashes(input.repoRoot, input.lockedClosureHashes, opts.knownShadowCheckDirs);
    if (!c2.ok) return mk(false, c2.detail ?? 'Closure tampered', null, undefined, undefined, 'FIREWALL_BLOCKED');
    if (preSrc !== null) {
      if ((await computeWorktreeDigest(input.repoRoot, true)) !== preSrc) return mk(false, 'Workspace mutated during build-before-test', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY');
      buildVerified = true; beforeDigest = await digestFn(input.repoRoot);
    } else if ((await digestFn(input.repoRoot)) !== beforeDigest) return mk(false, 'Workspace mutated during build-before-test', null, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY');
  }
  const port = await allocateEphemeralPort();
  const reportDir = mkdtempSync(join(tmpdir(), 'berry-oracle-'));
  const v8Dir = val.framework === 'vitest' || val.framework === 'jest' || val.framework === 'node-test' ? mkdtempSync(join(tmpdir(), 'berry-v8cov-')) : null;
  try {
    const aug = augmentWithMachineReport(input.argv, val.framework, reportDir);
    const env = sanitizeEnv(opts.env ?? process.env, { PORT: String(port), BERRY_TEST_PORT: String(port), ...(v8Dir ? { NODE_V8_COVERAGE: v8Dir } : {}), ...(val.framework === 'pytest' || val.framework === 'unittest' ? { PYTHONDONTWRITEBYTECODE: '1' } : {}) });
    const proc = await spawnWithGroupKill(aug.argv, { cwd: runCwd, env, timeoutMs, signal: opts.signal });
    const afterDigest = await digestFn(input.repoRoot);
    if ((!buildVerified && input.candidateTreeDigest && afterDigest !== input.candidateTreeDigest) || afterDigest !== beforeDigest) return mk(false, 'Workspace mutated during oracle verification (TOCTOU)', proc.exitCode, undefined, undefined, 'WORKSPACE_MUTATED_DURING_VERIFY');
    const cov = v8Dir ? collectV8Coverage(v8Dir, input.repoRoot) : (opts.lcovPath && isFile(opts.lcovPath) ? parseLcovCoverage(readFileSync(opts.lcovPath, 'utf8'), input.repoRoot) : { coveredPaths: [], lineRate: null });
    const vitestLines = val.framework === 'vitest' ? new Map<string, Set<number>>() : undefined;
    if (vitestLines) {
      const vStart = aug.argv.findIndex((a) => stripBin(a) === 'vitest') + 1, unfiltered: { raw: string; real: string }[] = [];
      for (let i = Math.max(1, vStart); i < aug.argv.length; i += 1) {
        const a = aug.argv[i]!;
        if (a.startsWith('-')) { if (!a.includes('=') && !VITEST_BOOL_FLAG_RE.test(a) && aug.argv[i + 1] && !aug.argv[i + 1]!.startsWith('-')) i += 1; continue; }
        if (i === vStart && (a === 'run' || a === 'related')) continue;
        const m = /^(.+):(\d+)(?::\d+)?$/.exec(a);
        if (m) { const k = safeReal(resolve(runCwd, m[1]!)); (vitestLines.get(k) ?? vitestLines.set(k, new Set()).get(k)!).add(Number(m[2])); }
        else unfiltered.push({ raw: normPath(a), real: safeReal(resolve(runCwd, a)) });
      }
      for (const k of [...vitestLines.keys()]) if (unfiltered.some((u) => k === u.real || (u.raw !== '' && (u.raw === '.' || k.includes(u.raw))))) vitestLines.delete(k);
    }
    const parsed = parseMachineReport(aug.reportFormat, aug.reportFile && isFile(aug.reportFile) ? readFileSync(aug.reportFile, 'utf8') : aug.reportFormat === 'unittest-text' ? proc.stderr : proc.stdout, vitestLines);
    const c: MachineReportCounts = parsed ?? { passed: 0, failed: 0, skipped: 0 };
    if (proc.timedOut || proc.aborted) return mk(false, proc.timedOut ? `Timed out after ${timeoutMs}ms` : 'Oracle aborted', proc.exitCode, c, cov, 'ORACLE_FAILED', classifyFailure({ exitCode: proc.exitCode, stderrTail: proc.stderr.slice(-4096), infraTimeout: proc.timedOut }));
    if (c.passed === 0 && c.failed === 0 && c.skipped === 0 && proc.signal === null && proc.exitCode !== 137 && (proc.exitCode === 0 || parsed !== null)) return mk(false, 'Zero tests executed', proc.exitCode, c, cov, 'ZERO_TESTS_EXECUTED');
    if (c.skipped > 0) return mk(false, `${c.skipped} skipped test(s) forbidden`, proc.exitCode, c, cov, 'ORACLE_FAILED', 'DETERMINISTIC_CODE_DEFECT');
    if (proc.exitCode !== 0 || c.failed > 0) return mk(false, `Oracle failed (exit=${proc.exitCode}, passed=${c.passed}, failed=${c.failed})`, proc.exitCode, c, cov, 'ORACLE_FAILED', classifyFailure({ exitCode: proc.exitCode, oomKilled: proc.signal === 'SIGKILL', stderrTail: (proc.stderr || proc.stdout).slice(-4096) }));
    return mk(true, `Oracle passed (${c.passed} passed)`, proc.exitCode, c, cov);
  } finally { rmSync(reportDir, { recursive: true, force: true }); if (v8Dir) rmSync(v8Dir, { recursive: true, force: true }); }
}
/** 2 探针确定性 Flaky 鉴伪：至多隔离重跑 2 次并委托 core classifyFailure 分诊。 */
export async function runFlakyProbes(input: FlakyProbeInput): Promise<FlakyProbeResult> {
  if (input.initialReceipt?.failureCategory === 'ENV_INFRA') return { category: 'ENV_INFRA', probesRun: 0, passedOnProbe: null, receipts: [] };
  const maxProbes = Math.max(1, input.maxProbes ?? 2); const receipts: OracleExecutionReceipt[] = [];
  for (let i = 0; i < maxProbes; i += 1) {
    const r = await runOracleInPlace(input.oracleInput, input.options); receipts.push(r);
    if (r.ok) return { category: classifyFailure({ exitCode: 0, stderrTail: '', sameFixturePassedOnProbe: true, touchesChangedSurface: input.touchesChangedSurface }), probesRun: i + 1, passedOnProbe: i + 1, receipts };
    if (r.failureCategory === 'ENV_INFRA') return { category: 'ENV_INFRA', probesRun: i + 1, passedOnProbe: null, receipts };
  }
  const last = receipts[receipts.length - 1];
  return { category: classifyFailure({ exitCode: last?.exitCode ?? 1, stderrTail: last?.summary ?? '', sameFixturePassedOnProbe: false, touchesChangedSurface: input.touchesChangedSurface }), probesRun: receipts.length, passedOnProbe: null, receipts };
}
