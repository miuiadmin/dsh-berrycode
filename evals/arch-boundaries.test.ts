import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

type ImportKind = 'import' | 'export' | 'dynamic-import' | 'require' | 'import-equals' | 'import-type';

interface ExtractedImport {
  readonly specifier: string;
  readonly kind: ImportKind;
  readonly line: number;
}

interface Violation extends ExtractedImport {
  readonly file: string;
  readonly reason: string;
}

type LayerRule = (specifier: string) => string | null;

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NODE_BUILTINS = new Set<string>(
  builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
);

const isNodeBuiltin = (s: string): boolean => s.startsWith('node:') || NODE_BUILTINS.has(s) || isBuiltin(s);
const isRelative = (s: string): boolean => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../');
const matchesPackage = (s: string, pkg: string): boolean => s === pkg || s.startsWith(`${pkg}/`);

function isRequireCall(expr: ts.LeftHandSideExpression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === 'require';
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === 'require' &&
    expr.name.text === 'resolve'
  );
}

function extractSpecifiers(sourceText: string, fileName = 'fixture.ts'): ExtractedImport[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, kind);
  const found: ExtractedImport[] = [];

  const record = (node: ts.Node, specifier: string, importKind: ImportKind): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    found.push({ specifier, kind: importKind, line });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text, 'import');
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text, 'export');
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      record(node, node.moduleReference.expression.text, 'import-equals');
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      record(node, node.argument.literal.text, 'import-type');
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) record(node, arg.text, 'dynamic-import');
        else if (isRequireCall(node.expression)) record(node, arg.text, 'require');
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

function collectTsFiles(absDir: string): string[] {
  if (!existsSync(absDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = join(absDir, entry.name);
    if (entry.isDirectory()) results.push(...collectTsFiles(fullPath));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) results.push(fullPath);
  }
  return results.sort();
}

function checkSource(file: string, sourceText: string, rule: LayerRule): Violation[] {
  const violations: Violation[] = [];
  for (const item of extractSpecifiers(sourceText, file)) {
    const reason = rule(item.specifier);
    if (reason) violations.push({ ...item, file, reason });
  }
  return violations;
}

function scanLayer(srcRelDir: string, rule: LayerRule): Violation[] {
  return collectTsFiles(join(REPO_ROOT, srcRelDir)).flatMap((absFile) =>
    checkSource(relative(REPO_ROOT, absFile), readFileSync(absFile, 'utf8'), rule),
  );
}

function readPackageJson(pkgRelPath: string): { dependencies?: Record<string, string> } | null {
  const absPath = join(REPO_ROOT, pkgRelPath);
  return existsSync(absPath) ? (JSON.parse(readFileSync(absPath, 'utf8')) as { dependencies?: Record<string, string> }) : null;
}

const layer0CoreRule: LayerRule = (s) => {
  if (isNodeBuiltin(s)) return `Layer 0 (@berrycode/core) forbids Node built-in "${s}"`;
  if (matchesPackage(s, '@deepseek-ai')) return `Layer 0 (@berrycode/core) forbids "@deepseek-ai/*" import "${s}"`;
  if (!isRelative(s)) return `Layer 0 (@berrycode/core) allows only relative imports, got "${s}"`;
  return null;
};

const layer1EnginesRule: LayerRule = (s) => {
  if (matchesPackage(s, '@deepseek-ai')) return `Layer 1 (@berrycode/engines) forbids "@deepseek-ai/*" import "${s}"`;
  if (matchesPackage(s, 'cordis')) return `Layer 1 (@berrycode/engines) forbids "cordis" import "${s}"`;
  for (const pkg of ['@berrycode/dsh-host', '@berrycode/client', '@berrycode/cli']) {
    if (matchesPackage(s, pkg)) return `Layer 1 (@berrycode/engines) forbids upward import "${s}"`;
  }
  return null;
};

const layer2DshHostRule: LayerRule = (s) =>
  matchesPackage(s, '@berrycode/cli') ? `Layer 2 (@berrycode/dsh-host) forbids "@berrycode/cli" import "${s}"` : null;

