/**
 * V2-R11 static source guards: (1) no package outside @berrycode/core spells any shared byte budget as a numeric
 * literal (1,536 / 2,200 / 1,200 — the last one is the shared-primitive reuse-catalog cap, V2-R11 gap); (2)
 * `REUSE_CATALOG_MAX_BYTES` has exactly one binding, in `packages/core/src/budgets.ts`, and `packages/engines` may
 * only import or re-export it; (3) packages/cli has zero static `node:sqlite` imports (dynamic `import()` only), and
 * the built `packages/cli/lib/bin.js` references it exclusively through dynamic `import(`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PACKAGES = ['cli', 'client', 'core', 'dsh-host', 'engines'] as const;
const SHARED_BUDGETS = new Set([1536, 2200, 1200]);
const REUSE_CATALOG_CONST = 'REUSE_CATALOG_MAX_BYTES';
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

/**
 * Every fresh binding site of `REUSE_CATALOG_MAX_BYTES`: a local declaration, a rename-less `import`, or an assignment.
 * Pure re-exports (`export { X }`, `export { X } from`, `export * from`) are NOT bindings — they only forward the
 * core value, and that is the one shape `packages/engines` is allowed to use.
 */
function findReuseCatalogBindings(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const found: string[] = [];
  const declares = (name: ts.BindingName): boolean => {
    if (ts.isIdentifier(name)) return name.text === REUSE_CATALOG_CONST;
    return name.elements.some((el) => !ts.isOmittedExpression(el) && declares(el.name));
  };
  const importsCap = (decl: ts.ImportDeclaration): boolean => {
    const bindings = decl.importClause?.namedBindings;
    return bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.some((el) => el.name.text === REUSE_CATALOG_CONST);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && declares(node.name)) {
      found.push(`${fileName}:${lineOf(node)} decl ${node.name.getText(sf)}`);
    } else if (ts.isImportDeclaration(node) && importsCap(node)) {
      found.push(`${fileName}:${lineOf(node)} import`);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === REUSE_CATALOG_CONST
    ) {
      found.push(`${fileName}:${lineOf(node)} assign`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** True when `symbol` is importable from `relFile` itself or re-exported by it (`export {X}`, `export {X} from`, `export *`). */
function exportsSymbol(sourceText: string, symbol: string): boolean {
  const sf = ts.createSourceFile('probe.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node: ts.Node): boolean => {
    if (ts.isExportDeclaration(node)) {
      if (!node.exportClause) return true;
      if (ts.isNamedExports(node.exportClause) && node.exportClause.elements.some((el) => el.name.text === symbol)) return true;
    }
    if (ts.isVariableStatement(node) && (node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === symbol)) return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(sf);
}

/**
 * Live-tree scan of `packages/engines/src`: every mention of the cap must be importable from that file — either bound by
 * an `import` (which only succeeds when engines' own barrel or @berrycode/core actually exports the name) or forwarded
 * by a re-export. An orphan mention (no import, no export) is reported with its line.
 */
function findOrphanReuseCatalogMentions(sourceText: string, fileName: string, extraExportsOk: boolean): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const bound = findReuseCatalogBindings(sourceText, fileName).some((site) => site.includes(' import ') || site.includes(' decl '));
  if (bound || (extraExportsOk && exportsSymbol(sourceText, REUSE_CATALOG_CONST))) return [];
  const found: string[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ true, ts.LanguageVariant.Standard, sourceText);
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.Identifier && scanner.getTokenText() === REUSE_CATALOG_CONST) {
      found.push(`${fileName}:${sourceText.slice(0, scanner.getTokenPos()).split('\n').length}`);
    }
  }
  return found;
}

const budgetsRel = 'packages/core/src/budgets.ts';

describe('V2-R11 byte budgets are spelled once, in @berrycode/core', () => {
  const files = PACKAGES.flatMap((p) => listFiles(join(REPO_ROOT, 'packages', p, 'src'), ['.ts']));

  it('finds the packages (sanity) and the scanner sees numeric literals but not comments', () => {
    expect(files.length).toBeGreaterThan(20);
    const fixture = [
      'const a = 1536;',
      '// 2200 in a comment',
      'const b = 1_536;',
      'const c = 2200.5;',
      'const d = 22000;',
      'const e = 0x601; /* 1536 */',
      'const f = 1200;',
      'const g = 1_200;',
    ].join('\n');
    expect(findSharedBudgetLiterals(fixture, 'fixture.ts')).toEqual([
      'fixture.ts:1 1536',
      'fixture.ts:3 1_536',
      'fixture.ts:7 1200',
      'fixture.ts:8 1_200',
    ]);
  });

  it('no 1536 / 2200 / 1200 numeric literal remains in packages/*/src outside packages/core/src/budgets.ts', () => {
    const offenders = files
      .filter((f) => !rel(f).endsWith(budgetsRel))
      .flatMap((f) => findSharedBudgetLiterals(readFileSync(f, 'utf8'), rel(f)));
    expect(offenders).toEqual([]);
  });

  it('packages/core/src/budgets.ts is the only place, and it defines exactly those three numbers', () => {
    const budgets = join(REPO_ROOT, budgetsRel);
    expect(existsSync(budgets)).toBe(true);
    expect(findSharedBudgetLiterals(readFileSync(budgets, 'utf8'), 'budgets.ts').map((s) => s.split(' ')[1]).sort()).toEqual([
      '1200',
      '1536',
      '2200',
    ]);
    const coreIndex = readFileSync(join(REPO_ROOT, 'packages', 'core', 'src', 'index.ts'), 'utf8');
    expect(coreIndex).toMatch(/export \* from '\.\/budgets\.js';/);
  });

  it('the shared-primitive cap is declared exactly once, in packages/core/src/budgets.ts', () => {
    const budgetsSrc = readFileSync(join(REPO_ROOT, budgetsRel), 'utf8');
    expect(findReuseCatalogBindings(budgetsSrc, budgetsRel)).toEqual([`${budgetsRel}:28 decl ${REUSE_CATALOG_CONST}`]);
    // Exactly one *definition* across all of packages/*/src: every other mention is a pure forward (import / re-export).
    const definitions = files.flatMap((f) => {
      const r = rel(f);
      return findReuseCatalogBindings(readFileSync(f, 'utf8'), r).filter((site) => site.includes(' decl ') || site.includes(' assign '));
    });
    expect(definitions).toEqual([`${budgetsRel}:28 decl ${REUSE_CATALOG_CONST}`]);
    const imports = files
      .flatMap((f) => findReuseCatalogBindings(readFileSync(f, 'utf8'), rel(f)))
      .filter((site) => /^\S+:\d+ import$/.test(site));
    expect(imports).toEqual(['packages/engines/src/context-prewarmer.ts:7 import']);
  });

  it('packages/engines only imports or re-exports the shared-primitive cap, never re-declares it (negative fixtures)', () => {
    expect(findReuseCatalogBindings(`export const ${REUSE_CATALOG_CONST} = 1200;`, 'bad.ts')).toEqual([`bad.ts:1 decl ${REUSE_CATALOG_CONST}`]);
    expect(findReuseCatalogBindings(`export const ${REUSE_CATALOG_CONST} = caps.reuse;`, 'bad.ts')).toEqual([
      `bad.ts:1 decl ${REUSE_CATALOG_CONST}`,
    ]);
    expect(findReuseCatalogBindings(`import { ${REUSE_CATALOG_CONST} } from '@berrycode/core';\nvoid ${REUSE_CATALOG_CONST};`, 'ok.ts')).toEqual([
      'ok.ts:1 import',
    ]);
    expect(findReuseCatalogBindings(`export { ${REUSE_CATALOG_CONST} } from '@berrycode/core';`, 'ok.ts')).toEqual([]);
    expect(findReuseCatalogBindings(`export * from './budgets.js';`, 'ok.ts')).toEqual([]);
    expect(findReuseCatalogBindings(`${REUSE_CATALOG_CONST} = 1200;`, 'bad.ts')).toEqual(['bad.ts:1 assign']);
    expect(findOrphanReuseCatalogMentions(`// ${REUSE_CATALOG_CONST} in a comment`, 'ok.ts', false)).toEqual([]);
    expect(findOrphanReuseCatalogMentions(`const x = ${REUSE_CATALOG_CONST};`, 'bad.ts', false)).toEqual(['bad.ts:1']);
  });

  it('every REUSE_CATALOG_MAX_BYTES mention in packages/engines resolves to the core binding via a re-export', async () => {
    const core = (await import('../packages/core/src/index.js')) as Record<string, unknown>;
    const engines = (await import('../packages/engines/src/index.js')) as Record<string, unknown>;
    const prewarmer = (await import('../packages/engines/src/context-prewarmer.js')) as Record<string, unknown>;
    // The cap the engines actually truncate with is the core value — a re-declared 1,200 would be indistinguishable by
    // value alone, so the binding-site test above is what guards identity; here we pin reachability end to end.
    expect(prewarmer[REUSE_CATALOG_CONST]).toBe(core[REUSE_CATALOG_CONST]);
    expect(engines[REUSE_CATALOG_CONST]).toBe(core[REUSE_CATALOG_CONST]);
    expect(core[REUSE_CATALOG_CONST]).toBe(1200);

    const enginesFiles = files.filter((f) => rel(f).startsWith('packages/engines/src/'));
    expect(enginesFiles.length).toBeGreaterThan(10);
    // `context-prewarmer.ts` is the only engines file allowed to name the symbol; it imports it from @berrycode/core.
    const mentions = enginesFiles.flatMap((f) => {
      const r = rel(f);
      const src = readFileSync(f, 'utf8');
      return findOrphanReuseCatalogMentions(src, r, r.endsWith('context-prewarmer.ts'));
    });
    expect(mentions).toEqual([]);
    const prewarmerRel = 'packages/engines/src/context-prewarmer.ts';
    const src = readFileSync(join(REPO_ROOT, prewarmerRel), 'utf8');
    expect(src).toMatch(/import \{[^}]*\bREUSE_CATALOG_MAX_BYTES\b[^}]*\} from '@berrycode\/core';/);
    expect(src).toMatch(/export \{ PREWARM_PACK_MAX_BYTES, REUSE_CATALOG_MAX_BYTES \};/);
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
