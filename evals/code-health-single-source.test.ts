/**
 * Static guard for Curia rule 1: the 4D code-health ceilings must be consumed from
 * `evals/helpers/code-health-budget.ts` (`MAX_LINE_WIDTH`, `MAX_STATEMENTS_PER_FILE`,
 * `MAX_FUNCTION_COMPLEXITY`, `MAX_FUNCTION_STATEMENTS`, `CODE_HEALTH_CEILINGS`), never
 * hand-copied into an eval or an example.
 *
 * Source-only (no builds, no child processes); stays well under 1s. Each pattern carries an
 * in-memory negative fixture so the gate cannot pass vacuously after a regex edit.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CODE_HEALTH_CEILINGS,
  CODE_HEALTH_EXCLUDED_DIRS,
  MAX_FUNCTION_COMPLEXITY,
  MAX_FUNCTION_STATEMENTS,
  MAX_LINE_WIDTH,
  MAX_STATEMENTS_PER_FILE,
  describeLocBudget,
  listCoreSourceFiles,
} from './helpers/code-health-budget.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SINGLE_SOURCE = 'evals/helpers/code-health-budget.ts';

const SCAN_ROOTS = ['evals', 'examples'] as const;
/** Code only: prose may legitimately state the thresholds; a second copy of the *gate* may not exist. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/i;

const NUM = String.raw`[+-]?(?:\d[\d_]*(?:\.\d+)?|\.\d+)`;
interface CeilingPattern {
  readonly name: string;
  readonly pattern: RegExp;
}

/** Names that clearly denote one of the code-health ceilings. */
const CEILING_NAME_RE = /MAX_(?:LINE_WIDTH|STATEMENTS_PER_FILE|FUNCTION_COMPLEXITY|FUNCTION_STATEMENTS)|(?:LINE|FN|FUNC|FUNCTION)_(?:WIDTH|COMPLEXITY|CC|STMTS?|STATEMENTS?)(?:_MAX|_CEIL(?:ING)?|_LIMIT)?|STATEMENTS?_PER_FILE/i;

const HARDCODED_CEILING_PATTERNS: readonly CeilingPattern[] = [
  {
    name: 're-declared ceiling constant (const MAX_LINE_WIDTH = 160, …)',
    pattern: new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*${NUM}\s*;`, 'g'),
  },
];

const FROZEN_CEILINGS: Readonly<Record<string, readonly number[]>> = {
  width: [MAX_LINE_WIDTH],
  statements: [MAX_STATEMENTS_PER_FILE],
  complexity: [MAX_FUNCTION_COMPLEXITY],
  functionStatements: [MAX_FUNCTION_STATEMENTS],
};

function isCeilingValue(n: number): boolean {
  return Object.values(FROZEN_CEILINGS).some((values) => values.includes(n));
}

/** `x <= 160` / `toBeLessThanOrEqual(160)` / `> 160` where the same line talks about width/statements/complexity. */
const DIRECT_COMPARISON_RE = new RegExp(
  String.raw`(?:<=|>=|===|==|!==|>|<|toBeLessThan(?:OrEqual)?\s*\(\s*|toBeGreaterThan(?:OrEqual)?\s*\(\s*)\s*${NUM}\b`,
  'g',
);
const CONTEXT_RE = /line(?:Width|_width|\.length)|overWidth|statements|stmts|complexity|maxCC|fnStmts|MAX_(?:LINE|STATEMENTS|FUNCTION)|CODE_HEALTH/i;

interface Hit {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
}

/** Pure detector shared by the repo scan and the negative fixtures. */
/** Blank comment bytes while preserving lines, so prose in a comment is not mistaken for a comparison. */
function maskComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:`\\])\/\/[^\n]*/g, (_m, p) => `${p}`);
}

function findHardcodedCeilings(rel: string, text: string): Hit[] {
  if (rel === SINGLE_SOURCE) return [];
  const hits: Hit[] = [];
  const lines = maskComments(text).split(/\r?\n/);
  const declaredCeilings = new Map<string, number>();

  lines.forEach((line, index) => {
    const decl = HARDCODED_CEILING_PATTERNS[0]!.pattern;
    decl.lastIndex = 0;
    for (const m of line.matchAll(decl)) {
      const name = m[1]!;
      const value = Number(m[0]!.slice(m[0]!.indexOf('=') + 1).replace(/;.*$/, '').replace(/[_]/g, ''));
      if (CEILING_NAME_RE.test(name) && isCeilingValue(value)) {
        declaredCeilings.set(name, value);
        hits.push({ file: rel, line: index + 1, reason: `re-declared code-health ceiling ${name} = ${value}` });
      }
    }

    if (CONTEXT_RE.test(line) && DIRECT_COMPARISON_RE.test(line)) {
      DIRECT_COMPARISON_RE.lastIndex = 0;
      for (const m of line.matchAll(DIRECT_COMPARISON_RE)) {
        const value = Number(m[0]!.replace(/^[^\d+\-.]*/, '').replace(/_/g, ''));
        if (!isCeilingValue(value)) continue;
        // A comparison against the imported constant is the sanctioned form.
        if (/\b(?:MAX_LINE_WIDTH|MAX_STATEMENTS_PER_FILE|MAX_FUNCTION_COMPLEXITY|MAX_FUNCTION_STATEMENTS|CODE_HEALTH_CEILINGS)\b/.test(line)) continue;
        hits.push({ file: rel, line: index + 1, reason: `literal ceiling comparison -> ${line.trim()}` });
      }
    }
  });

  // One hop of provenance: `const WIDTH_LIMIT = 160` … later `if (w > WIDTH_LIMIT)`.
  for (const [name, value] of declaredCeilings) {
    const use = new RegExp(String.raw`(?:<=|>=|===|==|!==|>|<|toBeLessThan(?:OrEqual)?\s*\(\s*|toBeGreaterThan(?:OrEqual)?\s*\(\s*)\s*${name.replace(/\$/g, '\\$')}\b`);
    lines.forEach((line, index) => {
      if (new RegExp(String.raw`\b${name.replace(/\$/g, '\\$')}\s*(?::[^=;]+)?=`).test(line)) return;
      if (use.test(line)) hits.push({ file: rel, line: index + 1, reason: `<= local ceiling constant ${name} (= ${value}) -> ${line.trim()}` });
    });
  }
  return hits;
}

