/**
 * R20: deterministic unit coverage for `heavy-dir-walk.ts` (Layer 1 bounded stat walk under HEAVY_IGNORED_DIRS).
 *
 * Three signals are pinned here and nowhere else:
 *   - `fingerprint`: the exact per-entry string (dev, ino, size, mode, mtime, ctime, link target; directories carry a
 *     coarser `d:` shape because child-entry churn is already reported by the entry-set diff);
 *   - `overBudget`: the entry ceiling is exact (a walk may hold exactly `maxEntries` and no more; nothing is recorded
 *     once the budget is exhausted) and the time ceiling is sampled on the 256-entry grid instead of per entry;
 *   - `truncated`: an over-budget walk stops, says so, and the caller contract (`git-workspace.ts:490` capture ->
 *     `#checkHeavyWalk` reconcile) is fail-closed: a truncated walk refuses with `H1_HEAVY_WALK_BUDGET`, never "no
 *     changes".
 *
 * No case depends on network, real file sizes or upstream tool versions:
 *   - fingerprint cases read their expected stat values back from the very file they walked (exact on any fs);
 *   - budget cases walk one fixed tiny fixture with a scripted clock and assert on the SORTED kept set, so neither the
 *     wall clock nor a file system's `readdir` order can move them;
 *   - the caller contract case drives the real `GitWorkspaceEngine` in a temp git repo.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance as nodePerformance } from 'node:perf_hooks';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { GitWorkspaceEngine } from '../src/git-workspace.js';
import {
  DEFAULT_HEAVY_WALK_MAX_ENTRIES,
  DEFAULT_HEAVY_WALK_MAX_MS,
  diffHeavyWalks,
  walkHeavyDirs,
  type HeavyWalkBudget,
  type HeavyWalkResult,
} from '../src/heavy-dir-walk.js';

// ---------------------------------------------------------------------------------------------------------------------
// Temp dirs (real fs): fingerprint / symlink / walk-shape / caller cases
// ---------------------------------------------------------------------------------------------------------------------

const temps: string[] = [];

afterEach(() => {
  restoreClock?.();
  while (temps.length > 0) fs.rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 3 });
});

function makeTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Write `rel` under `root` and return its real lstat. */
function write(root: string, rel: string, body = 'x'): fs.Stats {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  return fs.lstatSync(abs);
}

/** Create a symlink and return its lstat, or undefined where the platform refuses symlinks. */
function symlinkTo(root: string, rel: string, target: string): fs.Stats | undefined {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  try {
    fs.symlinkSync(target, abs);
  } catch {
    return undefined;
  }
  return fs.lstatSync(abs);
}

const statOf = (abs: string): fs.Stats => fs.lstatSync(abs);

/** The fingerprints of every entry reachable under `heavy/` only. */
const fingerprintsOf = (root: string): ReadonlyMap<string, string> =>
  walkHeavyDirs(root, ['heavy'], { maxEntries: 5_000, maxMs: 60_000 }).entries;

/** The exact fingerprint string the module contract prescribes for a stat. */
const fileFp = (st: fs.Stats): string => `f:${st.dev}:${st.ino}:${st.size}:${st.mode}:${st.mtimeMs}:${st.ctimeMs}`;
const linkFp = (st: fs.Stats, target: string): string =>
  `l:${st.dev}:${st.ino}:${st.size}:${st.mode}:${st.mtimeMs}:${st.ctimeMs}>${target}`;
const dirFp = (st: fs.Stats): string => `d:${st.dev}:${st.ino}:${st.mode}`;

const UNLIMITED: HeavyWalkBudget = { maxEntries: DEFAULT_HEAVY_WALK_MAX_ENTRIES, maxMs: DEFAULT_HEAVY_WALK_MAX_MS };

// ---------------------------------------------------------------------------------------------------------------------
// Budget fixture: one fixed tiny tree, walked under the production budget with a stubbed clock
// ---------------------------------------------------------------------------------------------------------------------

/** Walked shape: `heavy` + `heavy/a/`..`heavy/e/` + 3 files each = 21 entries. */
const BUDGET_FILES_PER_DIR = 3;
const BUDGET_DIRS = ['a', 'b', 'c', 'd', 'e'] as const;
const BUDGET_TOTAL_ENTRIES = 1 + BUDGET_DIRS.length * (1 + BUDGET_FILES_PER_DIR);

/**
 * Create the budget fixture once and record the walk's own visit order (it is never mutated afterwards). Assertions use
 * this order only where the walk direction is irrelevant (a full walk is compared as a whole); truncated results are
 * compared after sorting.
 */
