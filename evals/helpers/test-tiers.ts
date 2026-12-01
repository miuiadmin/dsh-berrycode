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
 * `HEAVY_TEST_FILES` is measured, not guessed: each entry was measured at
 * roughly 10 seconds or more of test time in the Wave 104 full-suite run with
 * 2 forks. The trailing `~Ns` comments are the measurement, not a budget;
 * re-measure and update both list and comments when a file moves.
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
 * Baseline: Wave 104 full-suite measurement with 2 forks. Anything at roughly
 * 10s or more of test time belongs here; everything else stays in fast.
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
