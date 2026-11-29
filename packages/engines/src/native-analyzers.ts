/**
 * Rung 2 仓内原生增量分析器与退役残余引用校验（Layer 1，零 DSH 依赖）。
 * 契约见 docs/ARCHITECTURE.md §3.3 & §4.3 与 .agents/plans/engines/design.md §4。
 */
import { execFile, type ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AnalyzerFinding, AnalyzerReport, CancelSignal } from '@berrycode/core';
import { findArchManifestPath, runArchFitnessCheck } from './arch-fitness.js';
import { resolveSafePath, sanitizeChildEnv } from './git-workspace.js';

export type NativeAnalyzerName = 'curia-docs' | 'tsc' | 'oxlint' | 'biome' | 'eslint' | 'ruff' | 'cargo-clippy';
export interface AnalyzerCommandSpec { readonly name: NativeAnalyzerName; readonly command: string; readonly args: readonly string[]; }
export interface CommandExecInput {
  readonly command: string; readonly args: readonly string[]; readonly cwd: string;
  readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: CancelSignal | undefined;
}
export interface CommandExecResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly aborted?: boolean; }
export type CommandExecutor = (input: CommandExecInput) => Promise<CommandExecResult>;
export interface DetectAnalyzersOptions { readonly hasBinary?: ((name: string) => boolean) | undefined; }
export interface NativeAnalyzerOptions extends DetectAnalyzersOptions {
  readonly signal?: CancelSignal | undefined;
  readonly retiredSymbols?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly execCommand?: CommandExecutor | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const TS_RE = /\.[cm]?tsx?$/i;
const JS_TS_RE = /\.[cm]?[jt]sx?$/i;
const PY_RE = /\.pyi?$/i;
const RS_RE = /\.rs$/i;
const BIOME_CONFIGS = ['biome.json', 'biome.jsonc'] as const;
const ESLINT_CONFIGS = [
  'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts',
  '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml',
] as const;
const RUFF_CONFIGS = ['pyproject.toml', 'ruff.toml', '.ruff.toml'] as const;
const CHECK_DOCS_RE = /^\[组\s*\d+\s*·\s*[^\]]+\]\s+(.+?)(?::(\d+))?\s+—\s+(.+)$/;
const TSC_DIAG_RE = /^(.+?)\((\d+),\d+\):\s*(error|warning)\s+(TS\d+:\s*.+)$/;
const COLON_DIAG_RE = /^([^:\s][^:]*?):(\d+)(?::\d+)?(?::|\s+-)\s+(.+)$/;
const WARN_MSG_RE = /^(?:warning|warn)\b|\[Warning\//i;

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const localBin = (repoRoot: string, tool: string): string => join(repoRoot, 'node_modules', '.bin', tool);
const hasAnyFile = (repoRoot: string, names: readonly string[]): boolean => names.some((n) => existsSync(join(repoRoot, n)));
const isCuriaPath = (p: string): boolean => p === 'AGENTS.md' || p.startsWith('.agents/') || p.startsWith('docs/');
const isCancelSignal = (v: NativeAnalyzerOptions | CancelSignal | undefined): v is CancelSignal => v !== undefined && 'aborted' in v && typeof v.aborted === 'boolean';
const realNative = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const isSafeTsconfig = (repoRoot: string, cfg: string): boolean => { const s = resolveSafePath(repoRoot, cfg); try { return s.insideRepo && !s.nestedSubmodule && statSync(s.resolvedPath).isFile(); } catch { return false; } };

export const sanitizeEnv = sanitizeChildEnv;

function filterSafePaths(repoRoot: string, paths: readonly string[]): { readonly rel: string; readonly abs: string }[] {
  const realRoot = resolveSafePath(repoRoot, '.').resolvedPath, out: { rel: string; abs: string }[] = [];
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
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch { /* next PATH entry */ }
  }
  return false;
}

function toRelPath(repoRoot: string, raw: string): string {
  const t = raw.trim();
  if (!t) return '.';
  const abs = isAbsolute(t), root = abs ? resolveSafePath(repoRoot, '.').resolvedPath : resolve(repoRoot);
  return normPath(relative(root, abs ? resolveSafePath(repoRoot, t).resolvedPath : resolve(root, normPath(t))) || '.');
}

