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
 * Wave 111 splits the heavy tier into two derived CI shards (`heavy-a`,
 * `heavy-b`) by index parity over the measured cost order. The same set equation
 * is asserted one level down — shardA ⊎ shardB == HEAVY_TEST_FILES — plus the
 * balance proxy (the two most expensive entries must not share a shard), so the
 * parallel CI pair can never drift into overlapping or truncated coverage.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ABLATION_TEST_DIR,
  HEAVY_SHARD_NAMES,
  HEAVY_TEST_FILES,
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
 * Wave 111: CI runs the heavy tier as TWO parallel jobs (`BERRY_TEST_TIER=heavy-a`
 * and `heavy-b`, 2 forks each) so the heavy-bound critical path drops by roughly
 * half (locally 489s full heavy -> 253s on the slower shard). That is only
 * zero-coverage-change if the shards are a true partition of
 * `HEAVY_TEST_FILES`, so the set equation above is restated one level down:
 *   shardA ⊎ shardB == HEAVY_TEST_FILES   and   shardA ∩ shardB == ∅
 *
 * Chosen balance invariant: index parity over the measured cost order. The list
 * is ordered by descending measured cost, so "entry 0 and entry 1 are in
 * different shards" is the cheap proxy for "the two worst suites never serialise
 * behind each other in one job". Parity (not contiguous halves) is pinned so a
 * future refactor cannot silently concentrate cost in one shard while the
 * partition assertions above still pass.
 */
describe('heavy tier shards (heavy-a ⊎ heavy-b == HEAVY_TEST_FILES)', () => {
  const shardA = heavyShard('a');
  const shardB = heavyShard('b');
  const heavySet = new Set(HEAVY_TEST_FILES);

  it('declares exactly the two shard names a and b', () => {
    expect([...HEAVY_SHARD_NAMES]).toEqual(['a', 'b']);
    expect(new Set(HEAVY_SHARD_NAMES).size, 'duplicate heavy shard name').toBe(
      HEAVY_SHARD_NAMES.length,
    );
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

  it('assigns by index parity, not contiguous halves', () => {
    // Pins the balancing scheme itself: first-half/second-half would partition
    // just as correctly while putting every expensive suite in shard a.
    expect(shardA).toEqual(HEAVY_TEST_FILES.filter((_, index) => index % 2 === 0));
    expect(shardB).toEqual(HEAVY_TEST_FILES.filter((_, index) => index % 2 === 1));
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

  it('puts the two most expensive entries in different shards (indices 0 and 1)', () => {
    // Invariant proxy for balance: HEAVY_TEST_FILES is ordered by measured
    // descending cost, so indices 0 and 1 are the two worst suites. Parity must
    // separate them; if a re-measure reorders the list, this assertion is the
    // one that should force a look at the shard split.
    expect(HEAVY_TEST_FILES.length, 'need at least two heavy files to split').toBeGreaterThan(1);
    expect(shardA, 'the most expensive entry must open shard a').toContain(HEAVY_TEST_FILES[0]!);
    expect(shardB, 'the second most expensive entry must be in shard b').toContain(
      HEAVY_TEST_FILES[1]!,
    );
    expect(shardA, 'the second most expensive entry leaked into shard a').not.toContain(
      HEAVY_TEST_FILES[1]!,
    );
    expect(shardB, 'the most expensive entry leaked into shard b').not.toContain(
      HEAVY_TEST_FILES[0]!,
    );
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
