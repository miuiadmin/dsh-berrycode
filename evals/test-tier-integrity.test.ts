/**
 * Wave-105 guard for the test-tier split.
 *
 * Source-only: it reads the helper, the config and the test tree; it never
 * builds, spawns or executes a suite, so it stays well under 1s and belongs to
 * the fast tier itself.
 *
 * The tier invariant is a set equation, not a count:
 *   suite files (everything measured by the full suite) == fast ⊎ heavy
 * and the separately-gated ablation suite is in neither. This makes it
 * impossible for a newly added test file to silently fall out of both tiers,
 * or for a heavy entry to point at a file that no longer exists.
 *
 * Security redline: a security-critical file (packages/*\/tests/** plus the
 * evals/wave10x-* hardening files) may not enter the slow tier behind the
 * guard's back: it needs a one-line `SECURITY-JUSTIFICATION:` comment in the
 * helper directly above its entry. The named invariants below additionally pin
 * representative fast-tier owners so a security regression can never be
 * quietly pushed into heavy wholesale.
 *
 * Wave 107 added the other half of that rule: a `SECURITY-JUSTIFICATION:`
 * comment must still justify a live heavy entry. Moving a justified suite back
 * to fast therefore requires deleting its comment — a dangling justification is
 * a guard failure, not a harmless leftover, because it would let the next
 * reviewer believe a heavy entry still protects the invariant.
 *
 * Wave 111 split the heavy tier into two derived CI shards (`heavy-a`,
 * `heavy-b`). Wave 113's CI run showed its index-parity assignment was 2.1:1
 * unbalanced (the single most expensive file and the two next-costliest all
 * landed in `a`), so the shards are now a STATIC cost-aware (LPT) assignment
 * declared in the helper. The same set equation is asserted one level down —
 * shardA ⊎ shardB == HEAVY_TEST_FILES — plus the balance invariant that parity
 * lacked: the declared shard cost sums must be within 15% of the true lower
 * bound on the critical shard, `max(largest single file, total/2)`. That turns
 * a silent re-shard regression into a red test instead of a slow CI leg.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ABLATION_TEST_DIR,
  HEAVY_SHARD_FILES,
  HEAVY_SHARD_NAMES,
  HEAVY_TEST_ENTRIES,
  HEAVY_TEST_FILES,
  HEAVY_TOTAL_COST_SECONDS,
  REPO_ROOT,
  describeTiers,
  fastExcludes,
  heavyIncludes,
  heavyShard,
  isSecurityCriticalTest,
  listAllTestFiles,
  type HeavyShardName,
} from './helpers/test-tiers.js';

const HELPER_PATH = join(REPO_ROOT, 'evals/helpers/test-tiers.ts');
const CONFIG_PATH = join(REPO_ROOT, 'vitest.config.ts');
const PACKAGE_JSON_PATH = join(REPO_ROOT, 'package.json');
const SECURITY_MARKER = 'SECURITY-JUSTIFICATION:';
const SANE_TEST_PATH = /^(?:packages\/[^/]+\/tests\/|evals\/).+\.test\.ts$/;

/**
 * Declared measured cost per heavy file. `costSeconds` in the helper is the
 * single source of truth; this map only exists so the shard arithmetic below
 * reads like the balance statement it checks.
 */
const COST_SECONDS = new Map(HEAVY_TEST_ENTRIES.map((entry) => [entry.file, entry.costSeconds]));

/** Tolerance between the declared critical shard and the true lower bound. */
const BALANCE_TOLERANCE = 0.15;

/** Round to the 0.1s precision the costs are declared at. */
function round1(seconds: number): number {
  return Math.round(seconds * 10) / 10;
}

function sumCostSeconds(files: readonly string[]): number {
  return round1(files.reduce((sum, file) => sum + (COST_SECONDS.get(file) ?? Number.NaN), 0));
}

/**
 * Recompute LPT (longest-processing-time-first) from the declared cost order:
 * most expensive first, each file to the currently lighter shard, ties to `a`.
 * Compared against the static `HEAVY_SHARD_FILES` table so the hardcoded split
 * stays a faithful, reproducible record of the algorithm rather than a tuned
 * list that happens to balance today.
 */