const TSC_CLEAN_CACHE = new Map<string, string>(), TSC_CFG_RE = /\.jsonc?$|^(?:pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/i, DTS_RE = /\.d\.[cm]?ts$/i;
function tscRepoDigest(realRoot: string): string | null {
  const h = createHash('sha256'), walk = (d: string, inDist: boolean): boolean => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const abs = join(d, e.name), match = inDist ? DTS_RE.test(e.name) : (JS_TS_RE.test(e.name) || TSC_CFG_RE.test(e.name));
      if (e.isSymbolicLink()) { if (match) return false; try { if (statSync(abs).isDirectory()) return false; } catch { return false; } continue; }
      if (e.isDirectory()) { if (!walk(abs, inDist || e.name === 'dist')) return false; } else if (e.isFile() && match) h.update(relative(realRoot, abs)).update('\0').update(readFileSync(abs)).update('\0');
    }
    return true;
  };
  try { return walk(realRoot, false) ? h.digest('hex') : null; } catch { return null; }
}

function findNearestTsconfigs(repoRoot: string, tsPaths: readonly string[]): string[] {
  const found = new Set<string>(), realRoot = realNative(repoRoot);
  for (const rel of tsPaths) for (let dir = posix.dirname(normPath(rel)), prev = ''; dir && dir !== '.' && dir !== '..' && !dir.startsWith('../') && dir !== prev; prev = dir, dir = posix.dirname(dir)) {
    const cfg = `${dir}/tsconfig.json`;
    if (existsSync(join(repoRoot, cfg))) { if (isSafeTsconfig(repoRoot, cfg)) { const d = normPath(relative(realRoot, realNative(join(repoRoot, dir)))); if (d && !d.startsWith('..')) found.add(`${d}/tsconfig.json`); } break; }
  }
  return [...found].sort();
}

export function detectNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], options?: DetectAnalyzersOptions): AnalyzerCommandSpec[] {
  const allMode = changedPaths.length === 0;
  const normalized = allMode ? [] : filterSafePaths(repoRoot, changedPaths).map((p) => p.rel);
  const hasMatch = (re: RegExp): boolean => allMode || normalized.some((p) => re.test(p));
  const hasBin = options?.hasBinary ?? ((name: string) => isBinaryOnPath(name));
  const specs: AnalyzerCommandSpec[] = [];
  if (isSafeTsconfig(repoRoot, '.agents/tools/check-docs.mjs') && (allMode || normalized.some(isCuriaPath))) specs.push({ name: 'curia-docs', command: 'node', args: ['.agents/tools/check-docs.mjs', '--strict'] });
  const tscBin = localBin(repoRoot, 'tsc');
  if (existsSync(tscBin) && hasMatch(TS_RE)) for (const cfg of isSafeTsconfig(repoRoot, 'tsconfig.json') ? [''] : findNearestTsconfigs(repoRoot, normalized.filter((p) => TS_RE.test(p)))) {
    specs.push({ name: 'tsc', command: tscBin, args: cfg ? ['-p', cfg, '--noEmit'] : ['--noEmit'] });
  }
  const jsTsTargets = normalized.filter((p) => JS_TS_RE.test(p)), jsTsArgs = jsTsTargets.length > 0 ? jsTsTargets : ['.'];
  const oxlintBin = localBin(repoRoot, 'oxlint');
  if (existsSync(oxlintBin) && hasMatch(JS_TS_RE)) specs.push({ name: 'oxlint', command: oxlintBin, args: ['--format', 'unix', '--', ...jsTsArgs] });
  const biomeBin = localBin(repoRoot, 'biome');
  if (existsSync(biomeBin) && hasAnyFile(repoRoot, BIOME_CONFIGS) && hasMatch(JS_TS_RE)) specs.push({ name: 'biome', command: biomeBin, args: ['check', '--', ...jsTsArgs] });
  const eslintBin = localBin(repoRoot, 'eslint');
  if (existsSync(eslintBin) && hasAnyFile(repoRoot, ESLINT_CONFIGS) && hasMatch(JS_TS_RE)) specs.push({ name: 'eslint', command: eslintBin, args: ['--format', 'unix', '--', ...jsTsArgs] });
  if (hasAnyFile(repoRoot, RUFF_CONFIGS) && hasBin('ruff') && hasMatch(PY_RE)) {
    const pyTargets = normalized.filter((p) => PY_RE.test(p));
    specs.push({ name: 'ruff', command: 'ruff', args: ['check', '--output-format', 'concise', '--', ...(pyTargets.length > 0 ? pyTargets : ['.'])] });
  }
  if (existsSync(join(repoRoot, 'Cargo.toml')) && hasBin('cargo') && hasMatch(RS_RE)) specs.push({ name: 'cargo-clippy', command: 'cargo', args: ['clippy', '--message-format=short'] });
  return specs;
}

