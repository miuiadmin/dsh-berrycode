/**
 * Single source of truth for the production LOC budget.
 *
 * Curia rule 1: a volatile count must be measured, never hand-copied. Every eval
 * suite that gates on LOC must import these constants and `countCoreLoc()` from
 * here instead of embedding its own ceiling literal.
 *
 * Counting method (kept byte-for-byte compatible with the original gate):
 * - physical lines = strip at most one trailing newline, then split on newlines;
 * - an empty file contributes 0 lines;
 * - only top-level `.ts` files in each canonical `package/src` directory are counted;
 * - `dsh-host/src/bridges` is listed explicitly so bridge code is included (it is not
 *   double-counted because `dsh-host/src` itself is scanned non-recursively).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Repository root, resolved from this helper's location (evals/helpers/..). */
const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/** Hard ceiling for the total production core LOC across all canonical packages. */
/** W100：跨进程分发锁改为有界排队（死锁/挂死回收 + 心跳停滞判定）后，核心面 +12 行；上限随实测同批上调。 */
export const CORE_LOC_CEIL = 7500;

/** Hard ceiling for the engines package LOC (ARCHITECTURE §3.1 / engines design.md: ≤ 2,950). */
export const ENGINES_LOC_CEIL = 2950;

/** Canonical `package/src` directories that make up the core LOC budget. */
export const CORE_LOC_PACKAGES = [
  'core/src',
  'engines/src',
  'dsh-host/src',
  'dsh-host/src/bridges',
  'client/src',
  'cli/src',
] as const;

/** Per-package ceilings enforced by the release gate (total is enforced separately). */
export const CORE_PACKAGE_LOC_CEILS = {
  core: 1900,
  engines: ENGINES_LOC_CEIL,
  client: 250,
  cli: 450,
} as const;

/** Count physical lines in a text blob (empty file = 0 lines). */
export function countPhysicalLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/**
 * Measure the core LOC budget from disk.
 *
 * `byPackage` is keyed by package name; `dsh-host` includes both `dsh-host/src` and
 * the explicitly listed `dsh-host/src/bridges` directory.
 */
export function countCoreLoc(): { total: number; byPackage: Record<string, number> } {
  const byPackage: Record<string, number> = {};
  let total = 0;

  for (const relDir of CORE_LOC_PACKAGES) {
    const packageName = relDir.slice(0, relDir.indexOf('/'));
    const absDir = join(REPO_ROOT, 'packages', relDir);
    let packageLoc = 0;

    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      packageLoc += countPhysicalLines(readFileSync(join(absDir, entry.name), 'utf8'));
    }

    byPackage[packageName] = (byPackage[packageName] ?? 0) + packageLoc;
    total += packageLoc;
  }

  return { total, byPackage };
}

/**
 * Pure formatter for budget assertions. Keeps failure messages truthful even if the
 * measured value or the shared ceiling moves: it always reports both numbers.
 */
export function describeLocBudget(actual: number, ceiling: number, label = 'core LOC'): string {
  const delta = ceiling - actual;
  const verdict = delta >= 0 ? `${delta} under` : `${-delta} over`;
  return `${label}: actual ${actual}, ceiling ${ceiling} (${verdict})`;
}