function lptAssignment(): Record<'a' | 'b', string[]> {
  const shards: Record<'a' | 'b', string[]> = { a: [], b: [] };
  let costA = 0;
  let costB = 0;
  for (const entry of HEAVY_TEST_ENTRIES) {
    if (costA <= costB) {
      shards.a.push(entry.file);
      costA += entry.costSeconds;
    } else {
      shards.b.push(entry.file);
      costB += entry.costSeconds;
    }
  }
  return shards;
}

/** One `'path', // ~Xs` line inside `HEAVY_SHARD_FILES`. */
const SHARD_ENTRY_LINE = /^\s*'([^']+\.test\.ts)',\s*\/\/ ~([0-9]+(?:\.[0-9]+)?)s$/;

/**
 * Representative fast-tier owners for the security invariants that must never
 * be relegated to the slow tier. Each path is asserted to exist and to be in
 * fast; the invariant names mirror the Wave-104 redline list.
 */
const FAST_SECURITY_OWNERS = [
  ['R1 credentials', 'packages/engines/tests/selftest.test.ts'],
  ['R1/R2 control-plane tampering', 'packages/engines/tests/selftest.test.ts'],
  ['R2 escape / symlink / nested submodule', 'packages/engines/tests/selftest.test.ts'],
  ['R4 hardlink / locked test', 'packages/engines/tests/selftest.test.ts'],
  ['firewall fencing', 'packages/core/tests/firewall.test.ts'],
  ['firewall post-exec fencing', 'packages/dsh-host/tests/firewall-post-exec.test.ts'],
  ['lease ownership', 'evals/wave102-trust-p2.test.ts'],
  ['sentinel integrity', 'packages/engines/tests/selftest.test.ts'],
  ['prompt fencing', 'evals/wave101-prompt-fence.test.ts'],
] as const;

function helperSourceLines(): string[] {
  return readFileSync(HELPER_PATH, 'utf8').split(/\r?\n/);
}

/** Locate the one-line justification comment directly above a heavy entry. */
function justificationFor(file: string, lines: readonly string[]): string | undefined {
  const index = lines.findIndex((line) => line.includes(`'${file}'`));
  if (index < 0) return undefined;
  const sameLine = lines[index]!.split('//').slice(1).join('//').trim();
  if (sameLine.includes(SECURITY_MARKER)) return sameLine;
  const previous = (lines[index - 1] ?? '').trim();
  if (!previous.startsWith('//') || !previous.includes(SECURITY_MARKER)) return undefined;
  const base = file.slice(file.lastIndexOf('/') + 1);
  return previous.includes(base) ? previous : undefined;
}

