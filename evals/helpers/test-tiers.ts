/**
 * Single source of truth for the test tiers (Wave 105; rebalanced in Wave 107;
 * heavy shards since Wave 111; cost-aware shard assignment since the Wave 113
 * CI evidence).
 *
 * Contract (also encoded in `vitest.config.ts`):
 * - `BERRY_TEST_TIER` unset or `all` -> the full current suite; this is the
 *   historical behaviour and stays byte-for-byte the same include/exclude shape
 *   for existing callers.
 * - `BERRY_TEST_TIER=fast` -> the full suite MINUS `HEAVY_TEST_FILES`.
 * - `BERRY_TEST_TIER=heavy` -> ONLY `HEAVY_TEST_FILES`.
 * - `BERRY_TEST_TIER=heavy-a` / `heavy-b` -> one half of `HEAVY_TEST_FILES`,
 *   taken from the static LPT assignment in `HEAVY_SHARD_FILES` below. The two
 *   shards are a true partition, so `a ⊎ b == heavy` and a CI job pair can run
 *   them in parallel with no coverage change. `heavy` itself stays the full
 *   list: anything calling `test:heavy` keeps the old behaviour.
 *
 * The union of fast + heavy is exactly the full suite: nothing is deleted and
 * no test can silently fall out of both tiers. `evals/ablation-suite/**` is a
 * third, explicitly-gated dimension outside both tiers: it is excluded unless
 * `BERRY_INCLUDE_ABLATION=1`, in every tier. It is therefore also outside the
 * "full suite" baseline (measured as all test files on disk minus the single
 * ablation file).
 *
 * `HEAVY_TEST_ENTRIES` is measured, not guessed. Two classes belong here:
 * 1. measured slow files, re-measured on the reference host (02 Dec 2026,
 *    default 2 forks, one suite at a time, per-file wall clock from the vitest
 *    reporter);
 * 2. real end-to-end demos, long scenario/integration suites and
 *    release-readiness suites whose runtime belongs on the release loop, not
 *    the edit loop.
 * The `costSeconds` field is the per-file measurement, not a budget; re-measure
 * and update the list, the costs and the shard assignment together when a file
 * moves. A suite is only eligible for class 2 when it carries no security
 * invariant, or when that invariant has a named fast-tier owner left behind
 * (see comments).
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
 * existence, disjointness, full coverage, the shard partition, the declared
 * cost arithmetic and the security-tier redline.
 *
 * SECURITY REDLINE: a suite covering a security invariant (everything under
 * `packages/*\/tests` plus the `evals/wave10x-*` hardening files) may only be
 * relegated to the slow tier with a one-line `SECURITY-JUSTIFICATION:` comment
 * directly above its entry. The guard test fails otherwise (and fails on a
 * comment that no longer justifies a live heavy entry). The guard locates that
 * comment on the first source line quoting the path, so `HEAVY_TEST_ENTRIES`
 * must stay declared above `HEAVY_SHARD_FILES`.
 */
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Repository root, resolved from this helper's location (evals/helpers/../..). */
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/** The only directory whose suites are outside the fast/heavy partition. */
export const ABLATION_TEST_DIR = 'evals/ablation-suite';

/** One measured heavy suite and the wall clock it contributed to the tier. */
export interface HeavyTestEntry {
  /** Repo-relative test path. */
  readonly file: string;
  /** Measured serial cost in seconds (the LPT weight), not a budget. */
  readonly costSeconds: number;
}

/**
 * Slow test files with their measured cost, ordered by descending cost.
 *
 * Fresh measurement (02 Dec 2026, this repo's dev host, 2 forks, ONE heavy run
 * at a time; per-file wall clock printed by the vitest reporter): 42 files /
 * 252 tests, 691.5s of per-file test time. The host carried ambient load from
 * other agent sessions (load average 2.7–5.9 on 10 cores), so the absolute
 * seconds are host-specific; the LPT split below only depends on the RATIO
 * between files, which is what it was computed from. Costs are rounded to 0.1s
 * for the declaration, so the declared total is 691.7s.
 *
 * The order is part of the contract: LPT consumes this list from the most
 * expensive file down, and ties are broken by declaration order.
 *
 * Wave 107 re-measurement (2 forks, one suite at a time): 22 accumulated
 * per-wave audit/demo suites were consolidated in Wave 107 into
 * `evals/wave-regression-*.test.ts` (assertions preserved), so this list keeps
 * only the merged poor cousins that are genuinely slow, plus the demo/E2E files
 * that belong on the release loop. Security-critical suites stay in fast; where
 * an E2E suite also touches a security boundary, the comment names the
 * surviving fast-tier owner of that invariant.
 */
