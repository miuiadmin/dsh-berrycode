/**
 * V2-R11 static source guards: (1) no package outside @berrycode/core spells the 1,536 / 2,200 byte budgets as a
 * numeric literal; (2) packages/cli has zero static `node:sqlite` imports (dynamic `import()` only), and the built
 * `packages/cli/lib/bin.js` references it exclusively through dynamic `import(`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PACKAGES = ['cli', 'client', 'core', 'dsh-host', 'engines'] as const;
const SHARED_BUDGETS = new Set([1536, 2200]);
const SQLITE_SPECIFIERS = new Set(['node:sqlite', 'sqlite']);

function listFiles(dir: string, exts: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : listFiles(full, exts);
    return exts.some((x) => e.name.endsWith(x)) ? [full] : [];
  });
}

const rel = (abs: string): string => relative(REPO_ROOT, abs).split('\\').join('/');

/** Numeric literal tokens (comments excluded) whose value is one of the shared byte budgets. */
function findSharedBudgetLiterals(sourceText: string, fileName: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ true, ts.LanguageVariant.Standard, sourceText);
  const found: string[] = [];
  const lineAt = (pos: number): number => sourceText.slice(0, pos).split('\n').length;
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok !== ts.SyntaxKind.NumericLiteral) continue;
    const value = Number(scanner.getTokenValue());
    if (SHARED_BUDGETS.has(value)) found.push(`${fileName}:${lineAt(scanner.getTokenPos())} ${scanner.getTokenText()}`);
  }
  return found;
}

describe('V2-R11 byte budgets are spelled once, in @berrycode/core', () => {
  const files = PACKAGES.flatMap((p) => listFiles(join(REPO_ROOT, 'packages', p, 'src'), ['.ts']));

  it('finds the packages (sanity) and the scanner sees numeric literals but not comments', () => {
    expect(files.length).toBeGreaterThan(20);
    const fixture = 'const a = 1536;\n// 2200 in a comment\nconst b = 1_536;\nconst c = 2200.5;\nconst d = 22000;\nconst e = 0x601; /* 1536 */';
    expect(findSharedBudgetLiterals(fixture, 'fixture.ts')).toEqual(['fixture.ts:1 1536', 'fixture.ts:3 1_536']);
  });

  it('no 1536 / 2200 numeric literal remains in packages/*/src outside packages/core/src/budgets.ts', () => {
    const offenders = files
      .filter((f) => !rel(f).endsWith('packages/core/src/budgets.ts'))
      .flatMap((f) => findSharedBudgetLiterals(readFileSync(f, 'utf8'), rel(f)));
    expect(offenders).toEqual([]);
  });

  it('packages/core/src/budgets.ts is the only place, and it defines exactly those two numbers', () => {
    const budgets = join(REPO_ROOT, 'packages', 'core', 'src', 'budgets.ts');
    expect(existsSync(budgets)).toBe(true);
    expect(findSharedBudgetLiterals(readFileSync(budgets, 'utf8'), 'budgets.ts').map((s) => s.split(' ')[1]).sort()).toEqual(['1536', '2200']);
    const coreIndex = readFileSync(join(REPO_ROOT, 'packages', 'core', 'src', 'index.ts'), 'utf8');
    expect(coreIndex).toMatch(/export \* from '\.\/budgets\.js';/);
  });
});

interface SqliteReference {
  readonly kind: 'static' | 'dynamic';
  readonly detail: string;
}