describe('test tier integrity (fast ⊎ heavy == full suite)', () => {
  const inventory = describeTiers();
  const heavySet = new Set(HEAVY_TEST_FILES);
  const allOnDisk = listAllTestFiles();

  it('HEAVY_TEST_FILES is a well-formed, duplicate-free list of real test files', () => {
    expect(new Set(HEAVY_TEST_FILES).size, 'HEAVY_TEST_FILES contains a duplicate path').toBe(
      HEAVY_TEST_FILES.length,
    );
    // Explicit non-empty floor: with an empty heavy list every membership loop
    // below (existence, security justification, owner retention) becomes
    // vacuous while fast trivially equals the full suite. That would let a
    // wholesale deletion of the heavy tier pass this guard, so fail loudly.
    expect(
      HEAVY_TEST_FILES.length,
      'HEAVY_TEST_FILES must not be empty: an empty heavy tier makes the partition and security redline vacuous',
    ).toBeGreaterThan(0);
    const malformed = HEAVY_TEST_FILES.filter((file) => !SANE_TEST_PATH.test(file));
    expect(malformed, 'heavy entry is not a repo-relative test file').toEqual([]);
  });

  it('(a) every heavy path exists on disk', () => {
    const missing = HEAVY_TEST_FILES.filter((file) => !existsSync(join(REPO_ROOT, file)));
    expect(missing, 'HEAVY_TEST_FILES points at files that no longer exist').toEqual([]);
    for (const file of HEAVY_TEST_FILES) expect(allOnDisk).toContain(file);
  });

  it('(b) fast ∪ heavy covers every suite file exactly once', () => {
    const combined = [...inventory.fast, ...inventory.heavy].sort();
    expect(combined, 'fast/heavy union diverges from the full suite').toEqual([...inventory.all]);
    expect(new Set(combined).size, 'a suite file appears in more than one tier').toBe(
      inventory.all.length,
    );
    // The fast set is derived as the complement, but pin both helper surfaces
    // so a future refactor cannot make the config and the inventory disagree.
    expect(inventory.heavy).toEqual(heavyIncludes());
    expect(describeTiers().fast.length + heavyIncludes().length).toBe(inventory.all.length);
  });

  it('(c) heavy and fast are disjoint', () => {
    expect(inventory.fast.filter((file) => heavySet.has(file))).toEqual([]);
    expect(fastExcludes()).toEqual(heavyIncludes());
  });

  it('the ablation suite is outside both tiers and still gated by its own flag', () => {
    const ablationFiles = allOnDisk.filter((file) => file.startsWith(`${ABLATION_TEST_DIR}/`));
    expect(ablationFiles.length, 'ablation suite disappeared from disk').toBeGreaterThan(0);
    for (const file of ablationFiles) {
      expect(heavySet.has(file), 'ablation file must not be in the heavy tier').toBe(false);
      expect(inventory.all, 'ablation file must not be in the tiered full suite').not.toContain(file);
      expect(inventory.fast).not.toContain(file);
    }
    // Strongest form of the partition: every test file on disk is in exactly
    // one of fast / heavy / ablation.
    const partition = [...inventory.fast, ...inventory.heavy, ...ablationFiles].sort();
    expect(partition, 'an on-disk test file is in none of fast/heavy/ablation').toEqual(
      [...allOnDisk].sort(),
    );
    expect(new Set(partition).size, 'an on-disk test file is in more than one tier').toBe(
      allOnDisk.length,
    );
    const config = readFileSync(CONFIG_PATH, 'utf8');
    expect(config).toContain('BERRY_TEST_TIER');
    expect(config).toContain('BERRY_INCLUDE_ABLATION');
  });

  it('(d) no security-critical suite is slow-tiered without a one-line justification', () => {
    const lines = helperSourceLines();
    const securityHeavy = HEAVY_TEST_FILES.filter(isSecurityCriticalTest);
    const unjustified = securityHeavy.filter((file) => justificationFor(file, lines) === undefined);
    expect(
      unjustified,
      `security-critical heavy entries need a "${SECURITY_MARKER}" comment directly above them`,
    ).toEqual([]);

    // The inverse: no dangling justification. Every `// SECURITY-JUSTIFICATION:`
    // line must still sit directly above a security-critical heavy entry, so a
    // suite moved back to fast cannot leave its old justification behind.
    const markerLines = lines.filter((line) => /^\s*\/\/.*SECURITY-JUSTIFICATION:/.test(line));
    expect(
      markerLines.length,
      `a "${SECURITY_MARKER}" comment no longer justifies a heavy entry (delete it when moving to fast)`,
    ).toBe(securityHeavy.filter((file) => justificationFor(file, lines) !== undefined).length);

    // Every security-critical file on disk is either fast or explicitly justified.
    const justified = new Set(securityHeavy);
    const securityFiles = allOnDisk.filter(isSecurityCriticalTest);
    expect(securityFiles.length).toBeGreaterThan(0);
    const uncovered = securityFiles.filter(
      (file) => !inventory.fast.includes(file) && !justified.has(file),
    );
    expect(uncovered, 'security-critical file fell outside both fast and justified heavy').toEqual(
      [],
    );
  });

  it('fast tier retains a named owner for every non-negotiable security invariant', () => {
    // Explicit non-empty floor: an empty owner list would make the loop below
    // assert nothing while the suite still reports green.
    expect(
      FAST_SECURITY_OWNERS.length,
      'FAST_SECURITY_OWNERS must not be empty: the named security-owner pin would be vacuous',
    ).toBeGreaterThan(0);
    for (const [invariant, file] of FAST_SECURITY_OWNERS) {
      expect(existsSync(join(REPO_ROOT, file)), `${invariant}: missing ${file}`).toBe(true);
      expect(heavySet.has(file), `${invariant}: ${file} was relegated to the heavy tier`).toBe(false);
      expect(inventory.fast, `${invariant}: ${file} is not in the fast tier`).toContain(file);
    }
  });
});

