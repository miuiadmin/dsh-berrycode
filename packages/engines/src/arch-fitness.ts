/**
 * Opt-in 架构适应度校验器（.berrycode/arch-manifest.yaml，Layer 1，零外部依赖）。
 * 契约见 docs/ARCHITECTURE.md §4.4 (I4)：缺省静默，存在即校验 Layer 矩阵、Canonical Owner 与 Public API。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { globMatches, type AnalyzerFinding } from '@berrycode/core';

export interface ArchLayerRule { readonly name: string; readonly globs: readonly string[]; readonly forbidImports: readonly string[]; }
export interface ArchManifest { readonly layers: readonly ArchLayerRule[]; readonly canonicalOwners: Readonly<Record<string, string>>; readonly publicApi: Readonly<Record<string, readonly string[]>>; }

type MutableLayer = { name: string; globs: string[]; forbidImports: string[] };
const SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', '.git']);
const SRC_RE = /\.(?:tsx?|m?js)$/i;
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*(?:['"]([^'"]+)['"]|`([^`]+)`)\s*\)/g;
const EXPORT_SYM_RE = /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)|\bexport\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"][^'"]+['"]/g;
const NAMED_EXPORT_RE = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
const LOCAL_NAMED_EXPORT_RE = /\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\s*['"])/g;
const STAR_EXPORT_RE = /\bexport\s+(?:type\s+)?\*\s+from\s*['"]([^'"]+)['"]/g;

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const unquote = (s: string): string => { const t = s.trim(); return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t; };
const parseList = (v: string): string[] => (v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map(unquote).filter(Boolean) : v ? [unquote(v)] : []);
const stripYaml = (line: string): string => line.replace(/("(?:\\.|[^"])*"|'(?:\\.|[^'])*')|(?:^|\s)#.*$/g, (_, q: string | undefined) => q ?? '');
const toStrs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const splitKV = (s: string): [string, string] | null => { const i = s.indexOf(':'); return i < 0 ? null : [unquote(s.slice(0, i)), s.slice(i + 1).trim()]; };
const matchesForbid = (spec: string, pat: string): boolean => !pat ? false : pat.includes('*') || pat.includes('?') ? globMatches(pat, spec) || globMatches(pat.replace(/\*+/g, '**'), spec) : spec.includes(pat);
const parseNamedExports = (body: string): string[] => body.split(',').map((p) => { const c = p.replace(/^\s*type\s+/, '').trim(); return /\bas\s+([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? ''; }).filter(Boolean);
const insideRoot = (realRoot: string, p: string): string | null => { try { const r = realpathSync(p); return r === realRoot || r.startsWith(`${realRoot}${sep}`) ? r : null; } catch { return null; } };

function stripComments(src: string): string {
  let out = '', i = 0, tpl = false;
  const depths: number[] = [];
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

export const findArchManifestPath = (repoRoot: string): string | null =>
  ['arch-manifest.yaml', 'arch-manifest.yml'].map((f) => join(repoRoot, '.berrycode', f)).find(existsSync) ?? null;

export function parseArchManifest(raw: string): ArchManifest {
  const trimmed = raw.trim();
  if (!trimmed) return { layers: [], canonicalOwners: {}, publicApi: {} };
  if (trimmed.startsWith('{')) {
    const o = JSON.parse(trimmed) as Record<string, unknown>, rl = o.layers;
    const toL = (name: string, x: Record<string, unknown>): ArchLayerRule => ({ name, globs: toStrs(x.globs), forbidImports: toStrs(x.forbidImports ?? x.forbid_imports) });
    const layers = Array.isArray(rl) ? rl.map((r) => toL(String((r as Record<string, unknown>).name ?? ''), r as Record<string, unknown>))
      : rl && typeof rl === 'object' ? Object.entries(rl as Record<string, Record<string, unknown>>).map(([n, x]) => toL(n, x)) : [];
    const canonicalOwners = Object.fromEntries(Object.entries((o.canonicalOwners ?? o.canonical_owners ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const publicApi = Object.fromEntries(Object.entries((o.publicApi ?? o.public_api ?? {}) as Record<string, unknown>).map(([k, v]) => [k, toStrs(v)]));
    return { layers, canonicalOwners, publicApi };
  }
  const layers: MutableLayer[] = [], canonicalOwners: Record<string, string> = {}, publicApi: Record<string, string[]> = {};
  let sec: '' | 'layers' | 'canonical' | 'public' = '', cur: MutableLayer | null = null, field: '' | 'globs' | 'forbid' = '', curApi = '', layerInd = -1, fieldInd = -1;
  const setField = (l: MutableLayer, k: string, v: string, ind: number): void => {
    if (k === 'name') { l.name = unquote(v); field = ''; }
    else if (k === 'globs') { field = 'globs'; fieldInd = ind; if (v) l.globs.push(...parseList(v)); }
    else if (k === 'forbid_imports' || k === 'forbidImports') { field = 'forbid'; fieldInd = ind; if (v) l.forbidImports.push(...parseList(v)); }
  };
  for (const line of raw.split(/\r?\n/)) {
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
    if (e.isDirectory()) collectFiles(root, full, out);
    else if (e.isFile() && SRC_RE.test(e.name)) out.push(norm(relative(root, full)));
  }
}

function collectExports(realRoot: string, absFile: string, visited: Set<string>): Set<string> {
  const syms = new Set<string>();
  if (visited.has(absFile) || !existsSync(absFile)) return syms;
  visited.add(absFile);
  let text: string;
  try { text = stripComments(readFileSync(absFile, 'utf8')); } catch { return syms; }
  for (const m of text.matchAll(EXPORT_SYM_RE)) { const s = m[1] ?? m[2]; if (s) syms.add(s); }
  for (const m of text.matchAll(NAMED_EXPORT_RE)) for (const name of parseNamedExports(m[1] ?? '')) syms.add(name);
  for (const m of text.matchAll(STAR_EXPORT_RE)) {
    const spec = m[1];
    if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
    const raw = resolve(dirname(absFile), spec), stem = raw.replace(/\.[cm]?[jt]sx?$/i, '');
    const hit = [raw, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.mjs`, `${stem}/index.ts`, `${stem}/index.tsx`, `${stem}/index.js`, `${stem}/index.mjs`].map((c) => insideRoot(realRoot, c)).find((c): c is string => c !== null && statSync(c).isFile());
    if (hit) for (const s of collectExports(realRoot, hit, visited)) syms.add(s);
  }
  return syms;
}

export function runArchFitnessCheck(repoRoot: string, changedPaths?: readonly string[]): readonly AnalyzerFinding[] {
  const manifestPath = findArchManifestPath(repoRoot);
  if (!manifestPath) return [];
  const realRoot = realpathSync(resolve(repoRoot));
  if (!insideRoot(realRoot, manifestPath)) return [];
  const manifest = parseArchManifest(readFileSync(manifestPath, 'utf8')), targets = new Set<string>();
  const all = !changedPaths || changedPaths.length === 0 ? (() => { const o: string[] = []; collectFiles(realRoot, realRoot, o); return o.sort(); })() : [...changedPaths, ...Object.keys(manifest.publicApi)];
  for (const raw of all) {
    const real = insideRoot(realRoot, isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw));
    if (!real) continue;
    const rel = norm(relative(realRoot, real));
    if (SRC_RE.test(rel) && !rel.split('/').some((seg) => SKIP_DIRS.has(seg))) targets.add(rel);
  }
  const findings: AnalyzerFinding[] = [];
  const owners = Object.entries(manifest.canonicalOwners).map(([sym, owner]) => ({
    sym, owner: norm(owner), re: new RegExp(`^\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+class|function\\s*\\*?|class|interface|type|const|let|var|enum)\\s+${escRe(sym)}\\b`),
  }));
  const ownerMap = new Map(owners.map((o) => [o.sym, o.owner]));
  for (const relPath of targets) {
    let clean: string;
    try { clean = stripComments(readFileSync(join(realRoot, relPath), 'utf8')); } catch { continue; }
    const matched = manifest.layers.filter((l) => l.globs.some((g) => globMatches(g, relPath)));
    for (const m of matched.length > 0 ? clean.matchAll(IMPORT_RE) : []) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
      if (!spec) continue;
      const line = clean.slice(0, m.index ?? 0).split('\n').length;
      for (const l of matched) if (l.forbidImports.some((p) => matchesForbid(spec, p))) findings.push({ analyzer: 'arch-manifest', severity: 'error', path: relPath, line, message: `Layer ${l.name} forbids import "${spec}"` });
    }
    const lines = clean.split(/\r?\n/);
    for (const { sym, owner, re } of owners) if (relPath !== owner) for (let i = 0; i < lines.length; i++) if (re.test(lines[i] ?? '')) findings.push({ analyzer: 'arch-manifest', severity: 'error', path: relPath, line: i + 1, message: `Canonical owner violation: ${sym} belongs to ${owner}` });
    for (const m of clean.matchAll(LOCAL_NAMED_EXPORT_RE)) {
      const line = clean.slice(0, m.index ?? 0).split('\n').length;
      for (const sym of parseNamedExports(m[1] ?? '')) { const owner = ownerMap.get(sym); if (owner && relPath !== owner) findings.push({ analyzer: 'arch-manifest', severity: 'error', path: relPath, line, message: `Canonical owner violation: ${sym} belongs to ${owner}` }); }
    }
  }
  for (const [entry, reqs] of Object.entries(manifest.publicApi)) {
    const entryReal = insideRoot(realRoot, isAbsolute(entry) ? resolve(entry) : resolve(realRoot, entry));
    const exported = entryReal ? collectExports(realRoot, entryReal, new Set()) : new Set<string>();
    for (const sym of reqs) if (!exported.has(sym)) findings.push({ analyzer: 'arch-manifest', severity: 'error', path: norm(entry), message: `Public API regression: missing required export "${sym}"` });
  }
  return findings;
}
