/**
 * Bounded relative-import graph for reuse-catalog ordering (Layer 1, zero DSH deps).
 * Only repo-local relative imports are followed (TS/JS `./x`, Python `from .x`, Rust `mod x;`);
 * BFS is undirected (dependencies and dependents both count) and capped by depth and node count.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePosixPath } from '@berrycode/core';
import { realInside, realpathOf } from './git-workspace.js';

export const IMPORT_GRAPH_MAX_DEPTH = 4;
export const IMPORT_GRAPH_MAX_NODES = 128;
const MAX_SOURCE_BYTES = 256 * 1024;

const TS_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])(\.{1,2}\/[^'"`\n]+)\1/g;
const PY_IMPORT_RE = /^\s*from\s+(\.+)([\w.]*)\s+import\b/gm;
const RS_MOD_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/gm;
const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TS_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
export const IMPORT_CYCLE_MAX_DEPTH = 8;
export const IMPORT_CYCLE_MAX_NODES = 200;

function readSource(root: string, rel: string): string | null {
  const abs = realInside(root, path.join(root, rel));
  if (!abs) return null;
  try {
    const st = fs.statSync(abs);
    return st.isFile() && st.size <= MAX_SOURCE_BYTES ? fs.readFileSync(abs, 'utf8') : null;
  } catch {
    return null;
  }
}

function existingRel(root: string, candidates: readonly string[]): string | null {
  for (const c of candidates) {
    const rel = normalizePosixPath(path.posix.normalize(c));
    if (rel.startsWith('../') || rel === '..') continue;
    const abs = realInside(root, path.join(root, rel));
    try {
      if (abs && fs.statSync(abs).isFile()) return rel;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function tsCandidates(base: string): string[] {
  const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  return [
    base,
    ...TS_EXTS.map((e) => `${stem}${e}`),
    ...TS_EXTS.map((e) => `${base}/index${e}`),
  ];
}

function pyCandidates(fromDir: string, dots: string, mod: string): string[] {
  let dir = fromDir;
  for (let i = 1; i < dots.length; i += 1) dir = path.posix.dirname(dir);
  const sub = mod ? mod.split('.').join('/') : '';
  const base = sub ? path.posix.join(dir, sub) : dir;
  return [`${base}.py`, `${base}/__init__.py`];
}

function rsCandidates(fromRel: string, name: string): string[] {
  const dir = path.posix.dirname(fromRel);
  const file = path.posix.basename(fromRel);
  const own = /^(?:mod|lib|main)\.rs$/.test(file) ? dir : path.posix.join(dir, file.replace(/\.rs$/, ''));
  return [path.posix.join(own, `${name}.rs`), path.posix.join(own, name, 'mod.rs')];
}

const IMPORT_SPEC_PREFIX_RE = /(?:(?:^|[^\w$.])(?:from|import)|(?<![.\w$])(?:import|require)\s*\()\s*$/;
const REGEX_KW_RE = /^(?:return|case|throw|in|of|typeof|void|delete|await|yield|new|else|do|default)$/;
const CTRL_KW_RE = /^(?:if|while|for|with)$/;
const REGEX_OP_CHARS = '=([{,:;!?&|^~+-*%}>/';

interface TplFrame {
  depth: number;
  readonly keep: boolean;
}

interface JsLexState {
  i: number;
  inTpl: boolean;
  canRegex: boolean;
  lastWord: string;
  afterDot: boolean;
  readonly tpl: TplFrame[];
  readonly parenCtrl: boolean[];
}

function scanRegexLitEnd(src: string, start: number): number {
  let i = start + 1;
  let inCls = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      if (i + 1 >= src.length || src[i + 1] === '\n' || src[i + 1] === '\r') return -1;
      i += 2;
      continue;
    }
    if (inCls) {
      if (ch === ']') inCls = false;
      i += 1;
    } else if (ch === '[') {
      inCls = true;
      i += 1;
    } else if (ch === '/') {
      i += 1;
      while (i < src.length && /[a-z]/i.test(src[i]!)) i += 1;
      return i;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** Scan `'...'` or `"..."` starting at `start`. Returns `end >= 0` when closed, or `-(end + 1)` when terminated by `\n`/EOF. */
function scanQuotedEnd(src: string, start: number): number {
  const q = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    i += 1;
    if (c === '\\' && i < src.length) i += 1;
    else if (c === q) return i;
    else if (c === '\n') return -(i + 1);
  }
  return -(i + 1);
}