/**
 * Wave 111 split the heavy tier into TWO parallel CI jobs (`BERRY_TEST_TIER=heavy-a`
 * and `heavy-b`, 2 forks each). That is only zero-coverage-change if the shards
 * are a true partition of `HEAVY_TEST_FILES`, so the set equation above is
 * restated one level down:
 *   shardA ⊎ shardB == HEAVY_TEST_FILES   and   shardA ∩ shardB == ∅
 *
 * Wave 113 CI evidence: index parity produced a 2.1:1 split (heavy-a 3m10s vs
 * heavy-b 1m31s) because the measured cost order is heavy-tailed — parity put
 * the 100k demo (the single most expensive file) and the next two costliest in
 * one shard, while the other shard's worst file was far cheaper. The scheme is
 * therefore now a static LPT assignment, and balance is no longer a proxy
 * ("the two most expensive files are in different shards") but a measured-cost
 * assertion:
 *
 *   total   = Σ declared cost over HEAVY_TEST_FILES
 *   bound   = max(largest single file, total / 2)     <- TRUE lower bound
 *   critical= max(Σ cost(shardA), Σ cost(shardB))
 *   require critical <= bound * (1 + 15%)
 *
 * The `max(...)` matters: one indivisible file above half the total makes a
 * 50/50 split arithmetically impossible, so comparing against total/2 alone
 * would demand the impossible on exactly the CI shape that motivated the split.
 * Both shard sums must also add back up to the declared total, so a shard that
 * loses or invents a file cannot pass by making its own denominator smaller.
 */
