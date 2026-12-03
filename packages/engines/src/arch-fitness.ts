/**
 * 架构适应度校验器（Layer 1，零外部依赖）。契约见 docs/ARCHITECTURE.md §4.4 (I4) 与 V2-R10：
 * - 无 `.berrycode/arch-manifest.yaml`：对 changedPaths 运行零配置内置检查（生产禁引测试、跨包相对越界、相对 import 环），
 *   默认 `warn`，`strict` 升级为 `error`，`off` 关闭；
 * - 有 manifest：校验 Layer 矩阵、Canonical Owner 与 Public API（一律 `error`）；manifest 格式错误（未知键/畸形行）同样报 `error`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { globMatches, type AnalyzerFinding } from '@berrycode/core';
import { inspectGitHead, realInside as insideRoot, sanitizeChildEnv, toPosixPath as norm } from './git-workspace.js';
import { findImportCycle } from './import-graph.js';

export interface ArchLayerRule {
  readonly name: string;
  readonly globs: readonly string[];
  readonly forbidImports: readonly string[];
}

export interface ArchManifest {
  readonly layers: readonly ArchLayerRule[];
  readonly canonicalOwners: Readonly<Record<string, string>>;
  readonly publicApi: Readonly<Record<string, readonly string[]>>;
}

interface MutableLayer {
  name: string;
  globs: string[];
  forbidImports: string[];
}

interface CompiledLayer {
  readonly name: string;
  readonly globs: readonly ((p: string) => boolean)[];
  readonly forbids: readonly ((s: string) => boolean)[];
}

interface YamlParseState {
  sec: '' | 'layers' | 'canonical' | 'public';
  cur: MutableLayer | null;
  field: '' | 'globs' | 'forbid';
  curApi: string;
  layerInd: number;
  fieldInd: number;
  readonly layers: MutableLayer[];
  readonly canonicalOwners: Record<string, string>;
  readonly publicApi: Record<string, string[]>;
  readonly errors: string[];
  lineNo: number;
}

export interface ArchManifestParseResult {
  readonly manifest: ArchManifest;
  readonly errors: readonly string[];
}

const LAYER_FIELD_KEYS = new Set(['name', 'globs', 'forbid_imports', 'forbidImports']);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', '.git']);
const SRC_RE = /\.[cm]?[jt]sx?$/i;
const IMPORT_RE =
  /\b(?:import|export)(?:(?:\s+type)?\s*(?:\*(?:\s*as\s+[\w$]+)?\s+|\*|\{[^}]*\})\s*|\s+(?:type\s+)?[\w$]+(?:\s*,\s*(?:\{[^}]*\}\s*|\*\s*as\s+[\w$]+\s+)|\s+))from\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*(?:['"]([^'"]+)['"]|`([^`]+)`)\s*(?:,\s*[^)]*)?\)/g;
const EXPORT_SYM_RE =
  /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+class|const\s+enum|function\s*\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)|\bexport(?:\s+type)?\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"][^'"]+['"]/g;
const DECL_EXPORT_RE =
  /(?:^|[;{}])[^\S\r\n]*export(?:\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+class|const\s+enum|function\s*\*?|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])|(?:\s+type)?\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"][^'"]+['"])/gm;
const NAMED_EXPORT_RE = /\bexport(?:\s+type)?\s*\{([^}]*)\}/g;
const LOCAL_NAMED_EXPORT_RE = /\bexport(?:\s+type)?\s*\{([^}]*)\}(?!\s*from\s*['"])/g;
const STAR_EXPORT_RE = /\bexport(?:\s+type)?\s*\*\s*from\s*['"]([^'"]+)['"]/g;
const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TEST_IMPORT_FROM_PROD_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/i;
const TEST_SELF_PATH_RE = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const lineOf = (s: string, idx: number): number => s.slice(0, idx).split('\n').length;

const unquote = (s: string): string => {
  const t = s.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

const parseList = (v: string): string[] =>
  v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1).split(',').map(unquote).filter(Boolean) : v ? [unquote(v)] : [];

const stripYaml = (line: string): string => {
  let q = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (q) {
      if (c === '\\' && q === '"') i += 1;
      else if (c === q) {
        if (q === "'" && line[i + 1] === "'") i += 1;
        else q = '';
      }
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s[:,]/.test(line[i - 1]!))) {
      q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
};

const toStrs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

const splitKV = (s: string): [string, string] | null => {
  const i = s.indexOf(':');
  return i < 0 ? null : [unquote(s.slice(0, i)), s.slice(i + 1).trim()];
};

const compileGlob = (g: string): ((p: string) => boolean) => {
  if (g.endsWith('/**') && !/[*?]/.test(g.slice(0, -3))) {
    const pre = g.slice(0, -2);
    return (p: string) => p.startsWith(pre);
  }
  return (p: string) => globMatches(g, p);
};

const compileForbid = (pat: string): ((spec: string) => boolean) => {
  if (!pat) return () => false;
  if (!pat.includes('*') && !pat.includes('?')) return (s) => s.includes(pat);
  const m = /^\*\*\/([^/*?]+)\/\*\*$/.exec(pat);
  if (m) {
    const sub = `/${m[1]}/`;
    const pre = `${m[1]}/`;
    return (s) => s.includes(sub) || s.startsWith(pre);
  }
  const p2 = pat.replace(/\*+/g, '**');
  const bare = pat.endsWith('/**') ? pat.slice(0, -3) : '';
  return (s) => globMatches(pat, s) || globMatches(p2, s) || (bare !== '' && globMatches(bare, s));
};

const parseNamedExports = (body: string): string[] =>
  body
    .split(',')
    .map((p) => {
      const c = p.replace(/^\s*type\s+/, '').trim();
      return /\bas\s+([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(c)?.[1] ?? '';
    })
    .filter(Boolean);

function consumeBlockComment(src: string, start: number): { readonly text: string; readonly next: number } {
  let out = '  ';
  let i = start + 2;
  while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
    out += src[i] === '\n' ? '\n' : ' ';
    i += 1;
  }
  if (i < src.length) {
    out += '  ';
    i += 2;
  }
  return { text: out, next: i };
}

function consumeQuotedString(src: string, start: number): { readonly text: string; readonly next: number } {
  const q = src[start]!;
  let out = q;
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    out += c;
    i += 1;
    if (c === '\\' && i < src.length) {
      out += src[i]!;
      i += 1;
    } else if (c === q || c === '\n') {
      break;
    }
  }
  return { text: out, next: i };
}

function consumeTemplateStep(
  src: string,
  i: number,
  depths: number[],
): { readonly text: string; readonly next: number; readonly stillTpl: boolean } {
  const ch = src[i]!;
  const nx = src[i + 1];
  if (ch === '\\' && nx !== undefined) return { text: ch + nx, next: i + 2, stillTpl: true };
  if (ch === '`') return { text: ch, next: i + 1, stillTpl: false };
  if (ch === '$' && nx === '{') {
    depths.push(0);
    return { text: '${', next: i + 2, stillTpl: false };
  }
  return { text: ch, next: i + 1, stillTpl: true };
}

function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let tpl = false;
  const depths: number[] = [];
  while (i < src.length) {
    const ch = src[i]!;
    const nx = src[i + 1];
    if (tpl) {
      const step = consumeTemplateStep(src, i, depths);
      out += step.text;
      i = step.next;
      tpl = step.stillTpl;
    } else if (ch === '/' && nx === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i += 1;
      }
    } else if (ch === '/' && nx === '*') {
      const blk = consumeBlockComment(src, i);
      out += blk.text;
      i = blk.next;
    } else if (ch === "'" || ch === '"') {
      const str = consumeQuotedString(src, i);
      out += str.text;
      i = str.next;
    } else if (ch === '`') {
      out += ch;
      i += 1;
      tpl = true;
    } else if (depths.length > 0 && ch === '{') {
      depths[depths.length - 1]! += 1;
      out += ch;
      i += 1;
    } else if (depths.length > 0 && ch === '}') {
      const top = depths[depths.length - 1]!;
      out += ch;
      i += 1;
      if (top === 0) {
        depths.pop();
        tpl = true;
      } else {
        depths[depths.length - 1] = top - 1;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

export const findArchManifestPath = (repoRoot: string): string | null =>
  ['arch-manifest.yaml', 'arch-manifest.yml'].map((f) => join(repoRoot, '.berrycode', f)).find(existsSync) ?? null;

function parseJsonArchManifest(trimmed: string): ArchManifest {
  const empty: ArchManifest = { layers: [], canonicalOwners: {}, publicApi: {} };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  let o: unknown;
  try {
    o = JSON.parse(trimmed);
  } catch {
    return empty;
  }
  if (!isObj(o)) return empty;
  const rl = o.layers;
  const co = o.canonicalOwners ?? o.canonical_owners;
  const pa = o.publicApi ?? o.public_api;
  const toL = (name: string, x: Record<string, unknown>): ArchLayerRule => ({
    name,
    globs: toStrs(x.globs),
    forbidImports: toStrs(x.forbidImports ?? x.forbid_imports),
  });
  const layers = Array.isArray(rl)
    ? rl.filter(isObj).map((r) => toL(String(r.name ?? ''), r))
    : isObj(rl)
      ? Object.entries(rl)
          .filter(([, x]) => isObj(x))
          .map(([n, x]) => toL(n, x as Record<string, unknown>))
      : [];
  const canonicalOwners = isObj(co) ? Object.fromEntries(Object.entries(co).map(([k, v]) => [k, String(v)])) : {};
  const publicApi = isObj(pa) ? Object.fromEntries(Object.entries(pa).map(([k, v]) => [k, toStrs(v)])) : {};
  return { layers, canonicalOwners, publicApi };
}

function applyLayerField(state: YamlParseState, l: MutableLayer, k: string, v: string, ind: number): void {
  if (k === 'name') {
    l.name = unquote(v);
    state.field = '';
  } else if (k === 'globs') {
    state.field = 'globs';
    state.fieldInd = ind;
    if (v) l.globs.push(...parseList(v));
  } else if (k === 'forbid_imports' || k === 'forbidImports') {
    state.field = 'forbid';
    state.fieldInd = ind;
    if (v) l.forbidImports.push(...parseList(v));
  }
}

const yamlError = (state: YamlParseState, msg: string): void => {
  state.errors.push(`line ${state.lineNo}: ${msg}`);
};

function startListLayer(state: YamlParseState, item: string, ind: number): void {
  const kv = splitKV(item);
  if (!kv) {
    yamlError(state, `layer list item must be a "key: value" mapping, got "${item}"`);
    return;
  }
  state.cur = { name: '', globs: [], forbidImports: [] };
  state.layers.push(state.cur);
  state.layerInd = ind;
  state.field = '';
  if (!LAYER_FIELD_KEYS.has(kv[0])) {
    yamlError(state, `unknown layer key "${kv[0]}" (allowed: name, globs, forbid_imports)`);
    return;
  }
  applyLayerField(state, state.cur, kv[0], kv[1], ind + 2);
}

function parseLayerYamlLine(state: YamlParseState, t: string, ind: number): void {
  if (t.startsWith('- ')) {
    const item = t.slice(2).trim();
    if (state.cur && state.field && ind >= state.fieldInd && ind > state.layerInd) {
      (state.field === 'globs' ? state.cur.globs : state.cur.forbidImports).push(unquote(item));
      return;
    }
    startListLayer(state, item, ind);
    return;
  }
  const kv = splitKV(t);
  if (!kv) {
    yamlError(state, `malformed layers line "${t}"`);
    return;
  }
  if (state.cur && ind > state.layerInd) {
    if (LAYER_FIELD_KEYS.has(kv[0])) applyLayerField(state, state.cur, kv[0], kv[1], ind);
    else yamlError(state, `unknown layer key "${kv[0]}" (allowed: name, globs, forbid_imports)`);
    return;
  }
  state.cur = { name: kv[0], globs: [], forbidImports: [] };
  state.layers.push(state.cur);
  state.layerInd = ind;
  state.field = '';
}

function resolveManifestSection(k: string): YamlParseState['sec'] {
  if (k === 'layers') return 'layers';
  if (k === 'canonical_owners' || k === 'canonicalOwners') return 'canonical';
  if (k === 'public_api' || k === 'publicApi') return 'public';
  return '';
}

function parsePublicYamlLine(state: YamlParseState, t: string): void {
  if (t.startsWith('- ')) {
    if (state.curApi) state.publicApi[state.curApi]?.push(unquote(t.slice(2)));
    else yamlError(state, `public_api list item "${t}" has no entry file key`);
    return;
  }
  const kv = splitKV(t);
  if (!kv?.[0]) {
    yamlError(state, `malformed public_api line "${t}"`);
    return;
  }
  state.curApi = kv[0];
  state.publicApi[state.curApi] = kv[1] ? parseList(kv[1]) : [];
}

function parseCanonicalYamlLine(state: YamlParseState, t: string): void {
  const kv = splitKV(t);
  if (kv?.[0] && kv[1]) state.canonicalOwners[kv[0]] = unquote(kv[1]);
  else yamlError(state, `canonical_owners line must be "Symbol: owner/path", got "${t}"`);
}

function enterTopLevelSection(state: YamlParseState, t: string): void {
  state.cur = null;
  state.field = '';
  state.curApi = '';
  const kv = splitKV(t);
  state.sec = resolveManifestSection(kv?.[0] ?? '');
  if (!kv) yamlError(state, `malformed top-level line "${t}"`);
  else if (!state.sec && kv[0] !== 'version') yamlError(state, `unknown top-level key "${kv[0]}" (allowed: layers, canonical_owners, public_api)`);
}

export function parseArchManifest(raw: string): ArchManifest {
  return parseArchManifestStrict(raw).manifest;
}

/** Parses the manifest and reports unknown keys / malformed lines instead of silently dropping them. */
export function parseArchManifestStrict(raw: string): ArchManifestParseResult {
  const src = raw.replace(/^\uFEFF/, '');
  const trimmed = src.trim();
  if (!trimmed) return { manifest: { layers: [], canonicalOwners: {}, publicApi: {} }, errors: [] };
  if (trimmed.startsWith('{')) return { manifest: parseJsonArchManifest(trimmed), errors: [] };

  const state: YamlParseState = {
    sec: '',
    cur: null,
    field: '',
    curApi: '',
    layerInd: -1,
    fieldInd: -1,
    layers: [],
    canonicalOwners: {},
    publicApi: {},
    errors: [],
    lineNo: 0,
  };

  for (const line of src.split(/\r?\n/)) {
    state.lineNo += 1;
    const clean = stripYaml(line);
    const t = clean.trim();
    if (!t) continue;
    const ind = clean.search(/\S/);
    if (ind === 0) enterTopLevelSection(state, t);
    else if (state.sec === 'layers') parseLayerYamlLine(state, t, ind);
    else if (state.sec === 'canonical') parseCanonicalYamlLine(state, t);
    else if (state.sec === 'public') parsePublicYamlLine(state, t);
  }
  const manifest = { layers: state.layers, canonicalOwners: state.canonicalOwners, publicApi: state.publicApi };
  return { manifest, errors: state.errors };
}