/** AST-level classification of every `node:sqlite` reference: static (import/export/require) vs dynamic `import()`. */
function classifySqliteReferences(sourceText: string, fileName: string): SqliteReference[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : fileName.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, kind);
  const refs: SqliteReference[] = [];
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isRequireIdentifier = (e: ts.LeftHandSideExpression): boolean => ts.isIdentifier(e) && e.text === 'require';
  const isRequireResolve = (e: ts.LeftHandSideExpression): boolean =>
    ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'require' && e.name.text === 'resolve';
  const isRequire = (e: ts.LeftHandSideExpression): boolean => isRequireIdentifier(e) || isRequireResolve(e);
  const add = (node: ts.Node, k: SqliteReference['kind'], what: string, spec: string): void => {
    if (SQLITE_SPECIFIERS.has(spec)) refs.push({ kind: k, detail: `${what}(${spec}) at line ${lineOf(node)}` });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) add(node, 'static', 'import', node.moduleSpecifier.text);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      add(node, 'static', 'export-from', node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = node.moduleReference.expression;
      if (spec && ts.isStringLiteralLike(spec)) add(node, 'static', 'import-equals', spec.text);
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, 'dynamic', 'import()', arg.text);
        else if (isRequire(node.expression)) add(node, 'static', 'require', arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

/**
 * Raw-text check for the built bundle: every quoted module specifier `"node:sqlite"` must be the operand of a
 * dynamic `import(`. Prose such as "Migrate requires node:sqlite support" is not a quoted specifier and is ignored.
 */
function rawNonDynamicSqliteRefs(sourceText: string): string[] {
  const bad: string[] = [];
  for (const m of sourceText.matchAll(/(['"])node:sqlite\1/g)) {
    const before = sourceText.slice(Math.max(0, m.index! - 24), m.index!);
    if (!/\bimport\s*\(\s*$/.test(before)) bad.push(`line ${sourceText.slice(0, m.index!).split('\n').length}: …${before}${m[0]}`);
  }
  return bad;
}

describe('V2-R11 CLI: zero static node:sqlite', () => {
  const cliSrc = listFiles(join(REPO_ROOT, 'packages', 'cli', 'src'), ['.ts', '.tsx', '.mts', '.js', '.mjs']);
  const binJs = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');

  it('the classifier distinguishes static forms from dynamic import()', () => {
    const fixture = [
      "import { DatabaseSync } from 'node:sqlite';",
      "import type { StatementSync } from 'node:sqlite';",
      "export * from 'node:sqlite';",
      "import sqlite = require('node:sqlite');",
      "const sqlite = require('node:sqlite');",
      "const x: typeof import('node:sqlite') = await import('node:sqlite');",
      "const y = await import(/* webpackChunkName: 's' */ 'node:sqlite');",
      "import { readFileSync } from 'node:fs';",
    ].join('\n');
    const kinds = classifySqliteReferences(fixture, 'fixture.ts').map((r) => r.kind);
    expect(kinds).toEqual(['static', 'static', 'static', 'static', 'static', 'dynamic', 'dynamic']);
    expect(rawNonDynamicSqliteRefs("const a = await import('node:sqlite');\nconst t = typeof import(\"node:sqlite\");")).toEqual([]);
    expect(rawNonDynamicSqliteRefs('return fail("Migrate requires node:sqlite support");')).toEqual([]);
    expect(rawNonDynamicSqliteRefs("import { DatabaseSync } from 'node:sqlite';")).toHaveLength(1);
    expect(rawNonDynamicSqliteRefs("const s = require('node:sqlite');")).toHaveLength(1);
    expect(rawNonDynamicSqliteRefs("import sqlite from 'node:sqlite';")).toHaveLength(1);
  });

  it('packages/cli/src/** has no static node:sqlite import / export / require (dynamic import() only)', () => {
    expect(cliSrc.length).toBeGreaterThanOrEqual(2);
    const offenders = cliSrc.flatMap((f) => classifySqliteReferences(readFileSync(f, 'utf8'), rel(f)).filter((r) => r.kind === 'static').map((r) => r.detail));
    expect(offenders).toEqual([]);
    const dynamicCount = cliSrc.flatMap((f) => classifySqliteReferences(readFileSync(f, 'utf8'), rel(f)).filter((r) => r.kind === 'dynamic')).length;
    expect(dynamicCount).toBeGreaterThanOrEqual(2);
    for (const f of cliSrc) {
      const text = readFileSync(f, 'utf8');
      expect(text, rel(f)).not.toMatch(/\bfrom\s*['"]node:sqlite['"]/);
      expect(text, rel(f)).not.toMatch(/\brequire\s*\(\s*['"]node:sqlite['"]\s*\)/);
      expect(text, rel(f)).not.toMatch(/^\s*import\s+['"]node:sqlite['"]/m);
    }
  });

  it('built packages/cli/lib/bin.js exists and references node:sqlite only via dynamic import(', () => {
    expect(existsSync(binJs), 'run `pnpm run build` first (CI builds before tests)').toBe(true);
    const bin = readFileSync(binJs, 'utf8');
    const refs = classifySqliteReferences(bin, 'bin.js');
    expect(refs.filter((r) => r.kind === 'static').map((r) => r.detail)).toEqual([]);
    expect(refs.filter((r) => r.kind === 'dynamic').length).toBeGreaterThanOrEqual(1);
    expect(rawNonDynamicSqliteRefs(bin)).toEqual([]);
  });
});
