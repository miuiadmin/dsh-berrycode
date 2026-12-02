/**
 * Single source of truth for the test tiers (Wave 105; rebalanced in Wave 107).
 *
 * Contract (also encoded in `vitest.config.ts`):
 * - `BERRY_TEST_TIER` unset or `all` -> the full current suite; this is the
 *   historical behaviour and stays byte-for-byte the same include/exclude shape
 *   for existing callers.
 * - `BERRY_TEST_TIER=fast` -> the full suite MINUS `HEAVY_TEST_FILES`.
 * - `BERRY_TEST_TIER=heavy` -> ONLY `HEAVY_TEST_FILES`.
 * - `BERRY_TEST_TIER=heavy-a` / `heavy-b` -> one half of `HEAVY_TEST_FILES`,
 *   derived by {@link heavyShard} (index parity over the measured cost order).
 *   The two shards are a true partition, so `a ⊎ b == heavy` and a CI job pair
 *   can run them in parallel with no coverage change. `heavy` itself stays the
 *   full list: anything calling `test:heavy` keeps the old behaviour.
 *
 * The union of fast + heavy is exactly the full suite: nothing is deleted and
 * no test can silently fall out of both tiers. `evals/ablation-suite/**` is a
 * third, explicitly-gated dimension outside both tiers: it is excluded unless
 * `BERRY_INCLUDE_ABLATION=1`, in every tier. It is therefore also outside the
 * "full suite" baseline (measured as all test files on disk minus the single
 * ablation file).
 *
 * `HEAVY_TEST_FILES` is measured, not guessed. Two classes belong here:
 * 1. measured slow files, re-measured in Wave 107 on the reference host
 *    (02 Dec 2026, default 2 forks, one suite at a time, per-file wall clock
 *    from the vitest JSON reporter);
 * 2. real end-to-end demos, long scenario/integration suites and
 *    release-readiness suites whose runtime belongs on the release loop, not
 *    the edit loop.
 * The trailing `~Ns` comments are the per-file measurement, not a budget;
 * re-measure and update both list and comments when a file moves. A suite is
 * only eligible for class 2 when it carries no security invariant, or when
 * that invariant has a named fast-tier owner left behind (see comments).
 *
 * Wave 107 budget rule: a cheap heavy file may move back to fast only while the
 * resulting fast wall clock stays <= 110s. Measured on the frozen Wave 107 tree
 * (one suite at a time, repo-default 2 forks): fast went 81 files / 1393 tests
 * / 113.55s -> 93 files / 1429 tests / 123.70s when the 12 cheapest heavy files
 * (18.4s of test time) moved in, i.e. +10.2s wall, which is 106.3s on the
 * recorded 97.6s reference host — inside budget. The 15 cheap files left in this
 * list total ~58s more test time (~32s wall at the measured 1.8x fork
 * throughput) and would land fast near 138s reference-equivalent, so they stay
 * until the fast tier itself gets cheaper. 13 or 14 files would have been
 * ~107.6s / ~109.0s: inside the 110s cap but inside the +/-2s measurement
 * noise, so the move stops at 12.
 *
 * Curia rule 1: the count is derived from this list and from disk, never
 * hand-copied into a second place. `evals/test-tier-integrity.test.ts` guards
 * existence, disjointness, full coverage and the security-tier redline.
 *
 * SECURITY REDLINE: a suite covering a security invariant (everything under
 * `packages/*\/tests` plus the `evals/wave10x-*` hardening files) may only be
 * relegated to the slow tier with a one-line `SECURITY-JUSTIFICATION:` comment
 * directly above its entry. The guard test fails otherwise (and fails on a
 * comment that no longer justifies a live heavy entry).
 */
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Repository root, resolved from this helper's location (evals/helpers/../..). */
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/** The only directory whose suites are outside the fast/heavy partition. */
export const ABLATION_TEST_DIR = 'evals/ablation-suite';

/**
 * Slow test files, repo-relative, ordered by measured descending cost.
 *
 * Wave 107 re-measurement (2 forks, one suite at a time): 22 accumulated
 * per-wave audit/demo suites were consolidated in Wave 107 into
 * `evals/wave-regression-*.test.ts` (assertions preserved), so this list keeps
 * only the merged poor cousins that are genuinely slow, plus the demo/E2E files
 * that belong on the release loop. Security-critical suites stay in fast; where
 * an E2E suite also touches a security boundary, the comment names the
 * surviving fast-tier owner of that invariant.
 */