describe('heavy tier shards (heavy-a ⊎ heavy-b == HEAVY_TEST_FILES)', () => {
  const shardA = heavyShard('a');
  const shardB = heavyShard('b');
  const heavySet = new Set(HEAVY_TEST_FILES);
  const allOnDisk = listAllTestFiles();
  const totalSeconds = round1(
    HEAVY_TEST_ENTRIES.reduce((sum, entry) => sum + entry.costSeconds, 0),
  );
  const shardSecondsA = sumCostSeconds(shardA);
  const shardSecondsB = sumCostSeconds(shardB);
  const criticalSeconds = Math.max(shardSecondsA, shardSecondsB);
  const lighterSeconds = Math.min(shardSecondsA, shardSecondsB);
  const largestFileSeconds = Math.max(...HEAVY_TEST_ENTRIES.map((entry) => entry.costSeconds));
  const lowerBoundSeconds = Math.max(largestFileSeconds, totalSeconds / 2);

  it('declares exactly the two shard names a and b', () => {
    expect([...HEAVY_SHARD_NAMES]).toEqual(['a', 'b']);
    expect(new Set(HEAVY_SHARD_NAMES).size, 'duplicate heavy shard name').toBe(
      HEAVY_SHARD_NAMES.length,
    );
    // The accessor must be a pure projection of the static table, so a caller
    // can never observe a different split than the one guarded here.
    for (const name of HEAVY_SHARD_NAMES) {
      expect(heavyShard(name), `heavyShard('${name}') diverges from the static table`).toEqual(
        HEAVY_SHARD_FILES[name],
      );
    }
  });

  it('shard a ∪ shard b equals HEAVY_TEST_FILES, with no unknown entry', () => {
    const union = [...shardA, ...shardB];
    // Same multiset as the heavy tier: a heavy file cannot be lost, and a shard
    // cannot invent a file that is not in the heavy list (the `heavy` tier is
    // the sole source of shard membership).
    expect([...union].sort(), 'the two shards do not add up to the heavy tier').toEqual(
      [...HEAVY_TEST_FILES].sort(),
    );
    expect(union.length, 'a heavy entry appears in both shards').toBe(HEAVY_TEST_FILES.length);
    const unknown = union.filter((file) => !heavySet.has(file));
    expect(unknown, 'a shard contains a file outside HEAVY_TEST_FILES').toEqual([]);
  });

  it('the shards are disjoint', () => {
    const overlap = shardA.filter((file) => shardB.includes(file));
    expect(overlap, 'a heavy file is claimed by both shards').toEqual([]);
    expect(new Set([...shardA, ...shardB]).size, 'duplicate entry within a shard').toBe(
      HEAVY_TEST_FILES.length,
    );
  });

  it('every shard entry is a real test file on disk', () => {
    const missing = [...shardA, ...shardB].filter((file) => !existsSync(join(REPO_ROOT, file)));
    expect(missing, 'a shard points at a test file that does not exist').toEqual([]);
    const notOnDisk = [...shardA, ...shardB].filter((file) => !allOnDisk.includes(file));
    expect(notOnDisk, 'a shard entry is not part of the include globs').toEqual([]);
  });

  it('both shards are non-empty and carry a substantial share (explicit floor)', () => {
    // An empty or token shard would make the CI pair look balanced while one
    // job does all the work, and would make the disjointness proof vacuous.
    const MIN_SHARD_FILES = 4;
    const MIN_SHARD_SHARE = 0.4;
    expect(
      shardA.length,
      'shard a must carry a real share of the heavy tier, not a token file',
    ).toBeGreaterThanOrEqual(MIN_SHARD_FILES);
    expect(
      shardB.length,
      'shard b must carry a real share of the heavy tier, not a token file',
    ).toBeGreaterThanOrEqual(MIN_SHARD_FILES);
    expect(shardA.length / HEAVY_TEST_FILES.length, 'shard a is a token slice').toBeGreaterThanOrEqual(
      MIN_SHARD_SHARE,
    );
    expect(shardB.length / HEAVY_TEST_FILES.length, 'shard b is a token slice').toBeGreaterThanOrEqual(
      MIN_SHARD_SHARE,
    );
    expect(shardA.length + shardB.length).toBe(HEAVY_TEST_FILES.length);
  });

  it('declares a positive measured cost for every heavy file, ordered most to least expensive', () => {
    // Explicit non-empty floor: without costs the balance assertions below
    // reduce to NaN comparisons that never fail.
    expect(HEAVY_TEST_ENTRIES.length, 'HEAVY_TEST_ENTRIES must not be empty').toBeGreaterThan(0);
    const files = HEAVY_TEST_ENTRIES.map((entry) => entry.file);
    expect(new Set(files).size, 'HEAVY_TEST_ENTRIES contains a duplicate path').toBe(files.length);
    // `HEAVY_TEST_FILES` is derived from the cost table; this pins that the two
    // public surfaces cannot drift apart.
    expect(files, 'HEAVY_TEST_ENTRIES and HEAVY_TEST_FILES disagree').toEqual([...HEAVY_TEST_FILES]);
    const malformed = HEAVY_TEST_ENTRIES.filter(
      (entry) => !Number.isFinite(entry.costSeconds) || entry.costSeconds <= 0,
    );
    expect(malformed.map((entry) => entry.file), 'cost must be a positive number of seconds').toEqual(
      [],
    );
    for (let index = 1; index < HEAVY_TEST_ENTRIES.length; index += 1) {
      const previous = HEAVY_TEST_ENTRIES[index - 1]!.costSeconds;
      const current = HEAVY_TEST_ENTRIES[index]!.costSeconds;
      expect(
        previous,
        `HEAVY_TEST_ENTRIES is not ordered by descending cost at ${HEAVY_TEST_ENTRIES[index]!.file}`,
      ).toBeGreaterThanOrEqual(current);
    }
  });

  it('the declared costs and the two shard sums add up to HEAVY_TOTAL_COST_SECONDS', () => {
    expect(totalSeconds, 'declared per-file costs do not add up to HEAVY_TOTAL_COST_SECONDS').toBe(
      HEAVY_TOTAL_COST_SECONDS,
    );
    expect(
      round1(shardSecondsA + shardSecondsB),
      'the two shard sums do not add up to the declared heavy total',
    ).toBe(HEAVY_TOTAL_COST_SECONDS);
  });

  it('the static assignment is exactly the LPT result of the declared cost order', () => {
    const lpt = lptAssignment();
    expect([...shardA].sort(), 'shard a is not the LPT assignment of the declared costs').toEqual(
      [...lpt.a].sort(),
    );
    expect([...shardB].sort(), 'shard b is not the LPT assignment of the declared costs').toEqual(
      [...lpt.b].sort(),
    );
  });

  it('the critical shard is within the stated tolerance of the true lower bound', () => {
    // A shard that loses a file makes its own sum smaller and could fake
    // balance; the total assertion above already forbids that, and this check
    // states the bound explicitly so the failure message carries the numbers.
    const tolerance = BALANCE_TOLERANCE;
    expect(
      criticalSeconds,
      `critical shard ${criticalSeconds}s exceeds the true lower bound ${lowerBoundSeconds}s ` +
        `(largest file ${largestFileSeconds}s, total ${totalSeconds}s, bound = max(largest, total/2)) ` +
        `by more than ${tolerance * 100}%`,
    ).toBeLessThanOrEqual(round1(lowerBoundSeconds * (1 + tolerance)));

    // Balanced sums stated the way the split is normally discussed. When one
    // file exceeds half the total the best achievable ratio is bound/(total-bound),
    // so the comparison is against that feasible optimum with the same tolerance
    // (and, when the distribution does allow a true 15% split, against 15%).
    const bestFeasibleRatio = lowerBoundSeconds / (totalSeconds - lowerBoundSeconds);
    expect(
      criticalSeconds / lighterSeconds,
      `shard sums ${shardSecondsA}s vs ${shardSecondsB}s are more than ` +
        `${tolerance * 100}% apart beyond what the cost distribution allows ` +
        `(feasible optimum ratio ${bestFeasibleRatio.toFixed(4)})`,
    ).toBeLessThanOrEqual(bestFeasibleRatio * (1 + tolerance) + 1e-9);
    if (totalSeconds / 2 >= largestFileSeconds) {
      expect(
        criticalSeconds / lighterSeconds,
        `shard sums ${shardSecondsA}s vs ${shardSecondsB}s are more than ${tolerance * 100}% apart`,
      ).toBeLessThanOrEqual(1 + tolerance);
    }
  });

  it('the per-entry cost comments match the declared costs', () => {
    const commented = new Map<string, number>();
    for (const line of helperSourceLines()) {
      const match = line.match(SHARD_ENTRY_LINE);
      if (!match) continue;
      const [, file, cost] = match;
      expect(commented.has(file!), `duplicate shard cost comment for ${file}`).toBe(false);
      commented.set(file!, Number(cost));
    }
    expect(commented.size, 'no `// ~Ns` shard cost comments found').toBeGreaterThan(0);
    const mismatched = HEAVY_TEST_FILES.filter(
      (file) => commented.get(file) !== COST_SECONDS.get(file),
    );
    expect(
      mismatched,
      'a shard `// ~Ns` comment disagrees with HEAVY_TEST_ENTRIES.costSeconds',
    ).toEqual([]);
  });

  it('rejects an unknown shard name instead of silently running nothing', () => {
    expect(() => heavyShard('c' as HeavyShardName)).toThrow(/unknown heavy shard/);
    expect(() => heavyShard('' as HeavyShardName)).toThrow(/unknown heavy shard/);
    // Case-sensitive: the config lowercases BERRY_TEST_TIER before matching.
    expect(() => heavyShard('A' as HeavyShardName)).toThrow(/unknown heavy shard/);
  });

  it('wires both shard tiers into vitest.config.ts and the package scripts', () => {
    const config = readFileSync(CONFIG_PATH, 'utf8');
    expect(config).toContain('heavyShard(');
    for (const name of HEAVY_SHARD_NAMES) {
      expect(config, `vitest.config.ts does not accept BERRY_TEST_TIER=heavy-${name}`).toContain(
        `'heavy-${name}'`,
      );
    }
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    for (const name of HEAVY_SHARD_NAMES) {
      const script = pkg.scripts?.[`test:heavy-${name}`];
      expect(script, `package.json is missing the test:heavy-${name} alias`).toBeDefined();
      expect(script, `test:heavy-${name} does not select its shard tier`).toContain(
        `BERRY_TEST_TIER=heavy-${name}`,
      );
    }
    // `test:heavy` stays the full heavy tier so existing callers keep working.
    expect(pkg.scripts?.['test:heavy'], 'test:heavy must remain the full heavy tier').toContain(
      'BERRY_TEST_TIER=heavy ',
    );
  });
});
