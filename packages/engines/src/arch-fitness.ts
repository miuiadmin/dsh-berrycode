/** Opt-in 架构适应度校验器（.berrycode/arch-manifest.yaml，Layer 1，零外部依赖）。契约见 docs/ARCHITECTURE.md §4.4 (I4)：缺省静默，存在即校验 Layer 矩阵、Canonical Owner 与 Public API。 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { globMatches, type AnalyzerFinding } from '@berrycode/core';
import { inspectGitHead, sanitizeChildEnv } from './git-workspace.js';
export interface ArchLayerRule { readonly name: string; readonly globs: readonly string[]; readonly forbidImports: readonly string[]; }
export interface ArchManifest { readonly layers: readonly ArchLayerRule[]; readonly canonicalOwners: Readonly<Record<string, string>>; readonly publicApi: Readonly<Record<string, readonly string[]>>; }
type MutableLayer = { name: string; globs: string[]; forbidImports: string[] };
const SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', '.git']);
const SRC_RE = /\.[cm]?[jt]sx?$/i;
const IMPORT_RE = /\b(?:import|export)(?:(?:\s+type)?\s*(?:\*(?:\s*as\s+[\w$]+)?\s+|\*|\{[^}]*\})\s*|\s+(?:type\s+)?[\w$]+(?:\s*,\s*(?:\{[^}]*\}\s*|\*\s*as\s+[\w$]+\s+)|\s+))from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*(?:['"]([^'"]+)['"]|`([^`]+)`)\s*(?:,\s*[^)]*)?\)/g;
const EXPORT_SYM_RE = /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+class|const\s+enum|function\s*\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)|\bexport(?:\s+type)?\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"][^'"]+['"]/g;
const DECL_EXPORT_RE = /(?:^|[;{}])[^\S\r\n]*export(?:\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+class|const\s+enum|function\s*\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])|(?:\s+type)?\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"][^'"]+['"])/gm;
const NAMED_EXPORT_RE = /\bexport(?:\s+type)?\s*\{([^}]*)\}/g;
const LOCAL_NAMED_EXPORT_RE = /\bexport(?:\s+type)?\s*\{([^}]*)\}(?!\s*from\s*['"])/g;
const STAR_EXPORT_RE = /\bexport(?:\s+type)?\s*\*\s*from\s*['"]([^'"]+)['"]/g;
const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const lineOf = (s: string, idx: number): number => s.slice(0, idx).split('\n').length;
const unquote = (s: string): string => { const t = s.trim(); return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t; };
const parseList = (v: string): string[] => (v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map(unquote).filter(Boolean) : v ? [unquote(v)] : []);
const stripYaml = (line: string): string => { for (let i = 0, q = ''; i < line.length; i += 1) { const c = line[i]!; if (q) { if (c === '\\' && q === '"') i += 1; else if (c === q) { if (q === "'" && line[i + 1] === "'") i += 1; else q = ''; } } else if ((c === '"' || c === "'") && (i === 0 || /[\s[:,]/.test(line[i - 1]!))) q = c; else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i).trimEnd(); } return line; };
const toStrs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const splitKV = (s: string): [string, string] | null => { const i = s.indexOf(':'); return i < 0 ? null : [unquote(s.slice(0, i)), s.slice(i + 1).trim()]; };
const compileGlob = (g: string): ((p: string) => boolean) => (g.endsWith('/**') && !/[*?]/.test(g.slice(0, -3)) ? ((pre) => (p: string) => p.startsWith(pre))(g.slice(0, -2)) : (p: string) => globMatches(g, p));
const compileForbid = (pat: string): ((spec: string) => boolean) => { if (!pat) return () => false; if (!pat.includes('*') && !pat.includes('?')) return (s) => s.includes(pat); const m = /^\*\*\/([^/*?]+)\/\*\*$/.exec(pat); if (m) { const sub = `/${m[1]}/`, pre = `${m[1]}/`; return (s) => s.includes(sub) || s.startsWith(pre); } const p2 = pat.replace(/\*+/g, '**'), bare = pat.endsWith('/**') ? pat.slice(0, -3) : ''; return (s) => globMatches(pat, s) || globMatches(p2, s) || (bare !== '' && globMatches(bare, s)); };
const parseNamedExports = (body: string): string[] => body.split(',').map((p) => { const c = p.replace(/^\s*type\s+/, '').trim(); return /\bas\s+([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? ''; }).filter(Boolean);
const insideRoot = (realRoot: string, p: string): string | null => { try { const r = realpathSync(p); return r === realRoot || r.startsWith(`${realRoot}${sep}`) ? r : null; } catch { return null; } };
function stripComments(src: string): string {
  let out = '', i = 0, tpl = false; const depths: number[] = [];
  while (i < src.length) {
    const ch = src[i]!, nx = src[i + 1];
    if (tpl) {
      if (ch === '\\' && nx !== undefined) { out += ch + nx; i += 2; }
      else if (ch === '`') { out += ch; i += 1; tpl = false; }
      else if (ch === '$' && nx === '{') { out += '${'; i += 2; tpl = false; depths.push(0); }
      else { out += ch; i += 1; }
    } else if (ch === '/' && nx === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i += 1; } }
    else if (ch === '/' && nx === '*') {
      out += '  '; i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      if (i < src.length) { out += '  '; i += 2; }
    } else if (ch === "'" || ch === '"') {
      const q = ch; out += ch; i += 1;
      while (i < src.length) { const c = src[i]!; out += c; i += 1; if (c === '\\' && i < src.length) { out += src[i]!; i += 1; } else if (c === q || c === '\n') break; }
    } else if (ch === '`') { out += ch; i += 1; tpl = true; }
    else if (depths.length > 0 && ch === '{') { depths[depths.length - 1]! += 1; out += ch; i += 1; }
    else if (depths.length > 0 && ch === '}') { const top = depths[depths.length - 1]!; out += ch; i += 1; if (top === 0) { depths.pop(); tpl = true; } else depths[depths.length - 1] = top - 1; }
    else { out += ch; i += 1; }
  }
  return out;
}
export const findArchManifestPath = (repoRoot: string): string | null => ['arch-manifest.yaml', 'arch-manifest.yml'].map((f) => join(repoRoot, '.berrycode', f)).find(existsSync) ?? null;

export function parseArchManifest(raw: string): ArchManifest {
  const src = raw.replace(/^\uFEFF/, ''), trimmed = src.trim(), empty: ArchManifest = { layers: [], canonicalOwners: {}, publicApi: {} };
  if (!trimmed) return empty;
  if (trimmed.startsWith('{')) {
    const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
    let o: unknown; try { o = JSON.parse(trimmed); } catch { return empty; }
    if (!isObj(o)) return empty;
    const rl = o.layers, co = o.canonicalOwners ?? o.canonical_owners, pa = o.publicApi ?? o.public_api;
    const toL = (name: string, x: Record<string, unknown>): ArchLayerRule => ({ name, globs: toStrs(x.globs), forbidImports: toStrs(x.forbidImports ?? x.forbid_imports) });
    const layers = Array.isArray(rl) ? rl.filter(isObj).map((r) => toL(String(r.name ?? ''), r))
      : isObj(rl) ? Object.entries(rl).filter(([, x]) => isObj(x)).map(([n, x]) => toL(n, x as Record<string, unknown>)) : [];
    const canonicalOwners = isObj(co) ? Object.fromEntries(Object.entries(co).map(([k, v]) => [k, String(v)])) : {};
    const publicApi = isObj(pa) ? Object.fromEntries(Object.entries(pa).map(([k, v]) => [k, toStrs(v)])) : {};
    return { layers, canonicalOwners, publicApi };
  }
  const layers: MutableLayer[] = [], canonicalOwners: Record<string, string> = {}, publicApi: Record<string, string[]> = {};
  let sec: '' | 'layers' | 'canonical' | 'public' = '', cur: MutableLayer | null = null, field: '' | 'globs' | 'forbid' = '', curApi = '', layerInd = -1, fieldInd = -1;
  const setField = (l: MutableLayer, k: string, v: string, ind: number): void => {
    if (k === 'name') { l.name = unquote(v); field = ''; }
    else if (k === 'globs') { field = 'globs'; fieldInd = ind; if (v) l.globs.push(...parseList(v)); }
    else if (k === 'forbid_imports' || k === 'forbidImports') { field = 'forbid'; fieldInd = ind; if (v) l.forbidImports.push(...parseList(v)); }
  };
  for (const line of src.split(/\r?\n/)) {
    const clean = stripYaml(line), t = clean.trim();
    if (!t) continue;
    const ind = clean.search(/\S/);
    if (ind === 0) {
      cur = null; field = ''; curApi = '';
      const k = splitKV(t)?.[0] ?? '';
      sec = k === 'layers' ? 'layers' : k === 'canonical_owners' || k === 'canonicalOwners' ? 'canonical' : k === 'public_api' || k === 'publicApi' ? 'public' : '';
      continue;
    }
    if (sec === 'layers') {
      if (t.startsWith('- ')) {
        const item = t.slice(2).trim();
        if (cur && field && ind >= fieldInd && ind > layerInd) (field === 'globs' ? cur.globs : cur.forbidImports).push(unquote(item));
        else { cur = { name: '', globs: [], forbidImports: [] }; layers.push(cur); layerInd = ind; field = ''; const kv = splitKV(item); if (kv) setField(cur, kv[0], kv[1], ind + 2); }
      } else {
        const kv = splitKV(t);
        if (!kv) continue;
        if (cur && ind > layerInd && ['name', 'globs', 'forbid_imports', 'forbidImports'].includes(kv[0])) setField(cur, kv[0], kv[1], ind);
        else { cur = { name: kv[0], globs: [], forbidImports: [] }; layers.push(cur); layerInd = ind; field = ''; }
      }
    } else if (sec === 'canonical') { const kv = splitKV(t); if (kv?.[0] && kv[1]) canonicalOwners[kv[0]] = unquote(kv[1]); }
    else if (sec === 'public') {
      if (t.startsWith('- ') && curApi) publicApi[curApi]?.push(unquote(t.slice(2)));
      else { const kv = splitKV(t); if (kv?.[0]) { curApi = kv[0]; publicApi[curApi] = kv[1] ? parseList(kv[1]) : []; } }
    }
  }
  return { layers, canonicalOwners, publicApi };
}
function collectFiles(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) collectFiles(root, full, out); else if (e.isFile() && SRC_RE.test(e.name)) out.push(norm(relative(root, full)));
  }
}
function collectExports(realRoot: string, absFile: string, visited: Set<string>): Set<string> {
  const syms = new Set<string>();
  if (visited.has(absFile) || !existsSync(absFile)) return syms;
  visited.add(absFile);
  let text: string; try { text = stripComments(readFileSync(absFile, 'utf8')); } catch { return syms; }
  for (const m of text.matchAll(EXPORT_SYM_RE)) { const s = m[1] ?? m[2]; if (s) syms.add(s); }
  for (const m of text.matchAll(NAMED_EXPORT_RE)) for (const name of parseNamedExports(m[1] ?? '')) syms.add(name);
  for (const m of text.matchAll(STAR_EXPORT_RE)) {
    const spec = m[1]; if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
    const raw = resolve(dirname(absFile), spec), stem = raw.replace(SRC_RE, '');
    const hit = [raw, ...RESOLVE_EXTS.flatMap((e) => [`${stem}${e}`, `${stem}/index${e}`])].map((c) => insideRoot(realRoot, c)).find((c): c is string => c !== null && statSync(c).isFile());
    if (hit) for (const s of collectExports(realRoot, hit, visited)) syms.add(s);
  }
  return syms;
}
const forbidTokens = (layers: readonly ArchLayerRule[]): string[] | null => {
  const toks = new Set<string>();
  for (const l of layers) for (const pat of l.forbidImports) {
    if (!pat) continue;
    const lit = !pat.includes('*') && !pat.includes('?') ? pat : /^\*\*\/([^/*?]+)\/\*\*$/.exec(pat)?.[1]?.concat('/') ?? pat.replace(/\/\*\*$/, '').replace(/\*+/g, '**').replace(/\*\*\//g, '*').split(/[*?]+/).reduce((a, b) => (b.length > a.length ? b : a), '');
    if (lit.length < 2) return null;
    toks.add(lit);
  }
  return [...toks];
};
function gitGrepCandidates(realRoot: string, forbidPats: readonly string[] | null, ownerSyms: readonly string[]): string[] | null {
  if (!existsSync(join(realRoot, '.git'))) return null;
  const pats = [...(forbidPats ?? ['import', 'require', 'from']), ...ownerSyms]; if (pats.length === 0) return []; if (pats.length > 1024) return null;
  const base = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotepath=false'];
  const opts = { cwd: realRoot, env: sanitizeChildEnv(), encoding: 'utf8' as const, maxBuffer: 16 * 1024 * 1024 }, patArgs = pats.flatMap((p) => ['-e', p]);
  const specs = ['--', ...RESOLVE_EXTS.map((e) => `:(icase)*${e}`), ':(exclude)node_modules', ':(exclude)dist', ':(exclude)lib', ':(exclude)*/node_modules/*', ':(exclude)*/dist/*', ':(exclude)*/lib/*'];
  const s = spawnSync('git', [...base, '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching'], opts);
  if (s.error || s.status !== 0) return null;
  const mergeStatus = (out: Set<string>, includeDirty: boolean): void => {
    const toks = s.stdout.split('\0'), afterSp = (x: string, n: number): string | null => { let p = -1; for (let k = 0; k < n; k += 1) { p = x.indexOf(' ', p + 1); if (p < 0) return null; } return x.slice(p + 1); };
    for (let i = 0; i < toks.length; i += 1) {
      const r = toks[i]; if (!r) continue;
      if (r.startsWith('! ')) { const p = r.slice(2); if (p.split('/').some((seg) => SKIP_DIRS.has(seg))) continue; if (p.endsWith('/')) { const dir = join(realRoot, p.slice(0, -1)); try { if (lstatSync(dir).isDirectory()) { const ign: string[] = []; collectFiles(realRoot, dir, ign); for (const f of ign) out.add(f); } } catch { /* ignore */ } } else if (SRC_RE.test(p)) out.add(p); }
      else if (includeDirty) { const p = r.startsWith('? ') ? r.slice(2) : r.startsWith('1 ') ? afterSp(r, 8) : r.startsWith('2 ') ? (i += 1, afterSp(r, 9)) : r.startsWith('u ') ? afterSp(r, 10) : null; if (p) out.add(p); }
    }
  };
  const hi = inspectGitHead(realRoot), packDir = hi.ok ? join(hi.commonDir, 'objects', 'pack') : '';
  if (packDir && existsSync(packDir) && readdirSync(packDir).some((f) => f.endsWith('.pack'))) {
    const g = spawnSync('git', [...base, 'grep', '-l', '-z', '-a', '-F', ...patArgs, 'HEAD', ...specs], opts);
    if (!g.error && (g.status === 0 || g.status === 1)) { const out = new Set<string>(g.stdout ? g.stdout.split('\0').filter(Boolean).map((p) => (p.startsWith('HEAD:') ? p.slice(5) : p)) : []); mergeStatus(out, true); return [...out].sort(); }
  }
  const res = spawnSync('git', [...base, 'grep', '-l', '-z', '-a', '-F', ...patArgs, ...specs], opts);
  if (res.error || (res.status !== 0 && res.status !== 1)) return null;
  const out = new Set<string>(res.stdout ? res.stdout.split('\0').filter(Boolean) : []);
  mergeStatus(out, true); return [...out].sort();
}
export function runArchFitnessCheck(repoRoot: string, changedPaths?: readonly string[]): readonly AnalyzerFinding[] {
  const manifestPath = findArchManifestPath(repoRoot); if (!manifestPath) return [];
  const realRoot = realpathSync(resolve(repoRoot)); if (!insideRoot(realRoot, manifestPath)) return [];
  const manifest = parseArchManifest(readFileSync(manifestPath, 'utf8')), targets = new Set<string>();
  const compiledLayers = manifest.layers.map((l) => ({ name: l.name, globs: l.globs.map(compileGlob), forbids: l.forbidImports.map(compileForbid) }));
  const ownerMap = new Map(Object.entries(manifest.canonicalOwners).map(([sym, owner]) => [sym, norm(owner)])), ownerSyms = [...ownerMap.keys()];
  const ownerRe = ownerSyms.length > 0 ? new RegExp(`(?<![A-Za-z0-9_$])(?:${ownerSyms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![A-Za-z0-9_$])`) : null;
  const addSafe = (raw: string): void => { const real = insideRoot(realRoot, isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw)); if (!real) return; const rel = norm(relative(realRoot, real)); if (SRC_RE.test(rel) && !rel.split('/').some((seg) => SKIP_DIRS.has(seg))) targets.add(rel); };
  if (!changedPaths?.length) {
    const fast = gitGrepCandidates(realRoot, forbidTokens(manifest.layers), ownerSyms);
    if (fast !== null) { for (const rel of fast) if (SRC_RE.test(rel) && !rel.split('/').some((seg) => SKIP_DIRS.has(seg))) addSafe(rel); }
    else { const o: string[] = []; collectFiles(realRoot, realRoot, o); for (const rel of o.sort()) targets.add(rel); }
  } else for (const raw of [...changedPaths, ...Object.keys(manifest.publicApi)]) addSafe(raw);
  const findings: AnalyzerFinding[] = [];
  const add = (path: string, message: string, line?: number): void => { findings.push({ analyzer: 'arch-manifest', severity: 'error', path, ...(line !== undefined ? { line } : {}), message }); };
  const checkOwner = (relPath: string, sym: string, line: number): void => { const owner = ownerMap.get(sym); if (owner && relPath !== owner) add(relPath, `Canonical owner violation: ${sym} belongs to ${owner}`, line); };
  for (const relPath of targets) {
    const matched = compiledLayers.filter((l) => l.globs.some((fn) => fn(relPath))), checkImp = matched.some((l) => l.forbids.length > 0);
    if (!checkImp && !ownerRe) continue;
    let raw: string; try { raw = readFileSync(join(realRoot, relPath), 'utf8'); } catch { continue; }
    const wantImp = checkImp && (raw.includes("'") || raw.includes('"') || raw.includes('`')), wantOwn = Boolean(ownerRe?.test(raw));
    if (!wantImp && !wantOwn) continue;
    const clean = raw.includes('//') || raw.includes('/*') ? stripComments(raw) : raw;
    for (const m of wantImp ? clean.matchAll(IMPORT_RE) : []) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4]; if (!spec) continue;
      const line = lineOf(clean, m.index ?? 0);
      for (const l of matched) if (l.forbids.some((fn) => fn(spec))) add(relPath, `Layer ${l.name} forbids import "${spec}"`, line);
    }
    if (wantOwn) {
      for (const m of clean.matchAll(DECL_EXPORT_RE)) checkOwner(relPath, (m[1] ?? m[2])!, lineOf(clean, m.index ?? 0));
      for (const m of clean.matchAll(LOCAL_NAMED_EXPORT_RE)) { const line = lineOf(clean, m.index ?? 0); for (const sym of parseNamedExports(m[1] ?? '')) checkOwner(relPath, sym, line); }
    }
  }
  for (const [entry, reqs] of Object.entries(manifest.publicApi)) {
    const entryReal = insideRoot(realRoot, isAbsolute(entry) ? resolve(entry) : resolve(realRoot, entry));
    const exported = entryReal ? collectExports(realRoot, entryReal, new Set()) : new Set<string>();
    for (const sym of reqs) if (!exported.has(sym)) add(norm(entry), `Public API regression: missing required export "${sym}"`);
  }
  return findings;
}