function collectCodeFiles(absDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if ((CODE_HEALTH_EXCLUDED_DIRS as readonly string[]).includes(entry.name)) continue;
    const fullPath = join(absDir, entry.name);
    if (entry.isDirectory()) results.push(...collectCodeFiles(fullPath));
    else if (entry.isFile() && CODE_FILE.test(entry.name)) results.push(fullPath);
  }
  return results.sort();
}

describe('Code-health ceilings single source (Curia rule 1)', () => {
  it('no eval/example re-declares or literally compares a code-health ceiling', () => {
    const hits: Hit[] = [];
    let scannedFiles = 0;
    for (const rootName of SCAN_ROOTS) {
      for (const absFile of collectCodeFiles(join(REPO_ROOT, rootName))) {
        scannedFiles += 1;
        const rel = relative(REPO_ROOT, absFile);
        hits.push(...findHardcodedCeilings(rel, readFileSync(absFile, 'utf8')));
      }
    }
    expect(scannedFiles, 'ceiling guard scanned no files: SCAN_ROOTS resolved to nothing').toBeGreaterThan(0);
    expect(hits.map((h) => `${h.file}:${h.line}: ${h.reason}`)).toEqual([]);
  });

  it('the detector is red on hand-copied ceilings and green on the imported constant', () => {
    const red = [
      findHardcodedCeilings('evals/x.test.ts', `it('w', () => { expect(line.length).toBeLessThanOrEqual(${MAX_LINE_WIDTH}); });\n`),
      findHardcodedCeilings('evals/x.test.ts', `if (fnComplexity > ${MAX_FUNCTION_COMPLEXITY}) throw new Error('cc');\n`),
      findHardcodedCeilings('evals/x.test.ts', `const MAX_LINE_WIDTH = ${MAX_LINE_WIDTH};\nexpect(line.length).toBeLessThan(MAX_LINE_WIDTH);\n`),
      findHardcodedCeilings('examples/run-x.mjs', `const STATEMENTS_PER_FILE = ${MAX_STATEMENTS_PER_FILE};\nif (count > STATEMENTS_PER_FILE) fail();\n`),
    ];
    for (const [i, h] of red.entries()) expect(h, `fixture ${i} must be flagged`).not.toEqual([]);

    const green = [
      findHardcodedCeilings('evals/x.test.ts', `expect(line.length).toBeLessThanOrEqual(MAX_LINE_WIDTH);\n`),
      findHardcodedCeilings('evals/x.test.ts', `const MAX_RETRIES = 3;\nif (n > MAX_RETRIES) fail();\n`),
      findHardcodedCeilings('evals/x.test.ts', `const MAX_LINE_WIDTH = 40;\nif (w > MAX_LINE_WIDTH) fail();\n`), // not a ceiling value
      findHardcodedCeilings(SINGLE_SOURCE, `export const MAX_LINE_WIDTH = ${MAX_LINE_WIDTH};\n`),
    ];
    for (const [i, h] of green.entries()) expect(h, `fixture ${i} must be clean`).toEqual([]);
  });

  it('the frozen ceilings are the documented v2.0.0 values and the gate is zero-exemption', () => {
    expect({ MAX_LINE_WIDTH, MAX_STATEMENTS_PER_FILE, MAX_FUNCTION_COMPLEXITY, MAX_FUNCTION_STATEMENTS }).toEqual({
      MAX_LINE_WIDTH: 160,
      MAX_STATEMENTS_PER_FILE: 600,
      MAX_FUNCTION_COMPLEXITY: 20,
      MAX_FUNCTION_STATEMENTS: 120,
    });
    expect(CODE_HEALTH_CEILINGS).toEqual({
      overWidthLines: 0,
      multiStmtLines: 0,
      statements: MAX_STATEMENTS_PER_FILE,
      overComplexFns: 0,
    });
  });

  it('the scan is recursive: a nested source directory cannot escape the gate', () => {
    const files = listCoreSourceFiles(REPO_ROOT).map((p) => relative(REPO_ROOT, p));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => f.startsWith('packages/dsh-host/src/bridges/')).length).toBeGreaterThan(0);
    expect(files.filter((f) => /\/(?:tests?|__tests__|fixtures)\//.test(f))).toEqual([]);
  });

  it('describeLocBudget reports both the measured value and the single ceiling', () => {
    const message = describeLocBudget(420, MAX_STATEMENTS_PER_FILE);
    expect(message).toContain('420');
    expect(message).toContain(String(MAX_STATEMENTS_PER_FILE));
  });
});
