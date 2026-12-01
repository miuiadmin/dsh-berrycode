/**
 * Static guard for Curia rule 1: the core LOC ceiling must be sourced from
 * `evals/helpers/loc-budget.ts`, never hand-copied into an eval or example.
 *
 * This test is source-only (no builds, no child processes) and stays well under 1s.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_LOC_CEIL, describeLocBudget } from './helpers/loc-budget.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const SCAN_ROOTS = ['evals', 'examples'] as const;

/** This guard is the only file whose pattern source may legitimately repeat the forms. */
const ALLOWED_SOURCES = new Set(['evals/loc-budget-single-source.test.ts']);

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|md|json|ya?ml|txt)$/i;

interface HardcodedCeilingPattern {
  readonly name: string;
  readonly pattern: RegExp;
}

const HARDCODED_CEILING_PATTERNS: readonly HardcodedCeilingPattern[] = [
  {
    name: 'toBeLessThanOrEqual(<7xxx literal>)',
    pattern: /toBeLessThanOrEqual\(\s*7[0-9]{3}\s*\)/,
  },
  {
    name: '<= 7xxx / <= 7,xxx comparison',
    pattern: /<= *7,?[0-9]{3}\b/,
  },
  {
    name: 'LOC wording before "hard cap 7," / "hard redline 7,"',
    pattern: /\b(?:LOC|loc|line count|physical lines?)\b[^\n]{0,80}\bhard (?:cap|redline) 7,/i,
  },
  {
    name: '"hard cap 7," / "hard redline 7," before LOC wording',
    pattern: /\bhard (?:cap|redline) 7,[^\n]{0,80}\b(?:LOC|loc|line count|physical lines?)\b/i,
  },
];

function collectTextFiles(absDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTextFiles(fullPath));
    } else if (entry.isFile() && TEXT_FILE.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

describe('LOC budget single source (Curia rule 1)', () => {
  it('no eval/example hardcodes a core-LOC ceiling comparison', () => {
    const violations: string[] = [];

    for (const rootName of SCAN_ROOTS) {
      for (const absFile of collectTextFiles(join(REPO_ROOT, rootName))) {
        const rel = relative(REPO_ROOT, absFile);
        if (ALLOWED_SOURCES.has(rel)) continue;

        const lines = readFileSync(absFile, 'utf8').split(/\r?\n/);
        lines.forEach((line, index) => {
          for (const { name, pattern } of HARDCODED_CEILING_PATTERNS) {
            if (pattern.test(line)) {
              violations.push(`${rel}:${index + 1}: ${name} -> ${line.trim()}`);
            }
          }
        });
      }
    }

    expect(
      violations,
      `Hardcoded LOC ceilings found; import CORE_LOC_CEIL from evals/helpers/loc-budget.ts instead:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('describeLocBudget reports both the measured value and the single ceiling', () => {
    const message = describeLocBudget(7400, CORE_LOC_CEIL);
    expect(message).toContain('7400');
    expect(message).toContain(String(CORE_LOC_CEIL));
  });
});
