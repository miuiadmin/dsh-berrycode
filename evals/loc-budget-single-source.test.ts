/**
 * Static guard for Curia rule 1: the core LOC ceiling must be sourced from
 * `evals/helpers/loc-budget.ts`, never hand-copied into an eval or example.
 *
 * This test is source-only (no builds, no child processes) and stays well under 1s.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_STATEMENTS_PER_FILE, describeLocBudget } from './helpers/code-health-budget.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');

const SCAN_ROOTS = ['evals', 'examples'] as const;

/** This guard is the only file whose pattern source may legitimately repeat the forms. */
const ALLOWED_SOURCES = new Set(['evals/loc-budget-single-source.test.ts']);

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|md|json|ya?ml|txt)$/i;

interface HardcodedCeilingPattern {
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * A 7xxx ceiling may be spelled `7450`, `7_450` or `7,450` (one separator per
 * digit group). Spell it once so both literal shapes stay in lockstep.
 */
const CEILING_DIGITS = String.raw`7(?:[,_]?[0-9]){3}`;

const HARDCODED_CEILING_PATTERNS: readonly HardcodedCeilingPattern[] = [
  {
    name: 'toBeLessThanOrEqual(<7xxx literal>)',
    pattern: new RegExp(String.raw`toBeLessThanOrEqual\(\s*${CEILING_DIGITS}\s*\)`),
  },
  {
    name: '<= 7xxx / <= 7,xxx / <= 7_xxx comparison',
    pattern: new RegExp(String.raw`<= *${CEILING_DIGITS}\b`),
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

/**
 * Blank string/template/comment bytes while preserving offsets and newlines.
 * The const-provenance pass must see code only: another gate's string fixture
 * (`'const BUDGET_LIMIT_MS = 1200; expect(x).toBeLessThanOrEqual(...)'`) is not
 * a real hardcoded ceiling. Prose patterns above still scan raw text on purpose.
 */
function maskStringsAndComments(source: string): string {
  const chars = source.split('');
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) {
      const ch = chars[i];
      if (ch !== '\n' && ch !== '\r') chars[i] = ' ';
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    const next = source.charAt(i + 1);
    if (ch === '/' && next === '/') {
      let j = i;
      while (j < source.length && source.charAt(j) !== '\n') j += 1;
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < source.length && !(source.charAt(j) === '*' && source.charAt(j + 1) === '/')) j += 1;
      j = Math.min(source.length, j + 2);
      blank(i, j);
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < source.length) {
        if (source.charAt(j) === '\\') {
          j += 2;
          continue;
        }
        if (source.charAt(j) === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return chars.join('');
}

const NUMERIC_LITERAL = String.raw`[+-]?(?:\d[\d_]*(?:\.\d+)?|\.\d+)`;

/** Local constants that name a LOC ceiling, whatever the separator spelling. */
const LOCAL_CEILING_CONST_RE = new RegExp(
  String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(${NUMERIC_LITERAL})\s*;`,
  'g',
);
const CEILING_NAME_RE = /(?:LOC|CEIL|CEILING|CAP|LIMIT)/i;

/** `x <= CEILING` / `toBeLessThanOrEqual(CEILING)` for a locally-declared ceiling. */
const ceilingUseRe = (name: string): RegExp =>
  new RegExp(String.raw`(?:<=|toBeLessThanOrEqual\s*\(\s*)${name.replace(/\$/g, '\\$')}\b`);

describe('LOC budget single source (Curia rule 1)', () => {
  it('no eval/example hardcodes a core-LOC ceiling comparison', () => {
    const violations: string[] = [];
    let scannedFiles = 0;

    for (const rootName of SCAN_ROOTS) {
      for (const absFile of collectTextFiles(join(REPO_ROOT, rootName))) {
        scannedFiles += 1;
        const rel = relative(REPO_ROOT, absFile);
        if (ALLOWED_SOURCES.has(rel)) continue;

        const text = readFileSync(absFile, 'utf8');
        const lines = text.split(/\r?\n/);
        lines.forEach((line, index) => {
          for (const { name, pattern } of HARDCODED_CEILING_PATTERNS) {
            if (pattern.test(line)) {
              violations.push(`${rel}:${index + 1}: ${name} -> ${line.trim()}`);
            }
          }
        });

        // A ceiling hoisted into a local constant escapes the literal patterns; resolve
        // one hop of numeric-const provenance so `const X_LIMIT = 7450` is still caught.
        // Code only: string fixtures that quote such a line are not real ceilings.
        const code = maskStringsAndComments(text);
        const codeLines = code.split(/\r?\n/);
        const localCeilings: string[] = [];
        for (const match of code.matchAll(LOCAL_CEILING_CONST_RE)) {
          if (CEILING_NAME_RE.test(match[1]!)) localCeilings.push(match[1]!);
        }
        for (const name of [...new Set(localCeilings)]) {
          const use = ceilingUseRe(name);
          codeLines.forEach((line, index) => {
            if (use.test(line)) {
              violations.push(`${rel}:${index + 1}: <= local ceiling constant ${name} -> ${lines[index]?.trim() ?? ''}`);
            }
          });
        }
      }
    }

    // Explicit non-empty floor: an empty scan set (misconfigured SCAN_ROOTS or
    // every root resolving to nothing) would make the loop above assert nothing
    // and pass vacuously.
    expect(
      scannedFiles,
      'LOC guard scanned no files: SCAN_ROOTS is empty or resolved to nothing, so this gate would pass vacuously',
    ).toBeGreaterThan(0);
    expect(
      violations,
      `Hardcoded LOC ceilings found; import CORE_LOC_CEIL from evals/helpers/loc-budget.ts instead:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('describeLocBudget reports both the measured value and the single ceiling', () => {
    const message = describeLocBudget(420, MAX_STATEMENTS_PER_FILE);
    expect(message).toContain('420');
    expect(message).toContain(String(MAX_STATEMENTS_PER_FILE));
  });
});
