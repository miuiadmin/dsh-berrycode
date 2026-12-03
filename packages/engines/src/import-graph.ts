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

function consumeQuotedLit(src: string, start: number, keep: boolean): { readonly text: string; readonly next: number } {
  const q = src[start]!;
  let out = q;
  let i = start + 1;
  while (i < src.length) {
    const c = src[i]!;
    i += 1;
    if (c === '\\' && i < src.length) {
      const nx = src[i]!;
      out += keep ? c + nx : nx === '\n' ? ' \n' : '  ';
      i += 1;
    } else if (c === q || c === '\n') {
      out += c;
      break;
    } else {
      out += keep ? c : ' ';
    }
  }
  return { text: out, next: i };
}

interface TplFrame {
  depth: number;
  readonly keep: boolean;
}

function consumeTplChunk(
  src: string,
  i: number,
  stack: TplFrame[],
): { readonly text: string; readonly next: number; readonly inTpl: boolean } {
  const ch = src[i]!;
  const nx = src[i + 1];
  const keep = stack[stack.length - 1]!.keep;
  if (ch === '\\' && nx !== undefined) {
    return { text: keep ? ch + nx : nx === '\n' ? ' \n' : '  ', next: i + 2, inTpl: true };
  }
  if (ch === '`') {
    stack.pop();
    return { text: ch, next: i + 1, inTpl: false };
  }
  if (ch === '$' && nx === '{') return { text: '${', next: i + 2, inTpl: false };
  return { text: keep || ch === '\n' ? ch : ' ', next: i + 1, inTpl: true };
}

/** Blank comments and non-import string/template literals while preserving newlines and module specifiers. */
export function stripCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  let inTpl = false;
  const stack: TplFrame[] = [];
  while (i < src.length) {
    const ch = src[i]!;
    const nx = src[i + 1];
    if (inTpl) {
      const step = consumeTplChunk(src, i, stack);
      out += step.text;
      i = step.next;
      inTpl = step.inTpl;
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
      const str = consumeQuotedLit(src, i, IMPORT_SPEC_PREFIX_RE.test(out));
      out += str.text;
      i = str.next;
    } else if (ch === '`') {
      stack.push({ depth: 0, keep: IMPORT_SPEC_PREFIX_RE.test(out) });
      out += ch;
      i += 1;
      inTpl = true;
    } else if (stack.length > 0 && ch === '{') {
      stack[stack.length - 1]!.depth += 1;
      out += ch;
      i += 1;
    } else if (stack.length > 0 && ch === '}') {
      const top = stack[stack.length - 1]!;
      out += ch;
      i += 1;
      if (top.depth === 0) inTpl = true;
      else top.depth -= 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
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
