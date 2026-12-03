/**
 * Single source of truth for BerryCode 2.0 4D AST code-health gates (V2-R11 / V2-R17).
 *
 * Replaces the compressed physical-line ceiling (which incentivized 3,000-char single-line
 * minification) with format-independent AST scale/complexity + anti-minification readability
 * thresholds. Since M7 the gate is enforced at zero-exemption strictness: the M4–M6 ratchet
 * baseline (`code-health-baseline.json`) was deleted together with its loader, every file under
 * the scanned `src/` trees (recursively) is held to the same constants, and
 * `release-gate-integrity.test.ts` asserts `baselineActive === false` so it cannot come back.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

export const MAX_LINE_WIDTH = 160;
export const MAX_STATEMENTS_PER_FILE = 600;
export const MAX_FUNCTION_COMPLEXITY = 20;
export const MAX_FUNCTION_STATEMENTS = 120;

/** `packages/<pkg>/src` trees covered by the LOC count and the code-health gate (scanned recursively). */
export const CORE_LOC_PACKAGES = [
  'core/src',
  'engines/src',
  'dsh-host/src',
  'client/src',
  'cli/src',
] as const;

/** Directory names never descended into: test/fixture trees and build output are not shipped production source. */
export const CODE_HEALTH_EXCLUDED_DIRS = ['node_modules', 'dist', 'lib', 'tests', 'test', '__tests__', 'fixtures', '__fixtures__'] as const;

export interface FileHealthMetrics {
  readonly overWidthLines: number;
  readonly multiStmtLines: number;
  readonly statements: number;
  readonly overComplexFns: number;
  readonly maxLineWidth: number;
  readonly maxFnComplexity: number;
  readonly maxFnStatements: number;
}

export interface CodeHealthViolation {
  readonly file: string;
  readonly metric: keyof Pick<FileHealthMetrics, 'overWidthLines' | 'multiStmtLines' | 'statements' | 'overComplexFns'>;
  readonly actual: number;
  readonly ceiling: number;
  readonly detail: string;
}

export interface CoreCodeHealthReport {
  readonly filesScanned: number;
  readonly baselineActive: boolean;
  readonly byFile: Readonly<Record<string, FileHealthMetrics>>;
  readonly violations: readonly CodeHealthViolation[];
}

export function countPhysicalLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function isExcludedDir(name: string): boolean {
  return (CODE_HEALTH_EXCLUDED_DIRS as readonly string[]).includes(name);
}