const layer3ClientRule: LayerRule = (s) => {
  if (isNodeBuiltin(s)) return `Layer 3a (@berrycode/client) forbids Node built-in "${s}"`;
  for (const pkg of ['@berrycode/engines', '@berrycode/dsh-host']) {
    if (matchesPackage(s, pkg)) return `Layer 3a (@berrycode/client) forbids "${pkg}" import "${s}"`;
  }
  return null;
};

describe('architecture boundary AST extractor self-tests', () => {
  it('catches static import, type import, re-export, dynamic import, require, and @deepseek-ai violations', () => {
    const badCoreSource = [
      `import { readFileSync } from 'fs';`,
      `import type { Stats } from 'node:fs';`,
      `type Cpu = import('node:os').CpuInfo;`,
      `export { join } from 'path';`,
      `export * from '@berrycode/engines';`,
      `const load = () => import('node:fs');`,
      `const cryptoMod = require('crypto');`,
      `import { Agent } from '@deepseek-ai/dsh-core';`,
      `import { ok } from './local.js';`,
    ].join('\n');

    const violations = checkSource('packages/core/src/bad.ts', badCoreSource, layer0CoreRule);
    expect(violations.map((v) => `${v.kind}:${v.specifier}`)).toEqual([
      'import:fs',
      'import:node:fs',
      'import-type:node:os',
      'export:path',
      'export:@berrycode/engines',
      'dynamic-import:node:fs',
      'require:crypto',
      'import:@deepseek-ai/dsh-core',
    ]);
  });

  it('enforces Layer 1, Layer 2, and Layer 3a rules accurately', () => {
    const enginesSrc = `import { x } from '@berrycode/core';\nimport 'node:sqlite';\nimport { Context } from 'cordis';\nimport { d } from '@deepseek-ai/dsh-core';\nimport { h } from '@berrycode/dsh-host';`;
    expect(checkSource('engines.ts', enginesSrc, layer1EnginesRule).map((v) => v.specifier)).toEqual([
      'cordis',
      '@deepseek-ai/dsh-core',
      '@berrycode/dsh-host',
    ]);

    const hostSrc = `import { a } from '@deepseek-ai/dsh-core';\nimport { c } from '@berrycode/cli';`;
    expect(checkSource('host.ts', hostSrc, layer2DshHostRule).map((v) => v.specifier)).toEqual(['@berrycode/cli']);

    const clientSrc = `import { t } from '@berrycode/core';\nimport 'node:path';\nimport { e } from '@berrycode/engines';\nimport { h } from '@berrycode/dsh-host';`;
    expect(checkSource('client.tsx', clientSrc, layer3ClientRule).map((v) => v.specifier)).toEqual([
      'node:path',
      '@berrycode/engines',
      '@berrycode/dsh-host',
    ]);
  });
});

describe('monorepo layer dependency boundaries (ARCHITECTURE.md §3.2)', () => {
  it('Layer 0 (packages/core): relative imports only and zero runtime dependencies', () => {
    expect(scanLayer('packages/core/src', layer0CoreRule)).toEqual([]);
    const pkg = readPackageJson('packages/core/package.json');
    expect(pkg).not.toBeNull();
    expect(Object.keys(pkg?.dependencies ?? {})).toEqual([]);
  });

  it('Layer 1 (packages/engines): no @deepseek-ai/*, cordis, or upward @berrycode/* imports', () => {
    expect(scanLayer('packages/engines/src', layer1EnginesRule)).toEqual([]);
  });

  it('Layer 2 (packages/dsh-host): no @berrycode/cli imports and no workspace:* runtime deps', () => {
    expect(scanLayer('packages/dsh-host/src', layer2DshHostRule)).toEqual([]);
    const pkg = readPackageJson('packages/dsh-host/package.json');
    if (pkg) {
      const workspaceDeps = Object.entries(pkg.dependencies ?? {}).filter(([, v]) => v.startsWith('workspace:'));
      expect(workspaceDeps).toEqual([]);
    }
  });

  it('Layer 3a (packages/client): no Node built-ins, @berrycode/engines, or @berrycode/dsh-host imports', () => {
    expect(scanLayer('packages/client/src', layer3ClientRule)).toEqual([]);
  });
});