const pkgOf = (p: string): string | null => /^packages\/([^/]+)(?:\/|$)/.exec(p)?.[1] ?? null;

function resolveRelativeTarget(relPath: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const dir = posix.dirname(relPath);
  return norm(posix.normalize(posix.join(dir === '.' ? '' : dir, spec)));
}

function isCrossPackageRelative(relPath: string, spec: string): boolean {
  if (/^\.\.\/\.\.\/packages\//.test(spec)) return true;
  const target = resolveRelativeTarget(relPath, spec);
  if (!target) return false;
  const dstPkg = pkgOf(target);
  return dstPkg !== null && dstPkg !== pkgOf(relPath);
}

function collectFiles(root: string, dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) collectFiles(root, full, out);
    else if ((e.isFile() || e.isSymbolicLink()) && SRC_RE.test(e.name)) out.push(norm(relative(root, full)));
  }
}

function collectExports(realRoot: string, absFile: string, visited: Set<string>): Set<string> {
  const syms = new Set<string>();
  if (visited.has(absFile) || !existsSync(absFile)) return syms;
  visited.add(absFile);
  let text: string;
  try {
    text = stripComments(readFileSync(absFile, 'utf8'));
  } catch {
    return syms;
  }
  for (const m of text.matchAll(EXPORT_SYM_RE)) {
    const s = m[1] ?? m[2];
    if (s) syms.add(s);
  }
  for (const m of text.matchAll(NAMED_EXPORT_RE)) {
    for (const name of parseNamedExports(m[1] ?? '')) syms.add(name);
  }
  for (const m of text.matchAll(STAR_EXPORT_RE)) {
    const spec = m[1];
    if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
    const raw = resolve(dirname(absFile), spec);
    const stem = raw.replace(SRC_RE, '');
    const candidates = [raw, ...RESOLVE_EXTS.flatMap((e) => [`${stem}${e}`, `${stem}/index${e}`])];
    const hit = candidates
      .map((c) => insideRoot(realRoot, c))
      .find((c): c is string => c !== null && statSync(c).isFile());
    if (hit) {
      for (const s of collectExports(realRoot, hit, visited)) syms.add(s);
    }
  }
  return syms;
}