/** Recursive `.ts` walk (skipping `CODE_HEALTH_EXCLUDED_DIRS`): a nested directory cannot escape the gate. */
function collectSourceFiles(absDir: string): string[] {
  if (!existsSync(absDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!isExcludedDir(entry.name)) out.push(...collectSourceFiles(join(absDir, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(join(absDir, entry.name));
    }
  }
  return out;
}

export function countCoreLoc(): { total: number; byPackage: Record<string, number> } {
  const byPackage: Record<string, number> = {};
  let total = 0;

  for (const relDir of CORE_LOC_PACKAGES) {
    const packageName = relDir.slice(0, relDir.indexOf('/'));
    let packageLoc = 0;

    for (const absPath of collectSourceFiles(join(REPO_ROOT, 'packages', relDir))) {
      packageLoc += countPhysicalLines(readFileSync(absPath, 'utf8'));
    }

    byPackage[packageName] = (byPackage[packageName] ?? 0) + packageLoc;
    total += packageLoc;
  }

  return { total, byPackage };
}

export function describeLocBudget(actual: number, ceiling: number, label = 'code-health budget'): string {
  const delta = ceiling - actual;
  const verdict = delta >= 0 ? `${delta} under` : `${-delta} over`;
  return `${label}: actual ${actual}, ceiling ${ceiling} (${verdict})`;
}

/**
 * Exempt lines whose excess width comes from a URL or a single long string/template/regex literal
 * (such as an embedded prompt template or regex pattern) rather than minified multi-statement code.
 */
function isWidthExemptLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return true;
  if (/https?:\/\/\S{40,}/.test(trimmed)) return true;
  const longLiteralRe = /(['"`])(?:\\.|(?!\1).){80,}\1|\/(?:\\.|[^/\\\r\n]){80,}\/[a-z]*/;
  if (longLiteralRe.test(trimmed)) {
    const stripped = trimmed.replace(longLiteralRe, '""');
    if (stripped.length <= MAX_LINE_WIDTH) return true;
  }
  return false;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclarationBase {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function measureFunctionMetrics(fn: ts.FunctionLikeDeclarationBase): { complexity: number; statements: number } {
  let complexity = 1;
  let statements = 0;

  const visit = (node: ts.Node): void => {
    if (node !== fn && isFunctionLike(node)) return;
    if (ts.isStatement(node) && !ts.isBlock(node) && !ts.isEmptyStatement(node)) {
      statements += 1;
    }
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node)
    ) {
      complexity += 1;
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      complexity += 1;
    }
    ts.forEachChild(node, visit);
  };

  if (fn.body) visit(fn.body);
  return { complexity, statements };
}

export function measureSourceHealth(sourceText: string, fileName: string): FileHealthMetrics {
  const lines = sourceText.length === 0 ? [] : sourceText.replace(/\r?\n$/, '').split(/\r?\n/);
  let overWidthLines = 0;
  let maxLineWidth = 0;

  for (const line of lines) {
    if (line.length > maxLineWidth) maxLineWidth = line.length;
    if (line.length > MAX_LINE_WIDTH && !isWidthExemptLine(line)) {
      overWidthLines += 1;
    }
  }

  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let statements = 0;
  let overComplexFns = 0;
  let maxFnComplexity = 0;
  let maxFnStatements = 0;
  const multiStmtLineSet = new Set<number>();

  const checkSiblingStatements = (stmts: readonly ts.Statement[]): void => {
    const counts = new Map<number, number>();
    for (const stmt of stmts) {
      if (ts.isEmptyStatement(stmt)) continue;
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const next = (counts.get(line) ?? 0) + 1;
      counts.set(line, next);
      if (next >= 2) multiStmtLineSet.add(line);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isSourceFile(node)) {
      checkSiblingStatements(node.statements);
    } else if (ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      checkSiblingStatements(node.statements);
    }

    if (ts.isStatement(node) && !ts.isBlock(node) && !ts.isEmptyStatement(node)) {
      statements += 1;
    }

    if (isFunctionLike(node) && node.body) {
      const m = measureFunctionMetrics(node);
      if (m.complexity > maxFnComplexity) maxFnComplexity = m.complexity;
      if (m.statements > maxFnStatements) maxFnStatements = m.statements;
      if (m.complexity > MAX_FUNCTION_COMPLEXITY || m.statements > MAX_FUNCTION_STATEMENTS) {
        overComplexFns += 1;
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return {
    overWidthLines,
    multiStmtLines: multiStmtLineSet.size,
    statements,
    overComplexFns,
    maxLineWidth,
    maxFnComplexity,
    maxFnStatements,
  };
}

/** Every production `.ts` file under `CORE_LOC_PACKAGES` (recursive, exclusions applied), repo-relative sorted. */
export function listCoreSourceFiles(repoRoot = REPO_ROOT): string[] {
  const files: string[] = [];
  for (const relDir of CORE_LOC_PACKAGES) {
    files.push(...collectSourceFiles(join(repoRoot, 'packages', relDir)));
  }
  return files
    .map((absPath) => relative(repoRoot, absPath).replace(/\\/g, '/'))
    .sort()
    .map((rel) => join(repoRoot, rel));
}

/**
 * V2-R11 dimension 2: shipped bundle byte caps, measured after `pnpm run build`.
 * Ceilings = measured size + ~12% headroom, rounded up. Raising a ceiling is a reviewed decision:
 * re-measure, update the size/date comment, and keep the headroom modest.
 */
export const BUNDLE_BYTE_CEILINGS = [
  // dsh-host plugin entry (server side). Measured 825,854 B on 2026-12-02; 926,851 B on 2026-12-03 (R3/R4 -> 1_000_000);
  // re-measured 1,010,665 B on 2026-12-03 after R9 P0/P1 fixes (lifecycle/HMR/R1, notes 2026-12-03-v2-r9-*), ceiling reviewed
  // and raised 1_000_000 -> 1_080_000 (~6.9% headroom; below the 12% convention).
  { label: 'dsh-host index.js', relPath: 'packages/dsh-host/lib/index.js', maxBytes: 1_080_000 },
  // dsh-host web client bundle. Measured 8,178 B on 2026-12-02.
  { label: 'dsh-host client.js', relPath: 'packages/dsh-host/lib/client.js', maxBytes: 9_200 },
  // CLI entry chunk. Measured 23,492 B on 2026-12-02.
  { label: 'cli bin.js', relPath: 'packages/cli/lib/bin.js', maxBytes: 26_500 },
] as const;

/**
 * All `*.js` in the code-split CLI lib/ (bin.js + hashed chunks). Measured 467,629 B on 2026-12-02; re-measured 525,574 B on
 * 2026-12-03 after `rollback --reanchor` and the open-time consistency/anchor checks; ceiling reviewed and raised 520_000 -> 560_000, then
 * 564,604 B on 2026-12-03 after R7 (560_000 -> 580_000), then 593,622 B on 2026-12-03 after R10/R11 judge/closure/coverage/diff-guard/
 * arch-fitness/git-rollback fixes without local-var minification (note 2026-12-03-v2-r11-release-closeout.md); raised 580_000 -> 640_000.
 */
export const CLI_LIB_TOTAL_JS_MAX_BYTES = 640_000;
export const CLI_LIB_DIR = 'packages/cli/lib';

export interface BundleSizeEntry {
  readonly label: string;
  readonly relPath: string;
  readonly actualBytes: number | null;
  readonly maxBytes: number;
}

export interface BundleSizeReport {
  readonly entries: readonly BundleSizeEntry[];
  readonly violations: readonly string[];
}

export interface BundleCeiling {
  readonly label: string;
  readonly relPath: string;
  readonly maxBytes: number;
}

function measureCliLibTotal(repoRoot: string): number | null {
  const absDir = join(repoRoot, CLI_LIB_DIR);
  if (!existsSync(absDir)) return null;
  const jsFiles = readdirSync(absDir).filter((name) => name.endsWith('.js'));
  if (jsFiles.length === 0) return null;
  return jsFiles.reduce((sum, name) => sum + statSync(join(absDir, name)).size, 0);
}

/** Missing bundles are violations (never skipped): the gate is meaningless without a build. */
export function evaluateBundleSizes(
  repoRoot = REPO_ROOT,
  ceilings: readonly BundleCeiling[] = BUNDLE_BYTE_CEILINGS,
  cliTotalMax = CLI_LIB_TOTAL_JS_MAX_BYTES,
): BundleSizeReport {
  const entries: BundleSizeEntry[] = ceilings.map((c) => {
    const abs = join(repoRoot, c.relPath);
    const actualBytes = existsSync(abs) ? statSync(abs).size : null;
    return { label: c.label, relPath: c.relPath, actualBytes, maxBytes: c.maxBytes };
  });
  entries.push({
    label: 'cli lib total *.js',
    relPath: `${CLI_LIB_DIR}/*.js`,
    actualBytes: measureCliLibTotal(repoRoot),
    maxBytes: cliTotalMax,
  });
  const violations: string[] = [];
  for (const e of entries) {
    if (e.actualBytes === null) {
      violations.push(`${e.label}: missing ${e.relPath} (run \`pnpm run build\` first)`);
    } else if (e.actualBytes > e.maxBytes) {
      violations.push(`${e.label}: ${e.actualBytes} B > ceiling ${e.maxBytes} B (${e.relPath})`);
    }
  }
  return { entries, violations };
}

/** Zero-exemption ceilings: over-width and multi-statement lines must be 0; the rest are the module constants. */
export const CODE_HEALTH_CEILINGS = {
  overWidthLines: 0,
  multiStmtLines: 0,
  statements: MAX_STATEMENTS_PER_FILE,
  overComplexFns: 0,
} as const satisfies Record<keyof Pick<FileHealthMetrics, 'overWidthLines' | 'multiStmtLines' | 'statements' | 'overComplexFns'>, number>;

/**
 * Zero-exemption evaluation of every file under `CORE_LOC_PACKAGES` against `CODE_HEALTH_CEILINGS`.
 * `baselineActive` is always `false`: the M4–M6 ratchet baseline was removed in M7 and
 * `release-gate-integrity.test.ts` pins this so no per-file exemption can be reintroduced.
 */
export function evaluateCoreCodeHealth(repoRoot = REPO_ROOT): CoreCodeHealthReport {
  const files = listCoreSourceFiles(repoRoot);
  const byFile: Record<string, FileHealthMetrics> = {};
  const violations: CodeHealthViolation[] = [];

  for (const absPath of files) {
    const rel = relative(repoRoot, absPath).replace(/\\/g, '/');
    const metrics = measureSourceHealth(readFileSync(absPath, 'utf8'), rel);
    byFile[rel] = metrics;

    const widthCeil = CODE_HEALTH_CEILINGS.overWidthLines;
    const multiCeil = CODE_HEALTH_CEILINGS.multiStmtLines;
    const stmtCeil = CODE_HEALTH_CEILINGS.statements;
    const complexCeil = CODE_HEALTH_CEILINGS.overComplexFns;

    if (metrics.overWidthLines > widthCeil) {
      violations.push({
        file: rel,
        metric: 'overWidthLines',
        actual: metrics.overWidthLines,
        ceiling: widthCeil,
        detail: `${rel}: overWidthLines=${metrics.overWidthLines} > ceiling ${widthCeil} (maxLineWidth=${metrics.maxLineWidth})`,
      });
    }
    if (metrics.multiStmtLines > multiCeil) {
      violations.push({
        file: rel,
        metric: 'multiStmtLines',
        actual: metrics.multiStmtLines,
        ceiling: multiCeil,
        detail: `${rel}: multiStmtLines=${metrics.multiStmtLines} > ceiling ${multiCeil}`,
      });
    }
    if (metrics.statements > stmtCeil) {
      violations.push({
        file: rel,
        metric: 'statements',
        actual: metrics.statements,
        ceiling: stmtCeil,
        detail: `${rel}: statements=${metrics.statements} > ceiling ${stmtCeil}`,
      });
    }
    if (metrics.overComplexFns > complexCeil) {
      violations.push({
        file: rel,
        metric: 'overComplexFns',
        actual: metrics.overComplexFns,
        ceiling: complexCeil,
        detail: `${rel}: overComplexFns=${metrics.overComplexFns} > ceiling ${complexCeil} (maxCC=${metrics.maxFnComplexity}, maxStmts=${metrics.maxFnStatements})`,
      });
    }
  }

  return {
    filesScanned: files.length,
    baselineActive: false,
    byFile,
    violations,
  };
}
