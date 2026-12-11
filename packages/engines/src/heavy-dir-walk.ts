/**
 * Bounded stat walk under HEAVY_IGNORED_DIRS (node_modules, .venv, .cache, ...), Layer 1.
 * `git status` prunes these trees and the top-level directory fingerprint misses in-place overwrites,
 * so reconcile compares a per-entry (dev, ino, size, mode, mtime, ctime, link target) map captured
 * before and after dispatch. Symlinks are not followed. Over budget => `truncated`, and reconcile fails closed.
 *
 * Test seam: the walk reads entries through the `stats` option (`lstat` / `readdir` / `readlink`). It defaults to the
 * real `node:fs`, so production callers are unchanged; tests inject a scripted `lstat` to pin the fingerprint contract
 * without depending on a file system allocator (inode numbers, timestamps).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const DEFAULT_HEAVY_WALK_MAX_ENTRIES = 100_000;
export const DEFAULT_HEAVY_WALK_MAX_MS = 4_000;

export interface HeavyWalkBudget {
  readonly maxEntries: number;
  readonly maxMs: number;
}

export interface HeavyWalkResult {
  readonly entries: ReadonlyMap<string, string>;
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

/** The stat/listing primitives the walk needs; defaults to `node:fs` (the option exists so tests can inject stats). */
export interface HeavyWalkStats {
  readonly lstat: (abs: string) => fs.Stats;
  readonly readdir: (abs: string) => string[];
  readonly readlink: (abs: string) => string;
}

export interface HeavyWalkOptions {
  readonly stats?: HeavyWalkStats;
}

const NODE_FS_STATS: HeavyWalkStats = {
  lstat: (abs) => fs.lstatSync(abs),
  readdir: (abs) => fs.readdirSync(abs),
  readlink: (abs) => fs.readlinkSync(abs),
};

/** Per-entry fingerprint string: `d:` for directories, `f:`/`l:` (+ `>target` for symlinks) otherwise. */
export function fingerprintEntry(st: fs.Stats, linkTarget?: string): string {
  // Directory mtime/ctime only reflect entry churn, which the child-entry set diff already reports.
  if (st.isDirectory()) return `d:${st.dev}:${st.ino}:${st.mode}`;
  const kind = st.isSymbolicLink() ? 'l' : 'f';
  const link = st.isSymbolicLink() ? `>${linkTarget ?? ''}` : '';
  return `${kind}:${st.dev}:${st.ino}:${st.size}:${st.mode}:${st.mtimeMs}:${st.ctimeMs}${link}`;
}

interface WalkState {
  readonly root: string;
  readonly budget: HeavyWalkBudget;
  readonly stats: HeavyWalkStats;
  readonly started: number;
  readonly entries: Map<string, string>;
  truncated: boolean;
}

function fingerprint(ws: WalkState, abs: string, st: fs.Stats): string {
  return fingerprintEntry(st, st.isSymbolicLink() ? ws.stats.readlink(abs) : undefined);
}

function overBudget(ws: WalkState): boolean {
  if (ws.entries.size >= ws.budget.maxEntries) return true;
  return (ws.entries.size & 255) === 0 && performance.now() - ws.started > ws.budget.maxMs;
}

function walkDir(ws: WalkState, rel: string): void {
  const stack = [rel];
  while (stack.length > 0 && !ws.truncated) {
    const dirRel = stack.pop()!;
    let names: string[];
    try {
      names = ws.stats.readdir(path.join(ws.root, dirRel));
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === '.git') continue;
      if (overBudget(ws)) {
        ws.truncated = true;
        return;
      }
      const childRel = `${dirRel}/${name}`;
      const abs = path.join(ws.root, childRel);
      try {
        const st = ws.stats.lstat(abs);
        ws.entries.set(childRel, fingerprint(ws, abs, st));
        if (st.isDirectory()) stack.push(childRel);
      } catch {
        // vanished mid-walk: absence is compared on the other side
      }
    }
  }
}

/** Walk every heavy dir (repo-relative, `.git` excluded); nested heavy dirs are covered once by their outermost ancestor. */
export function walkHeavyDirs(
  repoRoot: string,
  heavyDirs: Iterable<string>,
  budget: HeavyWalkBudget,
  options: HeavyWalkOptions = {},
): HeavyWalkResult {
  const dirs = [...new Set(heavyDirs)].filter((d) => d !== '.git' && !d.split('/').includes('.git')).sort();
  const outer = dirs.filter((d, i) => !dirs.slice(0, i).some((p) => d.startsWith(`${p}/`)));
  const ws: WalkState = {
    root: repoRoot,
    budget,
    stats: options.stats ?? NODE_FS_STATS,
    started: performance.now(),
    entries: new Map(),
    truncated: false,
  };
  for (const d of outer) {
    if (ws.truncated) break;
    try {
      const abs = path.join(repoRoot, d);
      const st = ws.stats.lstat(abs);
      ws.entries.set(d, fingerprint(ws, abs, st));
      if (st.isDirectory()) walkDir(ws, d);
    } catch {
      // absent
    }
  }
  return { entries: ws.entries, truncated: ws.truncated, elapsedMs: performance.now() - ws.started };
}

/** Paths whose fingerprint differs (added, removed or changed), sorted. */
export function diffHeavyWalks(pre: ReadonlyMap<string, string>, post: ReadonlyMap<string, string>): string[] {
  const changed = new Set<string>();
  for (const [k, v] of post) if (pre.get(k) !== v) changed.add(k);
  for (const k of pre.keys()) if (!post.has(k)) changed.add(k);
  return [...changed].sort();
}
