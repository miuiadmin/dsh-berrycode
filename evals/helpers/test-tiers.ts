/**
 * Single source of truth for the test tiers (Wave 105).
 *
 * Contract (also encoded in `vitest.config.ts`):
 * - `BERRY_TEST_TIER` unset or `all` -> the full current suite; this is the
 *   historical behaviour and stays byte-for-byte the same include/exclude shape
 *   for existing callers.
 * - `BERRY_TEST_TIER=fast` -> the full suite MINUS `HEAVY_TEST_FILES`.
 * - `BERRY_TEST_TIER=heavy` -> ONLY `HEAVY_TEST_FILES`.
 *
 * The union of fast + heavy is exactly the full suite: nothing is deleted and
 * no test can silently fall out of both tiers. `evals/ablation-suite/**` is a
 * third, explicitly-gated dimension outside both tiers: it is excluded unless
 * `BERRY_INCLUDE_ABLATION=1`, in every tier. It is therefore also outside the
 * "full suite" baseline (measured as all test files on disk minus the single
 * ablation file).
 *
 * `HEAVY_TEST_FILES` is measured, not guessed. Two classes belong here:
 * 1. measured slow files (Wave 105 baseline, re-measured in Wave 106 with
 *    2 forks on the reference host);
 * 2. real end-to-end demos, long scenario/integration suites and
 *    release-readiness suites whose runtime belongs on the release loop, not
 *    the edit loop.
 * The trailing `~Ns` comments are the fast-tier measurement, not a budget;
 * re-measure and update both list and comments when a file moves. A suite is
 * only eligible for class 2 when it carries no security invariant, or when
 * that invariant has a named fast-tier owner left behind (see comments).
 *
 * Curia rule 1: the count is derived from this list and from disk, never
 * hand-copied into a second place. `evals/test-tier-integrity.test.ts` guards
 * existence, disjointness, full coverage and the security-tier redline.
 *
 * SECURITY REDLINE: a suite covering a security invariant (everything under
 * `packages/*\/tests` plus the `evals/wave10x-*` hardening files) may only be
 * relegated to the slow tier with a one-line `SECURITY-JUSTIFICATION:` comment
 * directly above its entry. The guard test fails otherwise.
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
 * Wave 106 re-measurement (2 forks, quiet host): the 22 Wave-105 entries plus
 * the non-security E2E/demo/release suites below. Security-critical suites stay
 * in fast; where an E2E suite also touches a security boundary, the comment
 * names the surviving fast-tier owner of that invariant.
 */