export const HEAVY_TEST_ENTRIES: readonly HeavyTestEntry[] = [
  { file: 'evals/planetary-space-ground-100k-scale-demo.test.ts', costSeconds: 135.7 },
  { file: 'evals/wave-regression-control-plane-digest.test.ts', costSeconds: 69.2 }, // merged wave86+87+89 audit
  { file: 'evals/global-erp-10k-scale-demo.test.ts', costSeconds: 34.3 },
  { file: 'evals/mega-diff-rename-linearity-demo.test.ts', costSeconds: 29.5 },
  { file: 'evals/bundle-partial-clone-demo.test.ts', costSeconds: 28.5 },
  { file: 'evals/wave-regression-oracle-and-analyzers.test.ts', costSeconds: 26.2 }, // merged wave73+75+76+82 audit
  { file: 'evals/wave-regression-control-plane-spawn-and-object-store.test.ts', costSeconds: 25.4 }, // merged wave77+85 audit
  { file: 'evals/attributes-filters-encoding-demo.test.ts', costSeconds: 21.7 },
  { file: 'evals/worktree-move-indexv4-demo.test.ts', costSeconds: 21.7 },
  { file: 'evals/energy-grid-scada-chaos-demo.test.ts', costSeconds: 21.4 },
  { file: 'evals/enterprise-mono-sparse-worktree-demo.test.ts', costSeconds: 20.6 },
  { file: 'evals/automotive-adas-safety-monorepo-demo.test.ts', costSeconds: 20.4 },
  // 历史回归考古（wave 累积断言，已由当前安全所有者 token 化覆盖）：合并后是单个大文件、无法内部并行，
  // 放在快层会拖慢内循环。当前安全所有者（wave10x hardening + packages/*/tests）仍留在快层。
  { file: 'evals/wave-regression-rollback-and-bytes.test.ts', costSeconds: 17.2 }, // merged wave88+92+93+94+95+96 audit
  { file: 'evals/stress-and-endurance.test.ts', costSeconds: 17.1 },
  { file: 'evals/memory-and-long-session-endurance.test.ts', costSeconds: 13.8 },
  { file: 'evals/rebase-rerere-recovery-demo.test.ts', costSeconds: 12.8 },
  // SECURITY-JUSTIFICATION: git-workspace.test.ts exercises real git binaries, not a security invariant itself; the security invariants live in firewall/fsm/ported-domain-security-invariants/selftest and stay in fast.
  { file: 'packages/engines/tests/git-workspace.test.ts', costSeconds: 12.6 },
  { file: 'evals/cybersecurity-siem-soar-demo.test.ts', costSeconds: 11.8 },
  { file: 'evals/real-world-scenarios.test.ts', costSeconds: 11.7 },
  { file: 'evals/edtech-lms-monorepo-i18n-demo.test.ts', costSeconds: 11.6 },
  { file: 'evals/wave-regression-store-sentinel-and-lock.test.ts', costSeconds: 9.3 }, // merged wave78+79+80+99 audit
  { file: 'evals/t3-multi-slice-vitest-real-world.test.ts', costSeconds: 8.9 }, // closure lock owned by judge-oracle-edge-cases #3, firewall by firewall*.test.ts
  { file: 'evals/wave-regression-path-guards-and-vfs.test.ts', costSeconds: 8.8 }, // merged wave81+83+84 audit
  { file: 'evals/dogfood-self-hosting.test.ts', costSeconds: 8.6 }, // R4 locked-test rollback still owned by selftest.test.ts (fast)
  // SECURITY-JUSTIFICATION: ultracode-e2e.test.ts is a lifecycle/endurance E2E over built bundles; the security invariants (R1/R2/R4, firewall, lease, sentinel) are owned by packages/engines/tests/selftest.test.ts, packages/core/tests/firewall.test.ts and evals/wave102-trust-p2.test.ts, all fast.
  { file: 'packages/dsh-host/tests/ultracode-e2e.test.ts', costSeconds: 7.9 },
  { file: 'evals/polyglot-demo.test.ts', costSeconds: 7.0 }, // demo only but carries the real cargo/go oracle
  { file: 'evals/monorepo-demo.test.ts', costSeconds: 6.9 }, // demo only
  { file: 'evals/dsh-live-slash-and-health-gate.test.ts', costSeconds: 6.6 }, // live slash/health-gate smoke
  { file: 'evals/breakers-demo.test.ts', costSeconds: 6.3 }, // no security invariant
  { file: 'evals/amend-flaky-demo.test.ts', costSeconds: 6.0 }, // demo only
  { file: 'evals/end-to-end-release-artifact-smoke.test.ts', costSeconds: 5.9 }, // binary purity owned by cli.test.ts (zero static node:sqlite)
  { file: 'evals/cross-unit-integration-oracle.test.ts', costSeconds: 5.9 }, // deferred-oracle integration only
  { file: 'evals/monorepo-scale-50tasks.test.ts', costSeconds: 5.3 }, // no security invariant
  { file: 'evals/nested-worktree-bisect-demo.test.ts', costSeconds: 5.2 }, // demo only
  { file: 'evals/dsh-live-host.test.ts', costSeconds: 5.1 }, // DSH host contract smoke, no security invariant
  { file: 'evals/context-economics-and-caps.test.ts', costSeconds: 4.5 }, // resource caps only
  { file: 'evals/config-matrix-and-ablation-mode.test.ts', costSeconds: 4.5 }, // firewall re-enable owned by core/firewall.test.ts + firewall-post-exec.test.ts
  { file: 'evals/cli-standalone-pack.test.ts', costSeconds: 4.0 }, // packaging E2E
  { file: 'evals/operator-cli-e2e.test.ts', costSeconds: 3.3 }, // operator CLI E2E
  { file: 'evals/marketplace-and-release-contract.test.ts', costSeconds: 2.9 }, // release metadata/allowlist contract
  { file: 'evals/concurrent-multi-session-and-hmr.test.ts', costSeconds: 2.9 }, // concurrency/lifecycle, no security invariant
  { file: 'evals/full-release-smoke.test.ts', costSeconds: 2.7 }, // hidden-ref isolation owned by forensics.test.ts + cli-host-crash-recovery-interop.test.ts
];

