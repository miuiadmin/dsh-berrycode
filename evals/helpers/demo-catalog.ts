/**
 * Single source of truth for the runnable demo catalog.
 *
 * The catalog has three coordinated surfaces:
 * - `examples/run-*.mjs` files on disk (the actual demos);
 * - the root `package.json` `demo:<name>` scripts and the ordered `demo:all` chain;
 * - the `examples/README.md` table (ordered exactly like `demo:all`).
 *
 * Curia rule 1: a volatile count must be measured, never hand-copied. This helper
 * derives every surface from disk/package.json/README and returns the exact
 * violations, so deleting or adding a demo can never leave a stale hardcoded
 * number behind in a gate.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Repository root, resolved from this helper's location (evals/helpers/..). */
export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

const EXAMPLE_DIR = join(REPO_ROOT, 'examples');
const README_PATH = join(REPO_ROOT, 'examples/README.md');
const PKG_PATH = join(REPO_ROOT, 'package.json');
const DEMO_FILE_RE = /^run-.*\.mjs$/;
const DEMO_ALL_STEP_RE = /^node\s+(examples\/[A-Za-z0-9._-]+\.mjs)$/;
const SCRIPT_TARGET_RE = /^node\s+(examples\/[A-Za-z0-9._-]+\.mjs)$/;
const README_ROW_RE = /^\|\s*(\d+)\s*\|\s*\[([^\]]+)\]\(\.\/(run-[^)]+\.mjs)\)/gm;

export interface DemoCatalogReport {
  /** Sorted repo-relative `examples/run-*.mjs` paths present on disk. */
  readonly diskDemos: readonly string[];
  /** Ordered `node examples/run-*.mjs` steps from `scripts["demo:all"]`. */
  readonly demoAllSteps: readonly string[];
  /** Repo-relative demo paths referenced by `demo:all` (may contain duplicates on error). */
  readonly referencedDemos: readonly string[];
  /** `demo:<name>` -> repo-relative demo path, for every single-demo script. */
  readonly demoScripts: ReadonlyMap<string, string>;
  /** Repo-relative demo paths in `examples/README.md`, in table order. */
  readonly readmeDemos: readonly string[];
  /** Human-readable contradictions; empty means the catalog is self-consistent. */
  readonly violations: readonly string[];
}

function readDiskDemos(): string[] {
  return readdirSync(EXAMPLE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DEMO_FILE_RE.test(entry.name))
    .map((entry) => `examples/${entry.name}`)
    .sort();
}

/**
 * Measure and validate every demo-catalog surface.
 *
 * The report is intentionally total: callers assert `violations` is empty, which
 * covers missing/duplicate `demo:all` steps, `demo:<name>` targets that do not
 * exist, demos with no single-run script, and README rows that drift from disk
 * order/numbering.
 */
export function readDemoCatalog(): DemoCatalogReport {
  const violations: string[] = [];
  const diskDemos = readDiskDemos();
  const diskSet = new Set(diskDemos);

  let rootScripts: Record<string, string> = {};
  try {
    const rootPkg = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as {
      readonly scripts?: Record<string, string>;
    };
    rootScripts = rootPkg.scripts ?? {};
  } catch (error) {
    violations.push(`root package.json is unreadable: ${String(error)}`);
  }

  const demoAll = rootScripts['demo:all'];
  const demoAllSteps: string[] = [];
  const referencedDemos: string[] = [];
  if (typeof demoAll !== 'string' || demoAll.trim() === '') {
    violations.push('root package.json is missing a non-empty scripts["demo:all"]');
  } else {
    for (const step of demoAll.split('&&').map((part) => part.trim()).filter(Boolean)) {
      demoAllSteps.push(step);
      const match = DEMO_ALL_STEP_RE.exec(step);
      if (match === null) {
        violations.push(`demo:all step has an unexpected shape: "${step}"`);
        continue;
      }
      referencedDemos.push(match[1]!);
    }
  }

  const seen = new Set<string>();
  for (const demo of referencedDemos) {
    if (seen.has(demo)) violations.push(`demo:all references the same demo twice: ${demo}`);
    seen.add(demo);
    if (!existsSync(join(REPO_ROOT, demo))) violations.push(`demo:all references a missing demo file: ${demo}`);
  }
  for (const demo of diskDemos) {
    if (!seen.has(demo)) violations.push(`disk demo is not covered by demo:all: ${demo}`);
  }

  const demoScripts = new Map<string, string>();
  const scriptTargets = new Set<string>();
  for (const [name, command] of Object.entries(rootScripts)) {
    if (name === 'demo:all') continue;
    const match = SCRIPT_TARGET_RE.exec(command.trim());
    if (match === null) {
      // A `demo:<name>` script that is not a plain `node examples/<file>.mjs`
      // runner cannot be bijected against a demo file. Flag it instead of
      // silently skipping: otherwise `demo:ghost` with extra args (or a typo in
      // the command prefix) would point at a nonexistent demo and still pass.
      if (name.startsWith('demo:')) {
        violations.push(
          `scripts["${name}"] has an unexpected shape (expected "node examples/<file>.mjs"): "${command}"`,
        );
      }
      continue;
    }
    const target = match[1]!;
    demoScripts.set(name, target);
    if (!diskSet.has(target)) violations.push(`scripts["${name}"] points at a missing demo: ${target}`);
    if (scriptTargets.has(target)) {
      violations.push(`more than one demo:<name> script points at ${target}`);
    }
    scriptTargets.add(target);
  }
  for (const demo of diskDemos) {
    if (!scriptTargets.has(demo)) violations.push(`demo has no single-run demo:<name> script: ${demo}`);
  }

  let readmeDemos: string[] = [];
  try {
    const readme = readFileSync(README_PATH, 'utf8');
    const rows = [...readme.matchAll(README_ROW_RE)];
    readmeDemos = rows.map((row) => `examples/${row[3]!}`);
    rows.forEach((row, index) => {
      const number = Number(row[1]);
      if (number !== index + 1) {
        violations.push(`examples/README.md table row ${index + 1} is numbered ${row[1]}`);
      }
      const linkName = row[2]!;
      const targetName = row[3]!;
      if (linkName !== targetName) {
        violations.push(`examples/README.md row ${index + 1} link text ${linkName} does not match target ${targetName}`);
      }
    });
    if (readmeDemos.length === 0) violations.push('examples/README.md has no demo table rows');
    else if (readmeDemos.length !== diskDemos.length) {
      violations.push(`examples/README.md lists ${readmeDemos.length} demos but ${diskDemos.length} exist on disk`);
    }
    const readmeSet = new Set(readmeDemos);
    for (const demo of diskDemos) {
      if (!readmeSet.has(demo)) violations.push(`examples/README.md is missing demo row: ${demo}`);
    }
    for (const demo of readmeDemos) {
      if (!diskSet.has(demo)) violations.push(`examples/README.md lists a removed demo: ${demo}`);
    }
    if (readmeDemos.join('\n') !== referencedDemos.join('\n')) {
      violations.push('examples/README.md table order diverges from the demo:all execution order');
    }
  } catch (error) {
    violations.push(`examples/README.md is unreadable: ${String(error)}`);
  }

  return { diskDemos, demoAllSteps, referencedDemos, demoScripts, readmeDemos, violations };
}