const forbidTokens = (layers: readonly ArchLayerRule[]): string[] | null => {
  const toks = new Set<string>();
  for (const l of layers) {
    for (const pat of l.forbidImports) {
      if (!pat) continue;
      const lit =
        !pat.includes('*') && !pat.includes('?')
          ? pat
          : (/^\*\*\/([^/*?]+)\/\*\*$/.exec(pat)?.[1]?.concat('/') ??
            pat
              .replace(/\/\*\*$/, '')
              .replace(/\*+/g, '**')
              .replace(/\*\*\//g, '*')
              .split(/[*?]+/)
              .reduce((a, b) => (b.length > a.length ? b : a), ''));
      if (lit.length < 2) return null;
      toks.add(lit);
    }
  }
  return [...toks];
};

function mergePorcelainStatusInto(realRoot: string, statusStdout: string, out: Set<string>): void {
  const toks = statusStdout.split('\0');
  const afterSp = (x: string, n: number): string | null => {
    let p = -1;
    for (let k = 0; k < n; k += 1) {
      p = x.indexOf(' ', p + 1);
      if (p < 0) return null;
    }
    return x.slice(p + 1);
  };
  for (let i = 0; i < toks.length; i += 1) {
    const r = toks[i];
    if (!r) continue;
    if (r.startsWith('! ')) {
      const p = r.slice(2);
      if (p.split('/').some((seg) => SKIP_DIRS.has(seg))) continue;
      if (p.endsWith('/')) {
        const dir = join(realRoot, p.slice(0, -1));
        try {
          if (lstatSync(dir).isDirectory()) {
            const ign: string[] = [];
            collectFiles(realRoot, dir, ign);
            for (const f of ign) out.add(f);
          }
        } catch {
          // ignore
        }
      } else if (SRC_RE.test(p)) {
        out.add(p);
      }
    } else {
      let p: string | null = null;
      if (r.startsWith('? ')) p = r.slice(2);
      else if (r.startsWith('1 ')) p = afterSp(r, 8);
      else if (r.startsWith('2 ')) {
        i += 1;
        p = afterSp(r, 9);
      } else if (r.startsWith('u ')) p = afterSp(r, 10);
      if (p) out.add(p);
    }
  }
}

const buildGrepPatterns = (forbidPats: readonly string[] | null, ownerSyms: readonly string[]): string[] => {
  const extraRel = forbidPats && forbidPats.length > 0 ? ['../', './'] : [];
  return [...(forbidPats ?? ['import', 'require', 'from']), ...extraRel, ...ownerSyms];
};

function gitGrepCandidates(
  realRoot: string,
  forbidPats: readonly string[] | null,
  ownerSyms: readonly string[],
): string[] | null {
  if (!existsSync(join(realRoot, '.git'))) return null;
  const pats = buildGrepPatterns(forbidPats, ownerSyms);
  if (pats.length === 0) return [];
  if (pats.length > 1024) return null;
  const base = [
    '--no-replace-objects',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.excludesFile=/dev/null',
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'core.quotepath=false',
  ];
  const opts = { cwd: realRoot, env: sanitizeChildEnv(), encoding: 'utf8' as const, maxBuffer: 16 * 1024 * 1024 };
  const patArgs = pats.flatMap((p) => ['-e', p]);
  const specs = [
    '--',
    ...RESOLVE_EXTS.map((e) => `:(icase)*${e}`),
    ':(exclude)node_modules',
    ':(exclude)dist',
    ':(exclude)lib',
    ':(exclude)*/node_modules/*',
    ':(exclude)*/dist/*',
    ':(exclude)*/lib/*',
  ];
  const s = spawnSync('git', [...base, '--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching'], opts);
  if (s.error || s.status !== 0) return null;

  const hi = inspectGitHead(realRoot);
  const packDir = hi.ok ? join(hi.commonDir, 'objects', 'pack') : '';
  if (packDir && existsSync(packDir) && readdirSync(packDir).some((f) => f.endsWith('.pack'))) {
    const g = spawnSync('git', [...base, 'grep', '-l', '-z', '-a', '-F', ...patArgs, 'HEAD', ...specs], opts);
    if (!g.error && (g.status === 0 || g.status === 1)) {
      const files = g.stdout ? g.stdout.split('\0').filter(Boolean).map((p) => (p.startsWith('HEAD:') ? p.slice(5) : p)) : [];
      const out = new Set<string>(files);
      mergePorcelainStatusInto(realRoot, s.stdout, out);
      return [...out].sort();
    }
  }
  const res = spawnSync('git', [...base, 'grep', '-l', '-z', '-a', '-F', ...patArgs, ...specs], opts);
  if (res.error || (res.status !== 0 && res.status !== 1)) return null;
  const out = new Set<string>(res.stdout ? res.stdout.split('\0').filter(Boolean) : []);
  mergePorcelainStatusInto(realRoot, s.stdout, out);
  return [...out].sort();
}

function checkZeroConfigFile(realRoot: string, raw: string, severity: 'warn' | 'error', findings: AnalyzerFinding[]): void {
  const real = insideRoot(realRoot, isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw));
  if (!real) return;
  const rel = norm(relative(realRoot, real));
  if (!SRC_RE.test(rel) || TEST_SELF_PATH_RE.test(rel) || rel.split('/').some((seg) => SKIP_DIRS.has(seg))) return;
  let rawText: string;
  try {
    rawText = readFileSync(real, 'utf8');
  } catch {
    return;
  }
  const clean = rawText.includes('//') || rawText.includes('/*') ? stripComments(rawText) : rawText;
  for (const m of clean.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!spec) continue;
    const line = lineOf(clean, m.index ?? 0);
    const msg = TEST_IMPORT_FROM_PROD_RE.test(spec)
      ? `Production file imports test path "${spec}"`
      : isCrossPackageRelative(rel, spec)
        ? `Cross-package relative traversal import "${spec}"`
        : '';
    if (msg) findings.push({ analyzer: 'arch-builtin', severity, path: rel, line, message: msg });
  }
}

function runZeroConfigArchChecks(
  realRoot: string,
  changedPaths: readonly string[] | undefined,
  severity: 'warn' | 'error',
): AnalyzerFinding[] {
  let paths = changedPaths;
  if (!paths?.length) {
    if (severity !== 'error' || existsSync(join(realRoot, '.git'))) return [];
    const scanned: string[] = [];
    collectFiles(realRoot, realRoot, scanned);
    paths = scanned.sort();
  }
  if (paths.length === 0) return [];
  const findings: AnalyzerFinding[] = [];
  for (const raw of paths) checkZeroConfigFile(realRoot, raw, severity, findings);
  findings.push(...findChangedImportCycles(realRoot, paths, severity));
  return findings;
}

/** Zero-config import-cycle check: bounded DFS from each changed production file; each cycle is reported once. */
function findChangedImportCycles(
  realRoot: string,
  changedPaths: readonly string[],
  severity: 'warn' | 'error',
): AnalyzerFinding[] {
  const findings: AnalyzerFinding[] = [];
  const seen = new Set<string>();
  for (const raw of changedPaths) {
    const real = insideRoot(realRoot, isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw));
    if (!real) continue;
    const rel = norm(relative(realRoot, real));
    if (!SRC_RE.test(rel) || TEST_SELF_PATH_RE.test(rel) || rel.split('/').some((seg) => SKIP_DIRS.has(seg))) continue;
    const cycle = findImportCycle(realRoot, rel);
    if (!cycle) continue;
    const key = [...new Set(cycle)].sort().join('\0');
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ analyzer: 'arch-builtin', severity, path: rel, message: `Import cycle: ${cycle.join(' -> ')}` });
  }
  return findings;
}

const hasSkipDir = (rel: string): boolean => rel.split('/').some((seg) => SKIP_DIRS.has(seg));

function addManifestTarget(rawRoot: string, realRoot: string, raw: string, targets: Map<string, string>): void {
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const real = insideRoot(realRoot, abs);
  if (!real) return;
  const realRel = norm(relative(realRoot, real));
  const base = abs.startsWith(realRoot) ? realRoot : rawRoot;
  const cand = isAbsolute(raw) ? norm(relative(base, abs)) : norm(posix.normalize(raw));
  const logicalRel = cand && !cand.startsWith('..') && !isAbsolute(cand) ? cand : realRel;
  if (SRC_RE.test(logicalRel) && !hasSkipDir(logicalRel) && !hasSkipDir(realRel)) {
    targets.set(logicalRel, realRel);
  }
}

function collectManifestTargets(
  rawRoot: string,
  realRoot: string,
  manifest: ArchManifest,
  ownerSyms: readonly string[],
  changedPaths: readonly string[] | undefined,
): Map<string, string> {
  const targets = new Map<string, string>();
  if (!changedPaths?.length) {
    const fast = gitGrepCandidates(realRoot, forbidTokens(manifest.layers), ownerSyms);
    if (fast !== null) {
      for (const rel of fast) addManifestTarget(rawRoot, realRoot, rel, targets);
    } else {
      const o: string[] = [];
      collectFiles(realRoot, realRoot, o);
      for (const rel of o.sort()) addManifestTarget(rawRoot, realRoot, rel, targets);
    }
  } else {
    for (const raw of [...changedPaths, ...Object.keys(manifest.publicApi)]) addManifestTarget(rawRoot, realRoot, raw, targets);
  }
  return targets;
}

function checkManifestImports(
  relPath: string,
  realRel: string,
  clean: string,
  matched: readonly CompiledLayer[],
  add: (path: string, message: string, line?: number) => void,
): void {
  for (const m of clean.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!spec) continue;
    const line = lineOf(clean, m.index ?? 0);
    const resolved = resolveRelativeTarget(relPath, spec);
    const resolvedReal = realRel !== relPath ? resolveRelativeTarget(realRel, spec) : null;
    for (const l of matched) {
      const hit = l.forbids.some(
        (fn) => fn(spec) || (resolved !== null && fn(resolved)) || (resolvedReal !== null && fn(resolvedReal)),
      );
      if (hit) add(relPath, `Layer ${l.name} forbids import "${spec}"`, line);
    }
  }
}

function checkManifestOwners(
  relPath: string,
  realRel: string,
  clean: string,
  ownerMap: ReadonlyMap<string, string>,
  add: (path: string, message: string, line?: number) => void,
): void {
  const checkOwner = (sym: string, line: number): void => {
    const owner = ownerMap.get(sym);
    if (owner && relPath !== owner && realRel !== owner) {
      add(relPath, `Canonical owner violation: ${sym} belongs to ${owner}`, line);
    }
  };
  for (const m of clean.matchAll(DECL_EXPORT_RE)) {
    checkOwner((m[1] ?? m[2])!, lineOf(clean, m.index ?? 0));
  }
  for (const m of clean.matchAll(LOCAL_NAMED_EXPORT_RE)) {
    const line = lineOf(clean, m.index ?? 0);
    for (const sym of parseNamedExports(m[1] ?? '')) checkOwner(sym, line);
  }
}

function checkTargetFileManifest(
  realRoot: string,
  relPath: string,
  realRel: string,
  compiledLayers: readonly CompiledLayer[],
  ownerMap: ReadonlyMap<string, string>,
  ownerRe: RegExp | null,
  add: (path: string, message: string, line?: number) => void,
): void {
  const matched = compiledLayers.filter((l) => l.globs.some((fn) => fn(relPath) || fn(realRel)));
  const checkImp = matched.some((l) => l.forbids.length > 0);
  if (!checkImp && !ownerRe) return;
  let raw: string;
  try {
    raw = readFileSync(join(realRoot, realRel), 'utf8');
  } catch {
    return;
  }
  const wantImp = checkImp && (raw.includes("'") || raw.includes('"') || raw.includes('`'));
  const wantOwn = Boolean(ownerRe?.test(raw));
  if (!wantImp && !wantOwn) return;
  const clean = raw.includes('//') || raw.includes('/*') ? stripComments(raw) : raw;
  if (wantImp) checkManifestImports(relPath, realRel, clean, matched, add);
  if (wantOwn) checkManifestOwners(relPath, realRel, clean, ownerMap, add);
}

export function runArchFitnessCheck(
  repoRoot: string,
  changedPaths?: readonly string[],
  options?: { readonly mode?: 'warn' | 'strict' | 'off' },
): readonly AnalyzerFinding[] {
  const mode = options?.mode ?? 'warn';
  if (mode === 'off') return [];
  const manifestPath = findArchManifestPath(repoRoot);
  const rawRoot = resolve(repoRoot);
  const realRoot = realpathSync(rawRoot);
  if (!manifestPath) {
    return runZeroConfigArchChecks(realRoot, changedPaths, mode === 'strict' ? 'error' : 'warn');
  }
  if (!insideRoot(realRoot, manifestPath)) return [];
  const parsed = parseArchManifestStrict(readFileSync(manifestPath, 'utf8'));
  const manifest = parsed.manifest;
  const manifestRel = norm(relative(realRoot, realpathSync(manifestPath)));
  const compiledLayers: CompiledLayer[] = manifest.layers.map((l) => ({
    name: l.name,
    globs: l.globs.map(compileGlob),
    forbids: l.forbidImports.map(compileForbid),
  }));
  const ownerMap = new Map(Object.entries(manifest.canonicalOwners).map(([sym, owner]) => [sym, norm(owner)]));
  const ownerSyms = [...ownerMap.keys()];
  const ownerRe =
    ownerSyms.length > 0
      ? new RegExp(
          `(?<![A-Za-z0-9_$])(?:${ownerSyms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![A-Za-z0-9_$])`,
        )
      : null;
  const targets = collectManifestTargets(rawRoot, realRoot, manifest, ownerSyms, changedPaths);
  const findings: AnalyzerFinding[] = [];
  const add = (p: string, message: string, line?: number): void => {
    findings.push({ analyzer: 'arch-manifest', severity: 'error', path: p, ...(line !== undefined ? { line } : {}), message });
  };
  for (const err of parsed.errors) add(manifestRel, `Malformed arch manifest: ${err}`);
  for (const [relPath, realRel] of targets) {
    checkTargetFileManifest(realRoot, relPath, realRel, compiledLayers, ownerMap, ownerRe, add);
  }
  for (const [entry, reqs] of Object.entries(manifest.publicApi)) {
    const entryReal = insideRoot(realRoot, isAbsolute(entry) ? resolve(entry) : resolve(realRoot, entry));
    const exported = entryReal ? collectExports(realRoot, entryReal, new Set()) : new Set<string>();
    for (const sym of reqs) {
      if (!exported.has(sym)) add(norm(entry), `Public API regression: missing required export "${sym}"`);
    }
  }
  return findings;
}
