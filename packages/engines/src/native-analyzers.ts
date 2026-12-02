/**
 * Rung 2 仓内原生增量分析器与退役残余引用校验（Layer 1，零 DSH 依赖）。
 * 契约见 docs/ARCHITECTURE.md §3.3 & §4.3 与 .agents/plans/engines/design.md §4。
 */
import { execFile, type ExecFileOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AnalyzerFinding, AnalyzerReport, CancelSignal } from '@berrycode/core';
import { findArchManifestPath, runArchFitnessCheck } from './arch-fitness.js';
import { execHardenedGit, inspectGitHead, resolveSafePath, sanitizeChildEnv } from './git-workspace.js';
import { boundedSet } from './internal.js';
export type NativeAnalyzerName = 'curia-docs' | 'tsc' | 'oxlint' | 'biome' | 'eslint' | 'ruff' | 'cargo-clippy';
export interface AnalyzerCommandSpec { readonly name: NativeAnalyzerName; readonly command: string; readonly args: readonly string[]; }
export interface CommandExecInput { readonly command: string; readonly args: readonly string[]; readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal?: CancelSignal | undefined; }
export interface CommandExecResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly aborted?: boolean; }
export type CommandExecutor = (input: CommandExecInput) => Promise<CommandExecResult>;
export interface DetectAnalyzersOptions { readonly hasBinary?: ((name: string) => boolean) | undefined; }
export interface NativeAnalyzerOptions extends DetectAnalyzersOptions { readonly signal?: CancelSignal | undefined; readonly retiredSymbols?: readonly string[] | undefined; readonly timeoutMs?: number | undefined; readonly execCommand?: CommandExecutor | undefined; }
const DEFAULT_TIMEOUT_MS = 30_000, ANSI_RE = /\x1b\[[0-9;]*m/g, TS_RE = /\.[cm]?tsx?$/i, JS_TS_RE = /\.[cm]?[jt]sx?$/i, PY_RE = /\.pyi?$/i, RS_RE = /\.rs$/i;
const BIOME_CONFIGS = ['biome.json', 'biome.jsonc'] as const, RUFF_CONFIGS = ['pyproject.toml', 'ruff.toml', '.ruff.toml'] as const;
const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml'] as const;
const CHECK_DOCS_RE = /^\[组\s*\d+\s*·\s*[^\]]+\]\s+(.+?)(?::(\d+))?\s+—\s+(.+)$/, TSC_DIAG_RE = /^(.+?)\((\d+),\d+\):\s*(error|warning)\s+(TS\d+:\s*.+)$/;
const COLON_DIAG_RE = /^([^:\s][^:]*?):(\d+)(?::\d+)?(?::|\s+-)\s+(.+)$/, WARN_MSG_RE = /^(?:warning|warn)\b|\[Warning\//i;
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const localBin = (repoRoot: string, tool: string): string => join(repoRoot, 'node_modules', '.bin', tool);
const hasAnyFile = (repoRoot: string, names: readonly string[]): boolean => names.some((n) => existsSync(join(repoRoot, n)));
const isCuriaPath = (p: string): boolean => p === 'AGENTS.md' || p.startsWith('.agents/') || p.startsWith('docs/');
/** Curia `check-docs.mjs` 候选位，按优先级：私有工作区 `.agents/tools/` → 公开镜像 `evals/fixtures/`（publish-public 的落点）。 */
const CURIA_DOCS_PATHS = ['.agents/tools/check-docs.mjs', 'evals/fixtures/check-docs.mjs'] as const;
const isCancelSignal = (v: NativeAnalyzerOptions | CancelSignal | undefined): v is CancelSignal => v !== undefined && 'aborted' in v && typeof v.aborted === 'boolean';
const realNative = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const isSafeTsconfig = (repoRoot: string, cfg: string): boolean => { const s = resolveSafePath(repoRoot, cfg); try { return s.insideRepo && !s.nestedSubmodule && statSync(s.resolvedPath).isFile(); } catch { return false; } };
const hasTsRefs = (fp: string): boolean => { try { const j = JSON.parse(readFileSync(fp, 'utf8').replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : '')).replace(/,\s*([}\]])/g, '$1')) as { references?: unknown }; return Array.isArray(j.references) && j.references.length > 0; } catch { return false; } };
const TS_VFS_BUILD_SCRIPT = `const fs=require('node:fs'),p=require('node:path'),{createRequire}=require('node:module');const tryR=(fn)=>{try{return fn();}catch{return null;}};const bin=p.resolve('node_modules/.bin/tsc'),realBin=tryR(()=>fs.realpathSync(bin))||bin;let ts=tryR(()=>createRequire(realBin)('../lib/typescript.js'))||tryR(()=>createRequire(realBin)('typescript'))||tryR(()=>createRequire(p.resolve('package.json'))('typescript'));if(!ts){const sh=tryR(()=>fs.readFileSync(realBin,'utf8'))||'',bd=p.dirname(realBin),res=(s)=>{const c=s.replace(/\\$\\{?(?:basedir|DIR|SCRIPT_DIR)\\}?/gi,bd);return p.isAbsolute(c)?c:p.resolve(bd,c);};const m=/(?:"([^"\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js))"|'([^'\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js))'|([^\\s'"\\r\\n]*typescript[\\\\/]+(?:bin[\\\\/]+tsc|lib[\\\\/]+typescript\\.js)))/i.exec(sh);if(m){const t=res(m[1]||m[2]||m[3]);ts=tryR(()=>createRequire(tryR(()=>fs.realpathSync(t))||t)('../lib/typescript.js'));}if(!ts)for(const nm of sh.matchAll(/NODE_PATH=(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s'"\\r\\n;]+))/g)){for(const seg of (nm[1]||nm[2]||nm[3]).split(p.delimiter)){const s=seg.trim();if(!s||/^\\$\\{?NODE_PATH\\}?$/.test(s))continue;const d=res(s);ts=tryR(()=>require(p.join(d,'typescript','lib','typescript.js')))||tryR(()=>createRequire(p.join(d,'_'))('typescript'));if(ts)break;}if(ts)break;}}if(!ts)throw new Error('Cannot resolve typescript from '+bin);const rc=new Map(),realAnc=(x)=>{const t=[];let c=p.resolve(x);for(;;){if(rc.has(c)){const r=rc.get(c);return t.length?p.join(r,...t.reverse()):r;}try{const r=fs.realpathSync.native(c);rc.set(c,r);return t.length?p.join(r,...t.reverse()):r;}catch{const pr=p.dirname(c);if(pr===c)return p.resolve(x);t.push(p.basename(c));c=pr;}}};const k=(x)=>{const a=realAnc(x);return ts.sys.useCaseSensitiveFileNames?a:a.toLowerCase();},vfs=new Map(),mt=new Map(),dirs=new Set(),addD=(d)=>{for(let c=k(d),pr='';c&&c!==pr;pr=c,c=p.dirname(c))dirs.add(c);},sys={...ts.sys,realpath:realAnc,createDirectory:addD,directoryExists:(d)=>dirs.has(k(d))||ts.sys.directoryExists(d),fileExists:(f)=>{const n=k(f);return vfs.has(n)?vfs.get(n)!==null:ts.sys.fileExists(f);},readFile:(f,e)=>{const n=k(f);return vfs.has(n)?(vfs.get(n)??undefined):ts.sys.readFile(f,e);},writeFile:(f,d)=>{const n=k(f);vfs.set(n,d);mt.set(n,new Date());addD(p.dirname(f));},deleteFile:(f)=>{const n=k(f);vfs.set(n,null);mt.delete(n);},getModifiedTime:(f)=>{const n=k(f);return vfs.has(n)?(vfs.get(n)===null?undefined:mt.get(n)):ts.sys.getModifiedTime?.(f);},setModifiedTime:(f,t)=>{const n=k(f);if(vfs.has(n)&&vfs.get(n)!==null)mt.set(n,t);},getFileSize:(f)=>{const n=k(f);return vfs.has(n)?(vfs.get(n)===null?0:Buffer.byteLength(vfs.get(n),'utf8')):(ts.sys.getFileSize?.(f)??0);}};const fh={getCanonicalFileName:(f)=>ts.sys.useCaseSensitiveFileNames?f:f.toLowerCase(),getCurrentDirectory:()=>sys.getCurrentDirectory(),getNewLine:()=>'\\n'};let errs=0;const host=ts.createSolutionBuilderHost(sys,undefined,(d)=>{if(d.category===ts.DiagnosticCategory.Error)errs++;process.stdout.write(ts.formatDiagnostic(d,fh));},()=>{});const st=ts.createSolutionBuilder(host,process.argv.slice(1),{force:true}).build();process.exitCode=st||errs?1:0;`;
export const sanitizeEnv = sanitizeChildEnv;
function filterSafePaths(repoRoot: string, paths: readonly string[]): { readonly rel: string; readonly abs: string }[] {
  const realRoot = resolveSafePath(repoRoot, '.').resolvedPath, out: { rel: string; abs: string }[] = [];
  for (const raw of paths) { const res = resolveSafePath(repoRoot, raw); if (!res.insideRepo || res.nestedSubmodule || !existsSync(res.resolvedPath)) continue; const rel = normPath(relative(realRoot, res.resolvedPath)); if (rel && !rel.startsWith('..')) out.push({ rel, abs: res.resolvedPath }); }
  return out;
}
function isBinaryOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean { for (const dir of (env.PATH ?? '').split(delimiter)) if (dir) try { accessSync(join(dir, name), constants.X_OK); return true; } catch { /* next */ } return false; }
function toRelPath(repoRoot: string, raw: string): string { const t = raw.trim(); if (!t) return '.';
  const abs = isAbsolute(t), root = abs ? resolveSafePath(repoRoot, '.').resolvedPath : resolve(repoRoot);
  return normPath(relative(root, abs ? resolveSafePath(repoRoot, t).resolvedPath : resolve(root, normPath(t))) || '.');
}
const TSC_CLEAN_CACHE = new Map<string, string>(), TSC_HEAD_SPECIAL_CACHE = new Map<string, { readonly syms: readonly string[]; readonly subs: readonly string[] }>(), TSC_CFG_RE = /\.jsonc?$|(?:^|\/)(?:pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/i, DTS_RE = /\.d\.[cm]?ts$/i, SKIP_SCAN = new Set(['node_modules', '.git', 'dist', 'lib', 'build', 'target']);
async function loadHeadSpecials(realRoot: string, commonDir: string, headOid: string): Promise<{ readonly syms: readonly string[]; readonly subs: readonly string[] } | null> {
  const key = `${realNative(commonDir)}\0${headOid}`, hit = TSC_HEAD_SPECIAL_CACHE.get(key); if (hit) return hit;
  const ls = await execHardenedGit(realRoot, ['ls-tree', '-r', '-z', 'HEAD']); if (ls.exitCode !== 0) return null;
  const syms: string[] = [], subs: string[] = [];
  for (const rec of ls.stdout.split('\0')) { const t = rec.indexOf('\t'); if (t > 0) { if (rec.startsWith('120000 ')) syms.push(rec.slice(t + 1)); else if (rec.startsWith('160000 ')) subs.push(rec.slice(t + 1)); } }
  return boundedSet(TSC_HEAD_SPECIAL_CACHE, key, { syms, subs }, 64);
}
async function tscRepoDigest(realRoot: string, depth = 0): Promise<string | null> {
  const h = createHash('sha256'), seenDirs = new Set<string>(), matchPath = (rel: string, inDist: boolean): boolean => (inDist ? DTS_RE.test(rel) : JS_TS_RE.test(rel) || TSC_CFG_RE.test(rel));
  const walk = (d: string, inDist: boolean): boolean => {
    const dk = d.replace(/\/+$/, ''); if (seenDirs.has(dk)) return true; seenDirs.add(dk);
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) { if (e.name === 'node_modules' || e.name === '.git') continue;
      const abs = join(d, e.name), m = matchPath(e.name, inDist);
      if (e.isSymbolicLink()) { if (m) return false; try { if (statSync(abs).isDirectory()) return false; } catch { return false; } continue; }
      if (e.isDirectory()) { if (!walk(abs, inDist || e.name === 'dist')) return false; } else if (e.isFile() && m) h.update(relative(realRoot, abs)).update('\0').update(readFileSync(abs)).update('\0');
    }
    return true;
  };
  const hi = inspectGitHead(realRoot); if (hi.ok && hi.headOid) {
    const isSubDir = (p: string): boolean => { try { return lstatSync(p).isDirectory() && existsSync(join(p, '.git')); } catch { return false; } };
    const cachedSp = TSC_HEAD_SPECIAL_CACHE.get(`${realNative(hi.commonDir)}\0${hi.headOid}`);
    const stP = execHardenedGit(realRoot, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']);
    const spP = cachedSp ? Promise.resolve(cachedSp) : loadHeadSpecials(realRoot, hi.commonDir, hi.headOid);
    const subP = cachedSp ? Promise.all(cachedSp.subs.map(async (rel) => [rel, depth < 4 && isSubDir(join(realRoot, rel)) ? await tscRepoDigest(join(realRoot, rel), depth + 1) : undefined] as const)) : null;
    const [st, special] = await Promise.all([stP, spP]);
    if (st.exitCode === 0 && special) {
      const hashFile = (rel: string): boolean => { const inDist = /(?:^|\/)dist(?:\/|$)/.test(rel), m = matchPath(rel, inDist), abs = join(realRoot, rel); try { const s = lstatSync(abs); if (s.isSymbolicLink()) { if (m) return false; try { if (statSync(abs).isDirectory()) return false; } catch { return false; } return true; } if (s.isDirectory()) return walk(abs, inDist); if (s.isFile() && m) h.update(rel).update('\0').update(readFileSync(abs)).update('\0'); } catch { h.update(`D:${rel}\0`); } return true; };
      for (const rel of special.syms) { const abs = join(realRoot, rel); if (matchPath(rel, /(?:^|\/)dist\//.test(rel))) return null; try { if (statSync(abs).isDirectory()) return null; } catch { return null; } }
      const subDigests = subP ? await subP : await Promise.all(special.subs.map(async (rel) => [rel, depth < 4 && isSubDir(join(realRoot, rel)) ? await tscRepoDigest(join(realRoot, rel), depth + 1) : undefined] as const));
      for (const [rel, sd] of subDigests) { if (sd === null) return null; if (sd !== undefined) h.update('SUB:').update(rel).update('\0').update(sd).update('\0'); else if (!hashFile(rel)) return null; }
      h.update(hi.headOid).update('\0');
      const toks = st.stdout.split('\0'), subSet = new Set(special.subs), afterSp = (s: string, n: number): string | null => { let p = -1; for (let k = 0; k < n; k += 1) { p = s.indexOf(' ', p + 1); if (p < 0) return null; } return s.slice(p + 1); };
      for (let i = 0; i < toks.length; i += 1) { const rec = toks[i]; if (!rec) continue;
        if (rec.startsWith('! ')) { const p = rec.slice(2); if (/(?:^|\/)(?:node_modules|\.git)(?:\/|$)/.test(p)) continue; if (p.endsWith('/')) { const dir = join(realRoot, p.slice(0, -1)); try { if (lstatSync(dir).isSymbolicLink()) return null; } catch { continue; } if (!walk(dir, /(?:^|\/)dist\/$/.test(p))) return null; } else if (!hashFile(p)) return null; }
        else { const p = rec.startsWith('? ') ? rec.slice(2) : rec.startsWith('1 ') ? afterSp(rec, 8) : rec.startsWith('2 ') ? (i += 1, afterSp(rec, 9)) : rec.startsWith('u ') ? afterSp(rec, 10) : null; if (p) { h.update(rec).update('\0'); if (!subSet.has(p) && !hashFile(p)) return null; } }
      }
      return h.digest('hex');
    }
  }
  try { return walk(realRoot, false) ? h.digest('hex') : null; } catch { return null; }
}
function findAllTsconfigs(repoRoot: string): string[] {
  const found: string[] = [], realRoot = realNative(repoRoot);
  const walk = (dir: string, depth: number): void => { if (depth > 4) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) { if (!e.isDirectory() || SKIP_SCAN.has(e.name)) continue;
      const abs = join(dir, e.name), cfg = `${normPath(relative(realRoot, abs))}/tsconfig.json`;
      if (existsSync(join(abs, '.git'))) continue;
      if (existsSync(join(abs, 'tsconfig.json'))) { if (isSafeTsconfig(repoRoot, cfg)) found.push(cfg); } else walk(abs, depth + 1);
    }
  };
  try { walk(realRoot, 1); } catch { /* ignore */ }
  return found.sort();
}
function findNearestTsconfigs(repoRoot: string, tsPaths: readonly string[]): string[] {
  const found = new Set<string>(), realRoot = realNative(repoRoot);
  for (const rel of tsPaths) for (let dir = posix.dirname(normPath(rel)), prev = ''; dir && dir !== '.' && dir !== '..' && !dir.startsWith('../') && dir !== prev; prev = dir, dir = posix.dirname(dir)) {
    const cfg = `${dir}/tsconfig.json`;
    if (existsSync(join(repoRoot, cfg))) { if (isSafeTsconfig(repoRoot, cfg)) { const d = normPath(relative(realRoot, realNative(join(repoRoot, dir)))); if (d && !d.startsWith('..')) found.add(`${d}/tsconfig.json`); } break; }
  }
  return [...found].sort();
}
/** 按 CURIA_DOCS_PATHS 顺序 + 两者 cwd 相对变体取首个仍过 isSafeTsconfig 的候选（仓内、非嵌套子模块、真实文件；symlink 逃逸不选），返回仓内相对路径；全不命中为 null（按「缺工具」契约不注册）。 */
function findCuriaDocsChecker(repoRoot: string): string | null {
  const realRoot = resolveSafePath(repoRoot, '.').resolvedPath, cands = [...CURIA_DOCS_PATHS, ...CURIA_DOCS_PATHS.map((p) => resolve(process.cwd(), p))];
  for (const c of cands) if (isSafeTsconfig(repoRoot, c)) { const rel = normPath(relative(realRoot, resolveSafePath(repoRoot, c).resolvedPath)); if (rel) return rel; }
  return null;
}
export function detectNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], options?: DetectAnalyzersOptions): AnalyzerCommandSpec[] {
  const allMode = changedPaths.length === 0;
  const normalized = allMode ? [] : filterSafePaths(repoRoot, changedPaths).map((p) => p.rel);
  const hasMatch = (re: RegExp): boolean => allMode || normalized.some((p) => re.test(p));
  const hasBin = options?.hasBinary ?? ((name: string) => isBinaryOnPath(name));
  const specs: AnalyzerCommandSpec[] = [];
  const curiaDocs = findCuriaDocsChecker(repoRoot); if (curiaDocs !== null && (allMode || normalized.some(isCuriaPath))) specs.push({ name: 'curia-docs', command: 'node', args: [curiaDocs, '--strict'] });
  const tscBin = localBin(repoRoot, 'tsc');
  if (existsSync(tscBin) && hasMatch(TS_RE)) {
    if (isSafeTsconfig(repoRoot, 'tsconfig.json')) specs.push(hasTsRefs(join(repoRoot, 'tsconfig.json')) ? { name: 'tsc', command: 'node', args: ['-e', TS_VFS_BUILD_SCRIPT, '--', 'tsconfig.json'] } : { name: 'tsc', command: tscBin, args: ['--noEmit'] });
    else {
      const bCfgs: string[] = [];
      for (const cfg of allMode ? findAllTsconfigs(repoRoot) : findNearestTsconfigs(repoRoot, normalized.filter((p) => TS_RE.test(p)))) {
        if (hasTsRefs(join(repoRoot, cfg))) bCfgs.push(cfg); else specs.push({ name: 'tsc', command: tscBin, args: ['-p', cfg, '--noEmit'] });
      }
      if (bCfgs.length > 0) specs.push({ name: 'tsc', command: 'node', args: ['-e', TS_VFS_BUILD_SCRIPT, '--', ...bCfgs] });
    }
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
    const line = rawLine.replace(ANSI_RE, '').trim(); if (!line) continue;
    const docsMatch = CHECK_DOCS_RE.exec(line);
    if (docsMatch?.[1] && docsMatch[3]) { const lineNo = docsMatch[2] ? Number(docsMatch[2]) : undefined; findings.push({ analyzer, severity: 'error', path: toRelPath(repoRoot, docsMatch[1]), ...(lineNo !== undefined ? { line: lineNo } : {}), message: docsMatch[3].trim() }); continue; }
    const tscMatch = TSC_DIAG_RE.exec(line);
    if (tscMatch?.[1] && tscMatch[2] && tscMatch[4]) { findings.push({ analyzer, severity: tscMatch[3] === 'warning' ? 'warn' : 'error', path: toRelPath(repoRoot, tscMatch[1]), line: Number(tscMatch[2]), message: tscMatch[4].trim() }); continue; }
    const colonMatch = COLON_DIAG_RE.exec(line);
    if (colonMatch?.[1] && colonMatch[2] && colonMatch[3]) { const msg = colonMatch[3].trim(); findings.push({ analyzer, severity: WARN_MSG_RE.test(msg) ? 'warn' : 'error', path: toRelPath(repoRoot, colonMatch[1]), line: Number(colonMatch[2]), message: msg }); }
  }
  return findings;
}
function defaultExecCommand(input: CommandExecInput): Promise<CommandExecResult> {
  return new Promise((resolvePromise) => {
    if (input.signal?.aborted) { resolvePromise({ exitCode: 130, stdout: '', stderr: '', aborted: true }); return; }
    const bin = input.command === 'node' ? process.execPath : input.command;
    const execOpts: ExecFileOptions = { cwd: input.cwd, env: input.env, timeout: input.timeoutMs, maxBuffer: 4 * 1024 * 1024, ...(input.signal instanceof AbortSignal ? { signal: input.signal } : {}) };
    execFile(bin, [...input.args], execOpts, (err, stdout, stderr) => {
      const out = String(stdout ?? ''), errOut = String(stderr ?? '');
      if (!err) { resolvePromise({ exitCode: 0, stdout: out, stderr: errOut }); return; }
      const e = err as NodeJS.ErrnoException & { code?: number | string }, aborted = Boolean(input.signal?.aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR');
      resolvePromise({ exitCode: typeof e.code === 'number' ? e.code : 1, stdout: out, stderr: errOut || (aborted ? '' : e.message), ...(aborted ? { aborted: true } : {}) });
    });
  });
}
function scanRetiredSymbols(repoRoot: string, changedPaths: readonly string[], symbols: readonly string[], signal?: CancelSignal): AnalyzerFinding[] {
  const compiled = symbols.map((symbol) => { const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return { symbol, re: new RegExp(`${/^[A-Za-z0-9_$]/.test(symbol) ? '(?<![A-Za-z0-9_$])' : ''}${esc}${/[A-Za-z0-9_$]$/.test(symbol) ? '(?![A-Za-z0-9_$])' : ''}`) }; });
  const findings: AnalyzerFinding[] = [];
  for (const { rel, abs } of filterSafePaths(repoRoot, changedPaths)) {
    if (signal?.aborted) break;
    let text: string; try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) for (const { symbol, re } of compiled) if (re.test(lines[i] ?? '')) findings.push({ analyzer: 'retired-refs', severity: 'error', path: rel, line: i + 1, message: `Stale reference to retired symbol "${symbol}"` });
  }
  return findings;
}
export async function runNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], optionsOrSignal?: NativeAnalyzerOptions | CancelSignal): Promise<AnalyzerReport> {
  const start = performance.now(), opts: NativeAnalyzerOptions = isCancelSignal(optionsOrSignal) ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const { signal, retiredSymbols, timeoutMs = DEFAULT_TIMEOUT_MS, execCommand = defaultExecCommand, hasBinary } = opts;
  if (signal?.aborted) return { ok: false, analyzersRun: [], durationMs: Math.round(performance.now() - start), findings: [] };
  const specs = detectNativeAnalyzers(repoRoot, changedPaths, { hasBinary }), env = sanitizeEnv(), analyzersRun: string[] = [], cachedAnalyzers: string[] = [], findings: AnalyzerFinding[] = [];
  let aborted = false;
  const useCache = opts.execCommand === undefined, realRoot = realNative(repoRoot);
  const repoDigest = useCache && specs.some((s) => s.name === 'tsc') ? await tscRepoDigest(realRoot) : null;
  const runSpec = async (spec: AnalyzerCommandSpec): Promise<readonly [string, readonly AnalyzerFinding[], boolean, boolean]> => {
    const cfg = spec.name === 'tsc' ? spec.args.join('\0') : '', cacheKey = useCache && spec.name === 'tsc' ? `${realRoot}\0${cfg}` : null, digest = cacheKey && repoDigest ? `${repoDigest}\0${cfg}` : null;
    if (cacheKey && digest && TSC_CLEAN_CACHE.get(cacheKey) === digest) return [spec.name, [], false, true];
    const res = await execCommand({ command: spec.command, args: spec.args, cwd: repoRoot, env, timeoutMs, signal });
    if (res.aborted || signal?.aborted) { aborted = true; return [spec.name, [], true, false]; }
    const combined = [res.stdout, res.stderr].filter(Boolean).join('\n'), parsed = parseAnalyzerOutput(spec.name, combined, repoRoot);
    if (res.exitCode !== 0 && !parsed.some((f) => f.severity === 'error')) parsed.push({ analyzer: spec.name, severity: 'error', path: '.', message: combined.replace(ANSI_RE, '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || `${spec.name} exited with code ${res.exitCode}` });
    if (cacheKey && digest && res.exitCode === 0 && parsed.length === 0) boundedSet(TSC_CLEAN_CACHE, cacheKey, digest, 64); else if (cacheKey) TSC_CLEAN_CACHE.delete(cacheKey);
    return [spec.name, parsed, false, false];
  };
  for (let i = 0; i < specs.length && !aborted && !signal?.aborted; ) {
    if (specs[i]!.name === 'tsc') {
      let j = i; while (j < specs.length && specs[j]!.name === 'tsc') j += 1;
      const batch = specs.slice(i, j), out: (readonly [string, readonly AnalyzerFinding[], boolean, boolean] | undefined)[] = new Array(batch.length); let k = 0;
      await Promise.all(Array.from({ length: Math.min(4, batch.length) }, async () => { while (k < batch.length && !aborted && !signal?.aborted) { const idx = k++; out[idx] = await runSpec(batch[idx]!); } }));
      for (const r of out) { if (!r || r[2]) continue; if (!analyzersRun.includes(r[0])) analyzersRun.push(r[0]); if (r[3] && !cachedAnalyzers.includes(r[0])) cachedAnalyzers.push(r[0]); findings.push(...r[1]); }
      i = j; continue;
    }
    const r = await runSpec(specs[i++]!); if (!r[2]) { if (!analyzersRun.includes(r[0])) analyzersRun.push(r[0]); if (r[3] && !cachedAnalyzers.includes(r[0])) cachedAnalyzers.push(r[0]); findings.push(...r[1]); }
  }
  const activeRetired = retiredSymbols?.map((s) => s.trim()).filter(Boolean) ?? [];
  if (!aborted && !signal?.aborted && activeRetired.length > 0) {
    analyzersRun.push('retired-refs');
    findings.push(...scanRetiredSymbols(repoRoot, changedPaths, activeRetired, signal));
    if (signal?.aborted) aborted = true;
  }
  if (!aborted && !signal?.aborted && findArchManifestPath(repoRoot) !== null) { analyzersRun.push('arch-manifest'); findings.push(...runArchFitnessCheck(repoRoot, changedPaths)); }
  // 缺工具与其它分析器一致：不注册、不失败（空仓契约要求 ok: true）；但 Curia 工作区（有 `.agents/`）少了检查器 = 文档验证能力静默消失，用 warn 把原因写进报告。
  // 顺序即成本：`.agents` 与检查器解析都只碰几个 stat，全量 changedPaths 的边界扫描放在最后，正常仓（含公开树）永不触发。
  if (!aborted && !signal?.aborted && existsSync(join(repoRoot, '.agents')) && findCuriaDocsChecker(repoRoot) === null && (changedPaths.length === 0 || filterSafePaths(repoRoot, changedPaths).some((p) => isCuriaPath(p.rel)))) findings.push({ analyzer: 'curia-docs', severity: 'warn', path: '.', message: 'curia-docs did not run: no check-docs.mjs at .agents/tools/ or evals/fixtures/ (Curia workspace present)' });
  return { ok: !aborted && findings.every((f) => f.severity !== 'error'), analyzersRun, cachedAnalyzers, durationMs: Math.round(performance.now() - start), findings };
}