export function parseAnalyzerOutput(analyzer: string, output: string, repoRoot: string): AnalyzerFinding[] {
  const findings: AnalyzerFinding[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_RE, '').trim();
    if (!line) continue;
    const docsMatch = CHECK_DOCS_RE.exec(line);
    if (docsMatch?.[1] && docsMatch[3]) {
      const lineNo = docsMatch[2] ? Number(docsMatch[2]) : undefined;
      findings.push({ analyzer, severity: 'error', path: toRelPath(repoRoot, docsMatch[1]), ...(lineNo !== undefined ? { line: lineNo } : {}), message: docsMatch[3].trim() });
      continue;
    }
    const tscMatch = TSC_DIAG_RE.exec(line);
    if (tscMatch?.[1] && tscMatch[2] && tscMatch[4]) {
      findings.push({ analyzer, severity: tscMatch[3] === 'warning' ? 'warn' : 'error', path: toRelPath(repoRoot, tscMatch[1]), line: Number(tscMatch[2]), message: tscMatch[4].trim() });
      continue;
    }
    const colonMatch = COLON_DIAG_RE.exec(line);
    if (colonMatch?.[1] && colonMatch[2] && colonMatch[3]) {
      const msg = colonMatch[3].trim();
      findings.push({ analyzer, severity: WARN_MSG_RE.test(msg) ? 'warn' : 'error', path: toRelPath(repoRoot, colonMatch[1]), line: Number(colonMatch[2]), message: msg });
    }
  }
  return findings;
}

function defaultExecCommand(input: CommandExecInput): Promise<CommandExecResult> {
  return new Promise((resolvePromise) => {
    if (input.signal?.aborted) { resolvePromise({ exitCode: 130, stdout: '', stderr: '', aborted: true }); return; }
    const bin = input.command === 'node' ? process.execPath : input.command;
    const execOpts: ExecFileOptions = {
      cwd: input.cwd, env: input.env, timeout: input.timeoutMs, maxBuffer: 4 * 1024 * 1024,
      ...(input.signal instanceof AbortSignal ? { signal: input.signal } : {}),
    };
    execFile(bin, [...input.args], execOpts, (err, stdout, stderr) => {
      const out = String(stdout ?? ''), errOut = String(stderr ?? '');
      if (!err) { resolvePromise({ exitCode: 0, stdout: out, stderr: errOut }); return; }
      const e = err as NodeJS.ErrnoException & { code?: number | string };
      const aborted = Boolean(input.signal?.aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR');
      const exitCode = typeof e.code === 'number' ? e.code : 1;
      resolvePromise({ exitCode, stdout: out, stderr: errOut || (aborted ? '' : e.message), ...(aborted ? { aborted: true } : {}) });
    });
  });
}

function scanRetiredSymbols(repoRoot: string, changedPaths: readonly string[], symbols: readonly string[], signal?: CancelSignal): AnalyzerFinding[] {
  const compiled = symbols.map((symbol) => {
    const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { symbol, re: new RegExp(`${/^[A-Za-z0-9_$]/.test(symbol) ? '(?<![A-Za-z0-9_$])' : ''}${esc}${/[A-Za-z0-9_$]$/.test(symbol) ? '(?![A-Za-z0-9_$])' : ''}`) };
  });
  const findings: AnalyzerFinding[] = [];
  for (const { rel, abs } of filterSafePaths(repoRoot, changedPaths)) {
    if (signal?.aborted) break;
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) for (const { symbol, re } of compiled) if (re.test(lines[i] ?? '')) findings.push({ analyzer: 'retired-refs', severity: 'error', path: rel, line: i + 1, message: `Stale reference to retired symbol "${symbol}"` });
  }
  return findings;
}