/**
 * The heavy tier's file list, derived from `HEAVY_TEST_ENTRIES` so the two can
 * never disagree. Kept as a string list because that is the shape every caller
 * (`vitest.config.ts`, `heavyIncludes`, `fastExcludes`) already consumes.
 */
export const HEAVY_TEST_FILES: readonly string[] = HEAVY_TEST_ENTRIES.map((entry) => entry.file);

/**
 * Declared total of the heavy tier's measured cost: the sum of the rounded
 * `costSeconds` values above (691.7s; the raw per-file total was 691.5s).
 * `evals/test-tier-integrity.test.ts` pins `sum(costs) == this` and
 * `sum(shardA) + sum(shardB) == this`, so a re-measurement that updates one
 * file's cost without updating the total fails loudly instead of drifting.
 */
export const HEAVY_TOTAL_COST_SECONDS = 691.7;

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

/** The two heavy-tier shard names, in declaration order. */
export const HEAVY_SHARD_NAMES = ['a', 'b'] as const;

/** One of the heavy-tier shard names. */
export type HeavyShardName = (typeof HEAVY_SHARD_NAMES)[number];

/**
 * The heavy-tier split: a STATIC two-list LPT (longest-processing-time-first)
 * assignment. It is data, not a computation: CI must be deterministic and the
 * guard test must be able to verify the partition without measuring anything.
 *
 * How it was produced: take `HEAVY_TEST_ENTRIES` in its declared descending
 * cost order and move each file to the shard whose declared cost is currently
 * smaller (ties go to `a`). The trailing `// ~Ns` comment repeats the measured
 * cost, `costSeconds` in `HEAVY_TEST_ENTRIES` remains the single source of
 * truth, and the guard asserts the comments match it so this table cannot drift.
 *
 * Why not index parity (the Wave 111 scheme): parity interleaves the cost order,
 * but the order is heavy-tailed, so interleaving still concentrates cost. The
 * Wave 113 CI run exposed it at 3m10s vs 1m31s (2.1:1): parity put the 100k
 * demo plus the next two costliest files in shard a while b's worst file was far
 * cheaper. On the 02 Dec 2026 measurement here parity would have produced 387.7s
 * vs 304.0s (1.28:1). Parity is also brittle in exactly the direction that run
 * exposed: any cost-order change silently re-shards files with no balance check.
 * LPT bounds the makespan at (4/3 - 1/(2m)) x optimum for m machines, which is
 * close enough here: declared sums are 345.8s vs 345.9s (ratio 1.0003).
 *
 * Measured wall clock of the static split on this host (02 Dec 2026, 2 forks,
 * both shards back-to-back, no other test suite running): a = 184.9–198.9s,
 * b = 161.8–167.0s (1.14–1.22:1 over four back-to-back pairs), versus the
 * ~352–364s full heavy run the costs were taken from. The range is wide because
 * the host carried ambient load from concurrent agent sessions (load average
 * 2.5–7.9 on 10 cores), so a single noisy run is not frozen. Those are host
 * numbers, not a budget: the 100k demo alone is 135.7s of shard a's 345.8s, so
 * on a host where that file costs as much as the whole tier a 50/50 wall-clock
 * split cannot exist. The declared-cost sums are the stable balancing input;
 * re-measure before comparing wall clocks across hosts.
 *
 * The true lower bound on the critical shard is NOT always total/2: a single
 * indivisible file caps how balanced a two-way split can be, so the bound is
 * max(largest single file, total/2). On this measurement total/2 = 345.85s is
 * above the 135.7s 100k demo, so the bound is total/2 and the split lands
 * 0.01% above it. CI's distribution is tighter (Wave 113 shape: the 100k demo
 * is roughly 150s against a ~280s tier total), so total/2 ~= 140s is BELOW that
 * one file: the bound is the file itself and a 50/50 split is arithmetically
 * impossible there. The guard applies the same tolerance to whichever bound is
 * binding.
 *
 * Changing a cost or a shard assignment means re-running LPT over the new
 * declared costs and updating `HEAVY_TOTAL_COST_SECONDS`: the guard recomputes
 * LPT from `HEAVY_TEST_ENTRIES` and fails if this table disagrees.
 */