function stepTpl(src: string, st: JsLexState, out: { buf: string } | null): void {
  const top = st.tpl[st.tpl.length - 1]!;
  const ch = src[st.i]!;
  const nx = src[st.i + 1];
  if (ch === '\\' && nx !== undefined) {
    if (out) out.buf += top.keep ? ch + nx : nx === '\n' ? ' \n' : '  ';
    st.i += 2;
  } else if (ch === '`') {
    st.tpl.pop();
    st.inTpl = false;
    st.canRegex = false;
    st.lastWord = '';
    st.afterDot = false;
    if (out) out.buf += '`';
    st.i += 1;
  } else if (ch === '$' && nx === '{') {
    st.inTpl = false;
    st.canRegex = true;
    st.lastWord = '';
    st.afterDot = false;
    if (out) out.buf += '${';
    st.i += 2;
  } else {
    if (out) out.buf += top.keep || ch === '\n' ? ch : ' ';
    st.i += 1;
  }
}

function consumeSlashToken(src: string, st: JsLexState, out: { buf: string } | null): boolean {
  const nx = src[st.i + 1];
  if (nx === '/') {
    const nl = src.indexOf('\n', st.i + 2);
    const end = nl < 0 ? src.length : nl;
    if (out) out.buf += ' '.repeat(end - st.i);
    st.i = end;
    return true;
  }
  if (nx === '*') {
    const close = src.indexOf('*/', st.i + 2);
    const end = close < 0 ? src.length : close + 2;
    if (out) out.buf += src.slice(st.i, end).replace(/[^\n]/g, ' ');
    st.i = end;
    return true;
  }
  if (st.canRegex) {
    const end = scanRegexLitEnd(src, st.i);
    if (end > st.i) {
      if (out) out.buf += `/${' '.repeat(end - st.i - 2)}/`;
      st.i = end;
      st.canRegex = false;
      st.lastWord = '';
      st.afterDot = false;
      return true;
    }
  }
  return false;
}

function consumeQuoteOrTpl(src: string, st: JsLexState, out: { buf: string } | null, checkImport: boolean): boolean {
  const ch = src[st.i]!;
  if (ch === "'" || ch === '"') {
    const keep = checkImport && IMPORT_SPEC_PREFIX_RE.test(out!.buf.slice(-256));
    const rawEnd = scanQuotedEnd(src, st.i);
    const end = rawEnd < 0 ? -rawEnd - 1 : rawEnd;
    if (out) {
      if (keep) out.buf += src.slice(st.i, end);
      else if (rawEnd >= 0) out.buf += `${ch}${' '.repeat(end - st.i - 2)}${ch}`;
      else out.buf += ch + src.slice(st.i + 1, end).replace(/[^\n]/g, ' ');
    }
    st.i = end;
    st.canRegex = false;
    st.lastWord = '';
    st.afterDot = false;
    return true;
  }
  if (ch === '`') {
    const keep = checkImport && IMPORT_SPEC_PREFIX_RE.test(out!.buf.slice(-256));
    st.tpl.push({ depth: 0, keep });
    st.inTpl = true;
    st.canRegex = false;
    st.lastWord = '';
    st.afterDot = false;
    if (out) out.buf += ch;
    st.i += 1;
    return true;
  }
  return false;
}

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
const isWsChar = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

function emitCode(
  out: { buf: string } | null,
  mask: Uint8Array | null,
  src: string,
  from: number,
  to: number,
  markMask = true,
): void {
  if (out) out.buf += src.slice(from, to);
  if (mask && markMask) mask.fill(1, from, to);
}

function stepBraceAtom(src: string, st: JsLexState, out: { buf: string } | null, mask: Uint8Array | null): void {
  const ch = src[st.i]!;
  let mark = true;
  if (ch === '{') {
    if (st.tpl.length > 0) st.tpl[st.tpl.length - 1]!.depth += 1;
    st.canRegex = true;
  } else {
    const top = st.tpl[st.tpl.length - 1];
    if (top && top.depth === 0) {
      st.inTpl = true;
      st.canRegex = false;
      mark = false;
    } else {
      if (top) top.depth -= 1;
      st.canRegex = true;
    }
  }
  emitCode(out, mask, src, st.i, st.i + 1, mark);
  st.lastWord = '';
  st.afterDot = false;
  st.i += 1;
}