export const HEAVY_TEST_FILES: readonly string[] = [
  'evals/planetary-space-ground-100k-scale-demo.test.ts', // ~160s
  'evals/planetary-telco-50k-scale-demo.test.ts', // ~104s
  'evals/global-erp-10k-scale-demo.test.ts', // ~38s
  'evals/bundle-partial-clone-demo.test.ts', // ~27s
  'evals/mega-diff-rename-linearity-demo.test.ts', // ~27s
  'evals/wave89-audit-and-demo64-66-regression.test.ts', // ~25s
  'evals/enterprise-mono-sparse-worktree-demo.test.ts', // ~23s
  'evals/worktree-move-indexv4-demo.test.ts', // ~22s
  'evals/energy-grid-scada-chaos-demo.test.ts', // ~22s
  'evals/attributes-filters-encoding-demo.test.ts', // ~20s
  'evals/automotive-adas-safety-monorepo-demo.test.ts', // ~16s
  'evals/stress-and-endurance.test.ts', // ~14s
  'evals/memory-and-long-session-endurance.test.ts', // ~14s
  // SECURITY-JUSTIFICATION: git-workspace.test.ts exercises real git binaries, not a security invariant itself; the security invariants live in firewall/fsm/ported-domain-security-invariants/selftest and stay in fast.
  'packages/engines/tests/git-workspace.test.ts', // ~13s
  'evals/wave87-audit-and-demo58-60-regression.test.ts', // ~13s
  'evals/wave86-audit-and-demo55-57-regression.test.ts', // ~13s
  'evals/cybersecurity-siem-soar-demo.test.ts', // ~12s
  'evals/rebase-rerere-recovery-demo.test.ts', // ~12s
  'evals/real-world-scenarios.test.ts', // ~11s
  'evals/edtech-lms-monorepo-i18n-demo.test.ts', // ~10s
  'evals/wave77-audit-and-demo28-30-regression.test.ts', // ~10s
  'evals/wave85-audit-and-demo52-54-regression.test.ts', // ~10s
  'evals/dogfood-self-hosting.test.ts', // ~8.5s; R4 locked-test rollback still owned by selftest.test.ts (fast)
  'evals/t3-multi-slice-vitest-real-world.test.ts', // ~8.0s; closure lock owned by judge-oracle-edge-cases #3, firewall by firewall*.test.ts
  // SECURITY-JUSTIFICATION: ultracode-e2e.test.ts is a lifecycle/endurance E2E over built bundles; the security invariants (R1/R2/R4, firewall, lease, sentinel) are owned by packages/engines/tests/selftest.test.ts, packages/core/tests/firewall.test.ts and evals/wave102-trust-p2.test.ts, all fast.
  'packages/dsh-host/tests/ultracode-e2e.test.ts', // ~7.2s
  'evals/breakers-demo.test.ts', // ~6.0s; no security invariant
  'evals/monorepo-scale-50tasks.test.ts', // ~4.6s; no security invariant
  'evals/config-matrix-and-ablation-mode.test.ts', // ~4.4s; firewall re-enable owned by core/firewall.test.ts + firewall-post-exec.test.ts
  'evals/context-economics-and-caps.test.ts', // ~4.1s; resource caps only
  'evals/end-to-end-release-artifact-smoke.test.ts', // ~4.0s; binary purity owned by cli.test.ts (zero static node:sqlite)
  'evals/polyglot-demo.test.ts', // ~3.9s; demo only
  'evals/nested-worktree-bisect-demo.test.ts', // ~3.6s; demo only
  'evals/amend-flaky-demo.test.ts', // ~3.6s; demo only
  'evals/dsh-live-host.test.ts', // ~3.5s; DSH host contract smoke, no security invariant
  'evals/cross-unit-integration-oracle.test.ts', // ~3.5s; deferred-oracle integration only
  'evals/monorepo-demo.test.ts', // ~3.4s; demo only
  'evals/dsh-live-slash-and-health-gate.test.ts', // ~3.2s; live slash/health-gate smoke
  'evals/cli-standalone-pack.test.ts', // ~3.1s; packaging E2E
  'evals/marketplace-and-release-contract.test.ts', // ~2.9s; release metadata/allowlist contract
  'evals/concurrent-multi-session-and-hmr.test.ts', // ~2.7s; concurrency/lifecycle, no security invariant
  'evals/full-release-smoke.test.ts', // ~2.5s; hidden-ref isolation owned by forensics.test.ts + cli-host-crash-recovery-interop.test.ts
  'evals/operator-cli-e2e.test.ts', // ~2.5s; operator CLI E2E
  // SECURITY-JUSTIFICATION: bundle-and-host.test.ts is a packaging/host-wiring contract over built bundles; security invariants (R1/R2/R4, firewall, lease) are owned by selftest.test.ts, core/firewall.test.ts and wave102-trust-p2.test.ts, all fast.
  'packages/dsh-host/tests/bundle-and-host.test.ts', // ~2.4s
  'evals/concurrent-build-and-pack-stress.test.ts', // ~2.2s; build/pack concurrency
  'evals/casefold-unicode-normalization-demo.test.ts', // ~2.1s; demo only
  'evals/extensions-demo.test.ts', // ~1.9s; demo only
  'evals/subagent-demo.test.ts', // ~1.7s; demo only
  'evals/demo-script.test.ts', // ~1.5s; developer demo
  'evals/t0-to-t3-demo.test.ts', // ~1.5s; lifecycle demo
  'evals/storage-demo.test.ts', // ~1.4s; demo only
  'evals/v011-dsh-runtime-compat.test.ts', // ~1.3s; DSH runtime compat matrix
  'evals/crash-demo.test.ts', // ~1.1s; crash-recovery demo
  'evals/fuzz-dock-demo.test.ts', // ~0.5s; demo only
  'evals/demo-eval-marker-parity.test.ts', // ~0.4s; demo/eval marker parity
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