export const HEAVY_SHARD_FILES: Readonly<Record<HeavyShardName, readonly string[]>> = {
  a: [
    'evals/planetary-space-ground-100k-scale-demo.test.ts', // ~135.7s
    'evals/wave-regression-oracle-and-analyzers.test.ts', // ~26.2s
    'evals/attributes-filters-encoding-demo.test.ts', // ~21.7s
    'evals/worktree-move-indexv4-demo.test.ts', // ~21.7s
    'evals/enterprise-mono-sparse-worktree-demo.test.ts', // ~20.6s
    'evals/wave-regression-rollback-and-bytes.test.ts', // ~17.2s
    'evals/memory-and-long-session-endurance.test.ts', // ~13.8s
    'packages/engines/tests/git-workspace.test.ts', // ~12.6s
    'evals/real-world-scenarios.test.ts', // ~11.7s
    'evals/wave-regression-store-sentinel-and-lock.test.ts', // ~9.3s
    'evals/wave-regression-path-guards-and-vfs.test.ts', // ~8.8s
    'packages/dsh-host/tests/ultracode-e2e.test.ts', // ~7.9s
    'evals/dsh-live-slash-and-health-gate.test.ts', // ~6.6s
    'evals/amend-flaky-demo.test.ts', // ~6.0s
    'evals/cross-unit-integration-oracle.test.ts', // ~5.9s
    'evals/nested-worktree-bisect-demo.test.ts', // ~5.2s
    'evals/dsh-live-host.test.ts', // ~5.1s
    'evals/cli-standalone-pack.test.ts', // ~4.0s
    'evals/marketplace-and-release-contract.test.ts', // ~2.9s
    'evals/concurrent-multi-session-and-hmr.test.ts', // ~2.9s
  ],
  b: [
    'evals/wave-regression-control-plane-digest.test.ts', // ~69.2s
    'evals/global-erp-10k-scale-demo.test.ts', // ~34.3s
    'evals/mega-diff-rename-linearity-demo.test.ts', // ~29.5s
    'evals/bundle-partial-clone-demo.test.ts', // ~28.5s
    'evals/wave-regression-control-plane-spawn-and-object-store.test.ts', // ~25.4s
    'evals/energy-grid-scada-chaos-demo.test.ts', // ~21.4s
    'evals/automotive-adas-safety-monorepo-demo.test.ts', // ~20.4s
    'evals/stress-and-endurance.test.ts', // ~17.1s
    'evals/rebase-rerere-recovery-demo.test.ts', // ~12.8s
    'evals/cybersecurity-siem-soar-demo.test.ts', // ~11.8s
    'evals/edtech-lms-monorepo-i18n-demo.test.ts', // ~11.6s
    'evals/t3-multi-slice-vitest-real-world.test.ts', // ~8.9s
    'evals/dogfood-self-hosting.test.ts', // ~8.6s
    'evals/polyglot-demo.test.ts', // ~7.0s
    'evals/monorepo-demo.test.ts', // ~6.9s
    'evals/breakers-demo.test.ts', // ~6.3s
    'evals/end-to-end-release-artifact-smoke.test.ts', // ~5.9s
    'evals/monorepo-scale-50tasks.test.ts', // ~5.3s
    'evals/context-economics-and-caps.test.ts', // ~4.5s
    'evals/config-matrix-and-ablation-mode.test.ts', // ~4.5s
    'evals/operator-cli-e2e.test.ts', // ~3.3s
    'evals/full-release-smoke.test.ts', // ~2.7s
  ],
};

/**
 * One heavy shard's static file list.
 *
 * Throws on an unknown shard name rather than silently returning an empty list:
 * a typo in CI must fail loudly, not run zero tests and report green.
 */
export function heavyShard(name: HeavyShardName): readonly string[] {
  if (HEAVY_SHARD_NAMES.indexOf(name) < 0) {
    throw new Error(
      `unknown heavy shard ${JSON.stringify(name)}; expected one of ${HEAVY_SHARD_NAMES.join(', ')}`,
    );
  }
  return HEAVY_SHARD_FILES[name];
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