function stepPunctAtom(src: string, st: JsLexState, out: { buf: string } | null, mask: Uint8Array | null): void {
  const ch = src[st.i]!;
  const nx = src[st.i + 1];
  if (ch === '{' || ch === '}') {
    stepBraceAtom(src, st, out, mask);
    return;
  }
  if (ch === '(' || ch === ')') {
    st.canRegex = ch === '(' ? (st.parenCtrl.push(CTRL_KW_RE.test(st.lastWord)), true) : (st.parenCtrl.pop() ?? false);
    emitCode(out, mask, src, st.i, st.i + 1);
    st.lastWord = '';
    st.afterDot = false;
    st.i += 1;
    return;
  }
  if ((ch === '+' || ch === '-') && nx === ch) {
    emitCode(out, mask, src, st.i, st.i + 2);
    st.lastWord = '';
    st.afterDot = false;
    st.i += 2;
    return;
  }
  emitCode(out, mask, src, st.i, st.i + 1);
  const jsxClose = ch === '<' && nx === '/' && (src[st.i + 2] === '>' || isIdentStart(src[st.i + 2] ?? ''));
  st.canRegex = ch === '.' ? false : ch === '<' ? !jsxClose : REGEX_OP_CHARS.includes(ch);
  st.lastWord = '';
  st.afterDot = ch === '.';
  st.i += 1;
}

function stepCodeAtom(src: string, st: JsLexState, out: { buf: string } | null, mask: Uint8Array | null): void {
  const ch = src[st.i]!;
  if (isWsChar(ch)) {
    emitCode(out, mask, src, st.i, st.i + 1);
    st.i += 1;
    return;
  }
  if (isIdentStart(ch)) {
    let j = st.i + 1;
    while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j += 1;
    const w = src.slice(st.i, j);
    emitCode(out, mask, src, st.i, j);
    st.canRegex = !st.afterDot && REGEX_KW_RE.test(w);
    st.lastWord = st.afterDot ? '' : w;
    st.afterDot = false;
    st.i = j;
    return;
  }
  if (ch >= '0' && ch <= '9') {
    emitCode(out, mask, src, st.i, st.i + 1);
    st.canRegex = false;
    st.lastWord = '';
    st.afterDot = false;
    st.i += 1;
    return;
  }
  stepPunctAtom(src, st, out, mask);
}

/** Blank comments and non-import string/template/regex literals while preserving newlines and module specifiers. */
export function stripCommentsAndStrings(src: string): string {
  const out = { buf: '' };
  const st: JsLexState = { i: 0, inTpl: false, canRegex: true, lastWord: '', afterDot: false, tpl: [], parenCtrl: [] };
  while (st.i < src.length) {
    if (st.inTpl) stepTpl(src, st, out);
    else if (src[st.i] === '/' && consumeSlashToken(src, st, out)) continue;
    else if (!consumeQuoteOrTpl(src, st, out, true)) stepCodeAtom(src, st, out, null);
  }
  return out.buf;
}

/** Build a 0/1 code mask for JS/TS source (1 = executable/punctuation code, 0 = comments/strings/templates/regexes). */
export function buildCodeMask(src: string): Uint8Array {
  const mask = new Uint8Array(src.length);
  const st: JsLexState = { i: 0, inTpl: false, canRegex: true, lastWord: '', afterDot: false, tpl: [], parenCtrl: [] };
  while (st.i < src.length) {
    if (st.inTpl) stepTpl(src, st, null);
    else if (src[st.i] === '/' && consumeSlashToken(src, st, null)) continue;
    else if (!consumeQuoteOrTpl(src, st, null, false)) stepCodeAtom(src, st, null, mask);
  }
  return mask;
}

/** Index just past the closing quote/backtick of a JS/TS string or template literal at `start`; -1 when unterminated. */
export function skipJsQuoted(src: string, start: number): number {
  const ch = src[start];
  if (ch === '`') {
    const st: JsLexState = { i: start + 1, inTpl: true, canRegex: false, lastWord: '', afterDot: false, tpl: [{ depth: 0, keep: false }], parenCtrl: [] };
    while (st.i < src.length && st.tpl.length > 0) {
      if (st.inTpl) stepTpl(src, st, null);
      else if (src[st.i] === '/' && consumeSlashToken(src, st, null)) continue;
      else if (!consumeQuoteOrTpl(src, st, null, false)) stepCodeAtom(src, st, null, null);
    }
    return st.tpl.length === 0 ? st.i : -1;
  }
  if (ch !== "'" && ch !== '"') return -1;
  const end = scanQuotedEnd(src, start);
  return end < 0 ? -1 : end;
}