function budgetFixture(): { readonly root: string; readonly order: readonly string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r20-budget-'));
  for (const d of BUDGET_DIRS) {
    for (let i = 0; i < BUDGET_FILES_PER_DIR; i += 1) write(root, `heavy/${d}/f${i}.txt`, 'x');
  }
  const shape = walkHeavyDirs(root, ['heavy'], UNLIMITED);
  return { root, order: [...shape.entries.keys()] };
}

/** Created at module evaluation with a raw `fs.mkdtempSync` (outside the per-test purge list); removed in `afterAll`. */
const FIXTURE = budgetFixture();
const ORDER = FIXTURE.order;

afterAll(() => fs.rmSync(FIXTURE.root, { recursive: true, force: true, maxRetries: 3 }));

/**
 * Stub the clock the walk reads (`performance.now()`, resolved against the process-wide `perf_hooks.performance`) with a
 * scripted one that advances by `stepMs` per call. Restored in `afterEach`. (A `vi.spyOn` on `now` is not usable here:
 * vitest replaces it with a stub that answers 0 whenever no mock is installed.)
 */
let restoreClock: (() => void) | undefined;

function scriptClock(stepMs: number): { tick: () => number } {
  const clock = { now: 0 };
  const target = nodePerformance as unknown as { now: () => number };
  const saved = target.now;
  target.now = () => (clock.now += stepMs);
  restoreClock = () => {
    target.now = saved;
    restoreClock = undefined;
  };
  return { tick: () => clock.now };
}

/** Create a fresh tree holding exactly `files` (repo-relative), each with its path as body. */
function makeTree(files: readonly string[]): string {
  const root = makeTemp('berry-r20-tree-');
  for (const rel of files) write(root, rel, rel);
  return root;
}

const walkFixture = (budget: HeavyWalkBudget): HeavyWalkResult => walkHeavyDirs(FIXTURE.root, ['heavy'], budget);

// ---------------------------------------------------------------------------------------------------------------------

describe('R20 heavy-dir-walk: constants', () => {
  it('pins the production budgets the caller relies on (100k entries / 4s)', () => {
    expect(DEFAULT_HEAVY_WALK_MAX_ENTRIES).toBe(100_000);
    expect(DEFAULT_HEAVY_WALK_MAX_MS).toBe(4_000);
  });
});