export async function runNativeAnalyzers(
  repoRoot: string,
  changedPaths: readonly string[],
  optionsOrSignal?: NativeAnalyzerOptions | CancelSignal,
): Promise<AnalyzerReport> {
  const start = performance.now();
  const opts: NativeAnalyzerOptions = isCancelSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const { signal, retiredSymbols, timeoutMs = DEFAULT_TIMEOUT_MS, execCommand = defaultExecCommand, hasBinary } = opts;
  if (signal?.aborted) return { ok: false, analyzersRun: [], durationMs: Math.round(performance.now() - start), findings: [] };

  const specs = detectNativeAnalyzers(repoRoot, changedPaths, { hasBinary });
  const env = sanitizeEnv();
  const analyzersRun: string[] = [];
  const findings: AnalyzerFinding[] = [];
  let aborted = false;

  const useCache = opts.execCommand === undefined, realRoot = realNative(repoRoot);
  const repoDigest = useCache && specs.some((s) => s.name === 'tsc') ? tscRepoDigest(realRoot) : null;
  const runSpec = async (spec: AnalyzerCommandSpec): Promise<readonly [string, readonly AnalyzerFinding[], boolean]> => {
    const cfg = spec.name === 'tsc' && spec.args[0] === '-p' ? (spec.args[1] ?? '') : '', cacheKey = useCache && spec.name === 'tsc' ? `${realRoot}\0${cfg}` : null, digest = cacheKey && repoDigest ? `${repoDigest}\0${cfg}` : null;
    if (cacheKey && digest && TSC_CLEAN_CACHE.get(cacheKey) === digest) return [spec.name, [], false];
    const res = await execCommand({ command: spec.command, args: spec.args, cwd: repoRoot, env, timeoutMs, signal });
    if (res.aborted || signal?.aborted) { aborted = true; return [spec.name, [], true]; }
    const combined = [res.stdout, res.stderr].filter(Boolean).join('\n'), parsed = parseAnalyzerOutput(spec.name, combined, repoRoot);
    if (res.exitCode !== 0 && !parsed.some((f) => f.severity === 'error')) parsed.push({ analyzer: spec.name, severity: 'error', path: '.', message: combined.replace(ANSI_RE, '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || `${spec.name} exited with code ${res.exitCode}` });
    if (cacheKey && digest && res.exitCode === 0 && parsed.length === 0) { if (TSC_CLEAN_CACHE.size >= 64) TSC_CLEAN_CACHE.delete(TSC_CLEAN_CACHE.keys().next().value!); TSC_CLEAN_CACHE.set(cacheKey, digest); } else if (cacheKey) TSC_CLEAN_CACHE.delete(cacheKey);
    return [spec.name, parsed, false];
  };
  for (let i = 0; i < specs.length && !aborted && !signal?.aborted; ) {
    if (specs[i]!.name === 'tsc') {
      let j = i; while (j < specs.length && specs[j]!.name === 'tsc') j += 1;
      const batch = specs.slice(i, j), out: (readonly [string, readonly AnalyzerFinding[], boolean] | undefined)[] = new Array(batch.length); let k = 0;
      await Promise.all(Array.from({ length: Math.min(4, batch.length) }, async () => { while (k < batch.length && !aborted && !signal?.aborted) { const idx = k++; out[idx] = await runSpec(batch[idx]!); } }));
      for (const r of out) { if (!r || r[2]) continue; if (!analyzersRun.includes(r[0])) analyzersRun.push(r[0]); findings.push(...r[1]); }
      i = j; continue;
    }
    const r = await runSpec(specs[i++]!); if (!r[2]) { if (!analyzersRun.includes(r[0])) analyzersRun.push(r[0]); findings.push(...r[1]); }
  }

  const activeRetired = retiredSymbols?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!aborted && !signal?.aborted && activeRetired.length > 0) {
    analyzersRun.push('retired-refs');
    findings.push(...scanRetiredSymbols(repoRoot, changedPaths, activeRetired, signal));
    if (signal?.aborted) aborted = true;
  }

  if (!aborted && !signal?.aborted && findArchManifestPath(repoRoot) !== null) {
    analyzersRun.push('arch-manifest');
    findings.push(...runArchFitnessCheck(repoRoot, changedPaths));
  }

  return { ok: !aborted && findings.every((f) => f.severity !== 'error'), analyzersRun, durationMs: Math.round(performance.now() - start), findings };
}
