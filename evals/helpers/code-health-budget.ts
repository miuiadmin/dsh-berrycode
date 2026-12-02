/**
 * Single source of truth for BerryCode 2.0 4D AST code-health gates (V2-R11 / V2-R17).
 *
 * Replaces the compressed physical-line ceiling (which incentivized 3,000-char single-line
 * minification) with format-independent AST scale/complexity + anti-minification readability
 * thresholds, ratcheted against `code-health-baseline.json` during M4–M6 and enforced at
 * zero-exemption strictness once legacy files are formatted in M7.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

export const MAX_LINE_WIDTH = 160;
export const MAX_STATEMENTS_PER_FILE = 600;
export const MAX_FUNCTION_COMPLEXITY = 20;
export const MAX_FUNCTION_STATEMENTS = 120;

export const CORE_LOC_PACKAGES = [
  'core/src',
  'engines/src',
  'dsh-host/src',
  'dsh-host/src/bridges',
  'client/src',
  'cli/src',
] as const;

export const CODE_HEALTH_BASELINE_PATH = resolve(import.meta.dirname, 'code-health-baseline.json');

export interface FileHealthMetrics {
  readonly overWidthLines: number;
  readonly multiStmtLines: number;
  readonly statements: number;
  readonly overComplexFns: number;
  readonly maxLineWidth: number;
  readonly maxFnComplexity: number;
  readonly maxFnStatements: number;
}

export type CodeHealthBaseline = Readonly<Record<string, Pick<
  FileHealthMetrics,
  'overWidthLines' | 'multiStmtLines' | 'statements' | 'overComplexFns'
>>>;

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

export function loadCodeHealthBaseline(baselinePath = CODE_HEALTH_BASELINE_PATH): CodeHealthBaseline | null {
  if (!existsSync(baselinePath)) return null;
  return JSON.parse(readFileSync(baselinePath, 'utf8')) as CodeHealthBaseline;
}

export function listCoreSourceFiles(repoRoot = REPO_ROOT): string[] {
  const files: string[] = [];
  for (const relDir of CORE_LOC_PACKAGES) {
    const absDir = join(repoRoot, 'packages', relDir);
    if (!existsSync(absDir)) continue;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      files.push(join(absDir, entry.name));
    }
  }
  return files.sort();
}

/**
 * V2-R11 dimension 2: shipped bundle byte caps, measured after `pnpm run build`.
 * Ceilings = measured size + ~12% headroom, rounded up. Raising a ceiling is a reviewed decision:
 * re-measure, update the size/date comment, and keep the headroom modest.
 */
export const BUNDLE_BYTE_CEILINGS = [
  // dsh-host plugin entry (server side). Measured 825,854 B on 2026-12-02.
  { label: 'dsh-host index.js', relPath: 'packages/dsh-host/lib/index.js', maxBytes: 920_000 },
  // dsh-host web client bundle. Measured 8,178 B on 2026-12-02.
  { label: 'dsh-host client.js', relPath: 'packages/dsh-host/lib/client.js', maxBytes: 9_200 },
  // CLI entry chunk. Measured 23,492 B on 2026-12-02.
  { label: 'cli bin.js', relPath: 'packages/cli/lib/bin.js', maxBytes: 26_500 },
] as const;

/** All `*.js` in the code-split CLI lib/ (bin.js + hashed chunks). Measured 467,629 B on 2026-12-02. */
export const CLI_LIB_TOTAL_JS_MAX_BYTES = 520_000;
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

export function evaluateCoreCodeHealth(
  repoRoot = REPO_ROOT,
  baseline: CodeHealthBaseline | null = loadCodeHealthBaseline(),
): CoreCodeHealthReport {
  const files = listCoreSourceFiles(repoRoot);
  const byFile: Record<string, FileHealthMetrics> = {};
  const violations: CodeHealthViolation[] = [];

  for (const absPath of files) {
    const rel = relative(repoRoot, absPath).replace(/\\/g, '/');
    const metrics = measureSourceHealth(readFileSync(absPath, 'utf8'), rel);
    byFile[rel] = metrics;

    const base = baseline?.[rel];
    const widthCeil = base?.overWidthLines ?? 0;
    const multiCeil = base?.multiStmtLines ?? 0;
    const stmtCeil = Math.max(MAX_STATEMENTS_PER_FILE, base?.statements ?? MAX_STATEMENTS_PER_FILE);
    const complexCeil = base?.overComplexFns ?? 0;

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
    baselineActive: baseline !== null,
    byFile,
    violations,
  };
}