export const HEAVY_TEST_FILES: readonly string[] = [
  'evals/planetary-space-ground-100k-scale-demo.test.ts', // ~147.5s
  'evals/wave-regression-control-plane-digest.test.ts', // ~75.7s; merged wave86+87+89 audit
  'evals/global-erp-10k-scale-demo.test.ts', // ~37.0s
  'evals/mega-diff-rename-linearity-demo.test.ts', // ~29.1s
  'evals/bundle-partial-clone-demo.test.ts', // ~27.1s
  'evals/wave-regression-control-plane-spawn-and-object-store.test.ts', // ~24.5s; merged wave77+85 audit
  // 历史回归考古（wave 累积断言，已由当前安全所有者 token 化覆盖）：合并后是单个大文件、无法内部并行，
  // 放在快层会拖慢内循环。当前安全所有者（wave10x hardening + packages/*/tests）仍留在快层。
  'evals/wave-regression-oracle-and-analyzers.test.ts', // ~21.4s; merged wave73+75+76+82 audit
  'evals/wave-regression-rollback-and-bytes.test.ts', // ~14.8s; merged wave88+92+93+94+95+96 audit
  'evals/wave-regression-store-sentinel-and-lock.test.ts', // ~9.3s; merged wave78+79+80+99 audit
  'evals/wave-regression-path-guards-and-vfs.test.ts', // ~7.7s; merged wave81+83+84 audit
  'evals/worktree-move-indexv4-demo.test.ts', // ~23.6s
  'evals/enterprise-mono-sparse-worktree-demo.test.ts', // ~22.5s
  'evals/energy-grid-scada-chaos-demo.test.ts', // ~21.0s
  'evals/attributes-filters-encoding-demo.test.ts', // ~18.5s
  'evals/automotive-adas-safety-monorepo-demo.test.ts', // ~17.2s
  'evals/stress-and-endurance.test.ts', // ~16.6s
  'evals/memory-and-long-session-endurance.test.ts', // ~16.6s
  // SECURITY-JUSTIFICATION: git-workspace.test.ts exercises real git binaries, not a security invariant itself; the security invariants live in firewall/fsm/ported-domain-security-invariants/selftest and stay in fast.
  'packages/engines/tests/git-workspace.test.ts', // ~14.8s
  'evals/rebase-rerere-recovery-demo.test.ts', // ~13.5s
  'evals/real-world-scenarios.test.ts', // ~12.0s
  'evals/cybersecurity-siem-soar-demo.test.ts', // ~12.0s
  'evals/edtech-lms-monorepo-i18n-demo.test.ts', // ~11.7s
  'evals/t3-multi-slice-vitest-real-world.test.ts', // ~10.1s; closure lock owned by judge-oracle-edge-cases #3, firewall by firewall*.test.ts
  // SECURITY-JUSTIFICATION: ultracode-e2e.test.ts is a lifecycle/endurance E2E over built bundles; the security invariants (R1/R2/R4, firewall, lease, sentinel) are owned by packages/engines/tests/selftest.test.ts, packages/core/tests/firewall.test.ts and evals/wave102-trust-p2.test.ts, all fast.
  'packages/dsh-host/tests/ultracode-e2e.test.ts', // ~8.6s
  'evals/dogfood-self-hosting.test.ts', // ~7.7s; R4 locked-test rollback still owned by selftest.test.ts (fast)
  'evals/breakers-demo.test.ts', // ~6.9s; no security invariant
  'evals/monorepo-scale-50tasks.test.ts', // ~5.5s; no security invariant
  // Wave 107: the cheap tail below (15 files, ~58s of test time) is what the
  // 110s fast-tier budget could not absorb; the 12 cheapest heavy files moved
  // back to fast instead (18.4s of test time, +10.2s measured wall). If a
  // future wave makes the fast tier cheaper, redo that arithmetic before
  // promoting any of these.
  'evals/config-matrix-and-ablation-mode.test.ts', // ~5.0s; firewall re-enable owned by core/firewall.test.ts + firewall-post-exec.test.ts
  'evals/context-economics-and-caps.test.ts', // ~4.7s; resource caps only
  'evals/end-to-end-release-artifact-smoke.test.ts', // ~4.6s; binary purity owned by cli.test.ts (zero static node:sqlite)
  'evals/dsh-live-slash-and-health-gate.test.ts', // ~4.4s; live slash/health-gate smoke
  'evals/amend-flaky-demo.test.ts', // ~4.2s; demo only
  'evals/polyglot-demo.test.ts', // ~4.1s; demo only but carries the real cargo/go oracle
  'evals/cross-unit-integration-oracle.test.ts', // ~4.1s; deferred-oracle integration only
  'evals/nested-worktree-bisect-demo.test.ts', // ~4.1s; demo only
  'evals/monorepo-demo.test.ts', // ~3.9s; demo only
  'evals/dsh-live-host.test.ts', // ~3.6s; DSH host contract smoke, no security invariant
  'evals/concurrent-multi-session-and-hmr.test.ts', // ~3.1s; concurrency/lifecycle, no security invariant
  'evals/cli-standalone-pack.test.ts', // ~3.1s; packaging E2E
  'evals/marketplace-and-release-contract.test.ts', // ~3.0s; release metadata/allowlist contract
  'evals/operator-cli-e2e.test.ts', // ~2.9s; operator CLI E2E
  'evals/full-release-smoke.test.ts', // ~2.8s; hidden-ref isolation owned by forensics.test.ts + cli-host-crash-recovery-interop.test.ts
];