describe('R20 heavy-dir-walk: fingerprint signal', () => {
  it('file fingerprint is exactly `f:<dev>:<ino>:<size>:<mode>:<mtimeMs>:<ctimeMs>`', () => {
    const root = makeTemp('berry-r20-fp-file-');
    write(root, 'heavy/lib/a.js', 'aaa');
    write(root, 'heavy/b.js', 'bbbbbb');
    const got = fingerprintsOf(root);
    expect(got.get('heavy/lib/a.js')).toBe(fileFp(statOf(path.join(root, 'heavy/lib/a.js'))));
    expect(got.get('heavy/b.js')).toBe(fileFp(statOf(path.join(root, 'heavy/b.js'))));
    expect(got.get('heavy/lib')).toBe(dirFp(statOf(path.join(root, 'heavy/lib'))));
    expect(got.get('heavy')).toBe(dirFp(statOf(path.join(root, 'heavy'))));
    expect([...got.keys()].sort()).toEqual(['heavy', 'heavy/b.js', 'heavy/lib', 'heavy/lib/a.js']);
  });

  it('every fingerprinted field is load-bearing: ino (same bytes), size, mode and mtime each move the fingerprint', () => {
    const root = makeTemp('berry-r20-fp-fields-');
    const abs = (rel: string): string => path.join(root, rel);
    write(root, 'heavy/ino.js', 'same');
    write(root, 'heavy/size.js', 'same');
    write(root, 'heavy/mode.js', 'same');
    write(root, 'heavy/mtime.js', 'same');
    const pre = fingerprintsOf(root);

    // ino only: delete + recreate with identical bytes (same path, same content, new inode).
    const inoBefore = statOf(abs('heavy/ino.js'));
    fs.rmSync(abs('heavy/ino.js'));
    fs.writeFileSync(abs('heavy/ino.js'), 'same');
    const inoAfter = statOf(abs('heavy/ino.js'));
    expect(inoAfter.ino).not.toBe(inoBefore.ino);
    expect(inoAfter.size).toBe(inoBefore.size);

    // size: appears verbatim in the fingerprint.
    fs.writeFileSync(abs('heavy/size.js'), 'same-and-longer');
    const sizeAfter = statOf(abs('heavy/size.js'));
    expect(sizeAfter.size).toBe(15);

    // mode: chmod moves the permission bits.
    fs.chmodSync(abs('heavy/mode.js'), 0o600);
    const modeAfter = statOf(abs('heavy/mode.js'));
    expect(modeAfter.mode & 0o777).toBe(0o600);

    // mtime: move it into the future so no clock granularity can mask the difference.
    const future = Math.ceil(Date.now() / 1000) * 1000 + 3_600_000;
    fs.utimesSync(abs('heavy/mtime.js'), future / 1000, future / 1000);
    const mtimeAfter = statOf(abs('heavy/mtime.js'));
    expect(mtimeAfter.mtimeMs).toBe(future);

    const post = fingerprintsOf(root);
    expect(post.get('heavy/ino.js')).toBe(fileFp(inoAfter));
    expect(post.get('heavy/size.js')).toBe(
      `f:${sizeAfter.dev}:${sizeAfter.ino}:15:${sizeAfter.mode}:${sizeAfter.mtimeMs}:${sizeAfter.ctimeMs}`,
    );
    expect(post.get('heavy/mode.js')).toBe(
      `f:${modeAfter.dev}:${modeAfter.ino}:4:${modeAfter.mode}:${modeAfter.mtimeMs}:${modeAfter.ctimeMs}`,
    );
    expect(post.get('heavy/mtime.js')).toBe(
      `f:${mtimeAfter.dev}:${mtimeAfter.ino}:4:${mtimeAfter.mode}:${future}:${mtimeAfter.ctimeMs}`,
    );
    // Directory shapes did not move; exactly the four files are reported.
    expect(diffHeavyWalks(pre, post)).toEqual(['heavy/ino.js', 'heavy/mode.js', 'heavy/mtime.js', 'heavy/size.js']);
  });

  it('directory fingerprint is exactly `d:<dev>:<ino>:<mode>` — timestamp churn on the directory alone never enters it', () => {
    const root = makeTemp('berry-r20-fp-dir-');
    fs.mkdirSync(path.join(root, 'heavy/lib/nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'heavy/lib/nested/inner.js'), 'x');
    const dirAbs = path.join(root, 'heavy/lib');
    const before = statOf(dirAbs);
    const pre = fingerprintsOf(root);

    const future = Math.ceil(Date.now() / 1000) * 1000 + 7_200_000;
    fs.utimesSync(dirAbs, future / 1000, future / 1000);
    const after = statOf(dirAbs);
    const post = fingerprintsOf(root);

    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
    expect(after.mtimeMs).toBe(future);
    expect(after.mtimeMs).not.toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
    expect(pre.get('heavy/lib')).toBe(dirFp(before));
    expect(post.get('heavy/lib')).toBe(dirFp(after));
    // Directory-only timestamp churn is NOT a change: child-entry churn is reported by the entry-set diff.
    expect(diffHeavyWalks(pre, post)).toEqual([]);
  });

  it('child add/remove under the heavy dir IS a change, reported by relative path', () => {
    const root = makeTemp('berry-r20-fp-churn-');
    write(root, 'heavy/a.js', '1');
    write(root, 'heavy/b.js', '2');
    const pre = fingerprintsOf(root);
    write(root, 'heavy/c.js', '3');
    fs.rmSync(path.join(root, 'heavy/b.js'));
    const post = fingerprintsOf(root);
    expect(diffHeavyWalks(pre, post)).toEqual(['heavy/b.js', 'heavy/c.js']);
  });

  it('symlink fingerprint is exactly `l:<dev>:<ino>:<size>:<mode>:<mtimeMs>:<ctimeMs>><target>` and the link is never followed', () => {
    const outside = makeTemp('berry-r20-fp-outside-');
    write(outside, 'secret.js', 'outside');
    write(outside, 'sibling.js', 'x');
    const root = makeTemp('berry-r20-fp-link-');
    write(root, 'heavy/dir/x.js', 'x');
    const target = path.join(outside, 'secret.js');
    const st = symlinkTo(root, 'heavy/escape', target);
    if (!st) return; // platform without symlink support
    const got = fingerprintsOf(root);
    expect(got.get('heavy/escape')).toBe(linkFp(st, target));
    expect([...got.keys()].sort()).toEqual(['heavy', 'heavy/dir', 'heavy/dir/x.js', 'heavy/escape']);

    // Retargeting the same path changes the fingerprint even though the entry set is identical.
    fs.rmSync(path.join(root, 'heavy/escape'));
    const nextTarget = path.join(outside, 'sibling.js');
    const next = symlinkTo(root, 'heavy/escape', nextTarget);
    if (!next) return;
    const after = fingerprintsOf(root);
    expect(after.get('heavy/escape')).toBe(linkFp(next, nextTarget));
    expect(diffHeavyWalks(got, after)).toEqual(['heavy/escape']);
  });
});

describe('R20 heavy-dir-walk: walk shape', () => {
  it('walks `{dir} ∪ descendants` and drops every `.git` segment', () => {
    const root = makeTemp('berry-r20-shape-');
    write(root, '.git/objects/aa/bb', 'g');
    write(root, 'node_modules/pkg/index.js', 'n');
    write(root, 'third_party/.git/config', 'g');
    write(root, 'outside/x.js', 'o');
    const res = walkHeavyDirs(root, ['node_modules', 'third_party', '.git'], UNLIMITED);
    expect(res.truncated).toBe(false);
    expect([...res.entries.keys()].sort()).toEqual([
      'node_modules',
      'node_modules/pkg',
      'node_modules/pkg/index.js',
      'third_party',
    ]);
    expect(Number.isFinite(res.elapsedMs)).toBe(true);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(res.elapsedMs).toBeLessThanOrEqual(60_000);
  });

  it('nested heavy dirs are covered once by their outermost ancestor: listing the ancestor alone, or both, yields the same map', () => {
    const root = makeTree(['node_modules/pkg/nested/deep.js', 'node_modules/pkg/index.js']);
    const viaAncestor = walkHeavyDirs(root, ['node_modules'], UNLIMITED).entries;
    const viaBoth = walkHeavyDirs(root, ['node_modules', 'node_modules/pkg', 'node_modules/pkg/nested'], UNLIMITED).entries;
    expect([...viaBoth.entries()]).toEqual([...viaAncestor.entries()]);
    // Listing only the descendant starts at the descendant (the ancestor is out of scope and never seeded).
    const viaDescendant = walkHeavyDirs(root, ['node_modules/pkg'], UNLIMITED).entries;
    expect([...viaDescendant.keys()].sort()).toEqual(['node_modules/pkg', 'node_modules/pkg/index.js', 'node_modules/pkg/nested', 'node_modules/pkg/nested/deep.js']);
    expect(viaBoth.has('node_modules')).toBe(true);
  });

  it('a heavy dir nested inside another is not seeded a second time (its entry keeps ONE fingerprint)', () => {
    const root = makeTree(['node_modules/pkg/index.js']);
    scriptClock(0);
    // 3 entries with the ancestor alone: node_modules, node_modules/pkg, node_modules/pkg/index.js.
    const both = walkHeavyDirs(root, ['node_modules/pkg', 'node_modules'], { maxEntries: 100, maxMs: 60_000 });
    expect([...both.entries.keys()].sort()).toEqual(['node_modules', 'node_modules/pkg', 'node_modules/pkg/index.js']);
    // If the nested dir were re-seeded, the same key would be written twice: a 2-entry budget would still walk
    // `index.js` (seed + seed + child) instead of truncating right after the two dirs.
    const tight = walkHeavyDirs(root, ['node_modules/pkg', 'node_modules'], { maxEntries: 2, maxMs: 60_000 });
    expect(tight.truncated).toBe(true);
    expect([...tight.entries.keys()].sort()).toEqual(['node_modules', 'node_modules/pkg']);
  });

  it('is deterministic across repeated walks of an untouched tree (same keys, same fingerprints)', () => {
    const root = makeTemp('berry-r20-stable-');
    for (const rel of ['a/1.js', 'a/b/2.js', 'c/3.md', 'd/e/f/g/4']) write(root, `heavy/${rel}`, rel);
    const first = walkHeavyDirs(root, ['heavy'], UNLIMITED);
    const second = walkHeavyDirs(root, ['heavy'], UNLIMITED);
    expect([...second.entries.entries()]).toEqual([...first.entries.entries()]);
    expect(diffHeavyWalks(first.entries, second.entries)).toEqual([]);
  });
});

describe('R20 heavy-dir-walk: an inner truncation stops the inner walk (nested dirs)', () => {
  it('the budget runs out inside a nested dir: that dir is never left, its remaining entries are not visited', () => {
    // `aaa` is the only listed dir; its walk stacks `aaa/sub` (sorted after `aaa`), so the budget is spent inside `sub`
    // while the outer `aaa` dir is still queued on the same inner stack.
    const root = makeTree(['aaa/x.js', 'aaa/sub/y.js', 'aaa/sub/z.js']);
    scriptClock(0);
    // aaa (1) -> x.js (2) -> sub (3) -> sub/y.js (4) -> sub/z.js refused. Nothing under `aaa/` is left to visit.
    const four = walkHeavyDirs(root, ['aaa'], { maxEntries: 4, maxMs: 60_000 });
    expect(four.truncated).toBe(true);
    expect([...four.entries.keys()].sort()).toEqual(['aaa', 'aaa/sub', 'aaa/sub/y.js', 'aaa/x.js']);

    // With the budget already gone when `sub` is handled, the inner walk must not go on to charge `sub/y.js`.
    const three = walkHeavyDirs(root, ['aaa'], { maxEntries: 3, maxMs: 60_000 });
    expect(three.truncated).toBe(true);
    expect([...three.entries.keys()].sort()).toEqual(['aaa', 'aaa/sub', 'aaa/x.js']);
    expect(three.entries.has('aaa/sub/y.js')).toBe(false);
  });
});

describe('R20 heavy-dir-walk: overBudget + truncated signals', () => {
  it('the budget fixture has the documented walked shape (read the truncation points below against it)', () => {
    expect(ORDER.length).toBe(BUDGET_TOTAL_ENTRIES);
    expect(ORDER[0]).toBe('heavy');
    expect(new Set(ORDER).size).toBe(BUDGET_TOTAL_ENTRIES);
  });

  it('entry ceiling is exact: a walk of exactly `maxEntries` entries is complete, one more entry truncates', () => {
    scriptClock(0);
    const complete = walkFixture({ maxEntries: BUDGET_TOTAL_ENTRIES, maxMs: 60_000 });
    expect(complete.truncated).toBe(false);
    expect([...complete.entries.keys()]).toEqual(ORDER);

    const short = walkFixture({ maxEntries: BUDGET_TOTAL_ENTRIES - 1, maxMs: 60_000 });
    expect(short.truncated).toBe(true);
    expect(short.entries.size).toBe(BUDGET_TOTAL_ENTRIES - 1);
    // Truncation happens BEFORE the over-budget entry is recorded.
    expect(short.entries.has(ORDER[BUDGET_TOTAL_ENTRIES - 1]!)).toBe(false);
    expect([...short.entries.entries()]).toEqual([...complete.entries.entries()].slice(0, BUDGET_TOTAL_ENTRIES - 1));
  });

  it('every child entry obeys the budget exactly (sweep): the walk stops with `maxEntries` children once the ceiling is hit', () => {
    scriptClock(0);
    for (let maxEntries = 1; maxEntries < BUDGET_TOTAL_ENTRIES; maxEntries += 1) {
      const r = walkFixture({ maxEntries, maxMs: 60_000 });
      expect(r.truncated, `maxEntries=${maxEntries}`).toBe(true);
      // The walk's own entries hold exactly `maxEntries`; the heavy dir itself was recorded by the caller before walking.
      expect(r.entries.size, `maxEntries=${maxEntries}`).toBe(maxEntries);
      expect([...r.entries.keys()], `maxEntries=${maxEntries}`).toEqual(ORDER.slice(0, maxEntries));
    }
  });

  it('the heavy dir itself is recorded unconditionally by the caller, before (and even without) the budgeted walk', () => {
    scriptClock(0);
    for (const maxEntries of [0, 1]) {
      const r = walkFixture({ maxEntries, maxMs: 60_000 });
      expect(r.truncated, `maxEntries=${maxEntries}`).toBe(true);
      // Exactly one seeded entry — the top-level dir — and no child.
      expect([...r.entries.keys()], `maxEntries=${maxEntries}`).toEqual(['heavy']);
      expect(r.entries.get('heavy')).toBe(dirFp(statOf(path.join(FIXTURE.root, 'heavy'))));
    }
  });

  it('every truncated budget yields a subset of the complete walk of bounded size (nothing invented, nothing over)', () => {
    const root = makeTree(['aaa/x.js', 'aaa/y.js', 'aaa-x/z.js', 'aaa-x/w.js', 'mmm/q.js']);
    scriptClock(0);
    const dirs = ['aaa', 'aaa-x', 'mmm'];
    const full = walkHeavyDirs(root, dirs, { maxEntries: 100, maxMs: 60_000 }).entries;
    expect(full.size).toBe(8);
    for (let budget = 1; budget < full.size; budget += 1) {
      const r = walkHeavyDirs(root, dirs, { maxEntries: budget, maxMs: 60_000 });
      expect(r.truncated, `budget=${budget}`).toBe(true);
      // The budgeted walk holds at least `budget` entries: at most the three heavy dirs were seeded uncharged.
      expect(r.entries.size, `budget=${budget}`).toBeGreaterThanOrEqual(budget);
      expect(r.entries.size, `budget=${budget}`).toBeLessThanOrEqual(budget + dirs.length);
      for (const [k, v] of r.entries) {
        expect(full.get(k), `budget=${budget}: ${k} is not part of the complete walk`).toBe(v);
      }
    }
  });

  it('a truncated walk keeps an exact prefix of the entry budget (heavy dir + its two children)', () => {
    const root = makeTree(['heavy/x.js', 'heavy/y.js', 'heavy/z.js']);
    scriptClock(0);
    const r = walkHeavyDirs(root, ['heavy'], { maxEntries: 3, maxMs: 60_000 });
    expect(r.truncated).toBe(true);
    expect(r.entries.size).toBe(3);
    expect([...r.entries.keys()].sort()).toEqual(['heavy', 'heavy/x.js', 'heavy/y.js']);
    // The very next child is what the budget refused.
    expect(r.entries.has('heavy/z.js')).toBe(false);
  });

  it('time ceiling is only sampled every 256 entries — a slow walk that never reaches the grid does not truncate', () => {
    // 21 checked entries: with a clock that jumps 10s per sample, every per-entry check would trip a 1ms budget.
    scriptClock(10_000);
    const r = walkFixture({ maxEntries: 5_000, maxMs: 1 });
    expect(r.truncated).toBe(false);
    expect(r.entries.size).toBe(BUDGET_TOTAL_ENTRIES);
  });

  it('a walk that stays under the time budget is complete even though its samples keep growing', () => {
    scriptClock(5);
    const r = walkFixture({ maxEntries: 5_000, maxMs: 1_000_000 });
    expect(r.truncated).toBe(false);
    expect([...r.entries.keys()]).toEqual(ORDER);
  });

  it('the sampled clock is really the one the walk reads (cross-check: the elapsed report follows it)', () => {
    const clock = scriptClock(3);
    const r = walkFixture({ maxEntries: BUDGET_TOTAL_ENTRIES, maxMs: 1_000_000 });
    // No truncation, so exactly one sample was taken (walk start) and the end reading was taken once more.
    expect(r.truncated).toBe(false);
    expect(r.elapsedMs).toBe(3);
    expect(clock.tick()).toBe(6);
  });
});

describe('R20 heavy-dir-walk: caller fail-closed contract (git-workspace capture:490 -> reconcile)', () => {
  const git = (cwd: string, args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };

  function initRepo(): string {
    const dir = makeTemp('berry-r20-ws-');
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.name', 'R20 Test']);
    git(dir, ['config', 'user.email', 'r20@example.com']);
    git(dir, ['config', 'core.filemode', 'false']);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(dir, 'app.ts'), 'export const app = 1;\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'init']);
    write(dir, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    return dir;
  }

  const engineFor = (repoRoot: string, heavyWalkMaxEntries: number): GitWorkspaceEngine =>
    new GitWorkspaceEngine({
      homeDir: repoRoot,
      dshHome: path.join(repoRoot, '.dsh-home'),
      heavyWalkMaxEntries,
      heavyWalkMaxMs: 60_000,
    });

  it('a budget-truncated capture makes reconcile fail closed with H1_HEAVY_WALK_BUDGET instead of answering "no changes"', async () => {
    const repoRoot = initRepo();
    const engine = engineFor(repoRoot, 1);
    const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, []);
    const res = await engine.reconcilePostDispatch({ repoRoot, snapshot, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.controlPlaneTampered).toBe(false);
    expect(res.changedPaths).toEqual([]);
    expect(res.detail).toBe(
      'H1_HEAVY_WALK_BUDGET: heavy ignored-dir stat walk incomplete (fail-closed): exceeded 1-entry / 60000ms budget',
    );
  });

  it('control case: the same capture/reconcile pair under a sufficient budget is quiet', async () => {
    const repoRoot = initRepo();
    const engine = engineFor(repoRoot, 1_000);
    const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, []);
    const res = await engine.reconcilePostDispatch({ repoRoot, snapshot, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok, res.detail ?? '').toBe(true);
  });
});