/** Repo-relative files directly imported by `rel` (relative imports only, resolved on disk). */
export function resolveRelativeImports(root: string, rel: string): readonly string[] {
  const realRoot = realpathOf(root);
  const src = readSource(realRoot, rel);
  if (!src) return [];
  const dir = path.posix.dirname(rel);
  const out = new Set<string>();
  const add = (cands: readonly string[]): void => {
    const hit = existingRel(realRoot, cands);
    if (hit && hit !== rel) out.add(hit);
  };
  if (TS_FILE_RE.test(rel)) {
    const clean = stripCommentsAndStrings(src);
    for (const m of clean.matchAll(TS_IMPORT_RE)) add(tsCandidates(path.posix.join(dir, m[2]!)));
  } else if (/\.py$/i.test(rel)) {
    for (const m of src.matchAll(PY_IMPORT_RE)) add(pyCandidates(dir, m[1]!, m[2]!));
  } else if (/\.rs$/i.test(rel)) {
    const clean = stripCommentsAndStrings(src);
    for (const m of clean.matchAll(RS_MOD_RE)) add(rsCandidates(rel, m[1]!));
  }
  return [...out];
}

interface ImportAdjacency {
  readonly adj: Map<string, Set<string>>;
  readonly parsed: Set<string>;
}

function linkNodes(g: ImportAdjacency, a: string, b: string): void {
  if (!g.adj.has(a)) g.adj.set(a, new Set());
  if (!g.adj.has(b)) g.adj.set(b, new Set());
  g.adj.get(a)!.add(b);
  g.adj.get(b)!.add(a);
}

function parseNode(root: string, g: ImportAdjacency, n: string): void {
  if (g.parsed.has(n) || g.parsed.size >= IMPORT_GRAPH_MAX_NODES) return;
  g.parsed.add(n);
  for (const dep of resolveRelativeImports(root, n)) linkNodes(g, n, dep);
}

/**
 * Undirected import distance from any target to each candidate (0 = target itself).
 * Targets and candidates are parsed up front (so dependents are found); intermediate files are parsed
 * lazily during BFS. At most `IMPORT_GRAPH_MAX_NODES` files are parsed and `IMPORT_GRAPH_MAX_DEPTH` hops walked.
 * Nodes unreachable within those bounds are absent from the result.
 */
export function computeImportDistances(
  repoRoot: string,
  targets: readonly string[],
  candidates: readonly string[],
): ReadonlyMap<string, number> {
  const root = realpathOf(repoRoot);
  const tset = [...new Set(targets.map((t) => normalizePosixPath(t)))];
  const g: ImportAdjacency = { adj: new Map(), parsed: new Set() };
  for (const n of new Set([...tset, ...candidates])) parseNode(root, g, n);
  const dist = new Map<string, number>();
  let frontier = tset;
  for (const t of tset) dist.set(t, 0);
  for (let d = 1; d <= IMPORT_GRAPH_MAX_DEPTH && frontier.length > 0; d += 1) {
    const next: string[] = [];
    for (const n of frontier) {
      parseNode(root, g, n);
      for (const m of g.adj.get(n) ?? []) {
        if (dist.has(m)) continue;
        dist.set(m, d);
        next.push(m);
      }
    }
    frontier = next;
  }
  return dist;
}

/**
 * Bounded DFS for a relative-import cycle through `start`. Returns the cycle path (start ... start) or null.
 * Walks at most `IMPORT_CYCLE_MAX_DEPTH` hops and parses at most `IMPORT_CYCLE_MAX_NODES` files.
 */
export function findImportCycle(repoRoot: string, start: string): readonly string[] | null {
  const root = realpathOf(repoRoot);
  const origin = normalizePosixPath(start);
  const visited = new Set<string>();
  const stack: string[] = [];
  const dfs = (node: string): readonly string[] | null => {
    if (stack.length >= IMPORT_CYCLE_MAX_DEPTH || visited.size >= IMPORT_CYCLE_MAX_NODES) return null;
    visited.add(node);
    stack.push(node);
    for (const dep of resolveRelativeImports(root, node)) {
      if (dep === origin) return [...stack, origin];
      if (visited.has(dep)) continue;
      const hit = dfs(dep);
      if (hit) return hit;
    }
    stack.pop();
    return null;
  };
  return dfs(origin);
}