/** `include` patterns for the full suite (unchanged from Wave 104). */
export const BASE_TEST_INCLUDE = ['packages/*/tests/**/*.test.ts', 'evals/**/*.test.ts'] as const;

const PACKAGE_TESTS_ROOT = 'packages';
const EVALS_ROOT = 'evals';
const TEST_FILE_SUFFIX = '.test.ts';

function walkTestFiles(absDir: string, repoRelativeDir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const rel = `${repoRelativeDir}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...walkTestFiles(join(absDir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith(TEST_FILE_SUFFIX)) {
      found.push(rel);
    }
  }
  return found;
}

/**
 * Every test file matched by the suite's include globs, including the
 * separately-gated ablation suite. Measured from disk; sorted for determinism.
 */
export function listAllTestFiles(): string[] {
  const found: string[] = [];
  const packagesDir = join(REPO_ROOT, PACKAGE_TESTS_ROOT);
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const testsDir = join(packagesDir, entry.name, 'tests');
    try {
      found.push(...walkTestFiles(testsDir, `${PACKAGE_TESTS_ROOT}/${entry.name}/tests`));
    } catch {
      // A package without a tests/ directory contributes nothing.
    }
  }
  found.push(...walkTestFiles(join(REPO_ROOT, EVALS_ROOT), EVALS_ROOT));
  return found.sort();
}

/** Test files that form the current full suite: everything except ablation. */
export function listSuiteTestFiles(): string[] {
  return listAllTestFiles().filter((file) => !file.startsWith(`${ABLATION_TEST_DIR}/`));
}

/** True when a repo-relative path belongs to a security-critical suite. */
export function isSecurityCriticalTest(file: string): boolean {
  const inPackageTests = /^packages\/[^/]+\/tests\/.+\.test\.ts$/.test(file);
  const isWave10xHardening = /^evals\/wave10\d-[^/]+\.test\.ts$/.test(file);
  return inPackageTests || isWave10xHardening;
}

/** `include` for the heavy tier: only the measured slow files. */
export function heavyIncludes(): string[] {
  return [...HEAVY_TEST_FILES];
}

/** `exclude` for the fast tier: exactly the measured slow files. */
export function fastExcludes(): string[] {
  return [...HEAVY_TEST_FILES];
}

/**
 * The two heavy-tier shards, in declaration order.
 *
 * Shard "a" takes even indices of `HEAVY_TEST_FILES`, shard "b" takes odd ones.
 * The list is ordered by measured descending cost, so parity interleaves the
 * expensive files across the shards instead of concentrating them: the single
 * most expensive suite (the 100k scale demo, ~147s) never shares a shard with
 * the second most expensive one, and every cheap tail file likewise lands on
 * the opposite side of its neighbour.
 *
 * MEASURED BALANCE (Wave 111, this repo's dev host, 2 forks, both shards run
 * back-to-back on a quiet machine, per-file wall clock from the vitest summary):
 *   shard a: 21 files /  90 tests / 253.3s wall (sum of per-file 498.6s)
 *   shard b: 21 files / 162 tests / 142.4s wall (sum of per-file 279.5s)
 * A second Wave 111 re-measurement reproduced the same shape (249.4s / 489.5s
 * vs 153.1s / 299.3s); the range is quoted so a single noisy run is not frozen.
 * The two sides are green with zero retries, and the union is the whole heavy
 * tier, but parity is NOT well balanced: a is ~63–78% slower than b (489.5–498.6s
 * vs 279.5–299.3s of test time, i.e. ~62–64% of the heavy cost), above the ~25%
 * tolerance this split was meant to hold.
 * The cause is the cost order itself: index 0 (166s) and index 2 (68s) both land
 * in a, while b's most expensive entry is 59.6s. Parity is kept as the shipped
 * scheme because that is the Wave 111 decision (deterministic, trivially
 * auditable, no per-file weights to drift); a cost-aware greedy (LPT) split
 * would be the way to fix the skew if CI shows it matters, and it must be done
 * deliberately: `evals/test-tier-integrity.test.ts` pins parity so an accidental
 * rebalance cannot pass as a refactor.
 */
export const HEAVY_SHARD_NAMES = ['a', 'b'] as const;

/** One of the heavy-tier shard names. */
export type HeavyShardName = (typeof HEAVY_SHARD_NAMES)[number];

/**
 * Derive one heavy shard by index parity over `HEAVY_TEST_FILES`.
 *
 * `a` is every even index (0, 2, 4, …), `b` every odd index (1, 3, 5, …).
 * The result is derived, never hand-listed: adding, removing or re-measuring a
 * heavy file automatically re-shards it, and `evals/test-tier-integrity.test.ts`
 * guards that the two shards stay a partition of the full heavy tier.
 *
 * Throws on an unknown shard name rather than silently returning an empty list:
 * a typo in CI must fail loudly, not run zero tests and report green.
 */
export function heavyShard(name: HeavyShardName): readonly string[] {
  const shardIndex = HEAVY_SHARD_NAMES.indexOf(name);
  if (shardIndex < 0) {
    throw new Error(
      `unknown heavy shard ${JSON.stringify(name)}; expected one of ${HEAVY_SHARD_NAMES.join(', ')}`,
    );
  }
  const files: string[] = [];
  for (let index = 0; index < HEAVY_TEST_FILES.length; index += 1) {
    // Index parity: even index -> shard "a" (0), odd index -> shard "b" (1).
    if (index % HEAVY_SHARD_NAMES.length === shardIndex) files.push(HEAVY_TEST_FILES[index]!);
  }
  return files;
}

export interface TestTierInventory {
  /** The full current suite (ablation excluded), sorted. */
  readonly all: readonly string[];
  /** Everything except `HEAVY_TEST_FILES`, sorted. */
  readonly fast: readonly string[];
  /** The heavy list, as declared. */
  readonly heavy: readonly string[];
  /** Computed counts and the invariant statement, for logs and the guard test. */
  readonly summary: string;
}

/**
 * Derive the tier inventory from disk + `HEAVY_TEST_FILES`.
 *
 * The fast set is the complement of the heavy set inside the full suite, which
 * is the invariant the guard test asserts: `fast ∪ heavy == all` and
 * `fast ∩ heavy == ∅`. No count is stored here.
 */
export function describeTiers(): TestTierInventory {
  const all = listSuiteTestFiles();
  const heavy = [...HEAVY_TEST_FILES];
  const heavySet = new Set(heavy);
  const fast = all.filter((file) => !heavySet.has(file));
  const summary =
    `test tiers: ${all.length} suite files = ${fast.length} fast + ${heavy.length} heavy ` +
    `(ablation suite gated separately by BERRY_INCLUDE_ABLATION)`;
  return { all, fast, heavy, summary };
}
