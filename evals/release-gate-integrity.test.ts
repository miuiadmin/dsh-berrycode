import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { FSM_EDGES, RUN_STATES } from '../packages/core/src/index.js';
import { runSqliteMigrations } from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  latchedToolsForTier,
} from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const CORE_PACKAGES = ['core', 'engines', 'dsh-host', 'client', 'cli'] as const;
type CorePackage = (typeof CORE_PACKAGES)[number];

const FTS5_LEDGER_SHADOW_TABLES = new Set([
  'ledger_notes_fts_config',
  'ledger_notes_fts_content',
  'ledger_notes_fts_data',
  'ledger_notes_fts_docsize',
  'ledger_notes_fts_idx',
]);

function countPhysicalLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function collectFilesRecursive(absDir: string, predicate: (entryName: string) => boolean): string[] {
  if (!existsSync(absDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function findStaticSqliteImports(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const violations: string[] = [];

  const isSqliteSpecifier = (spec: string): boolean => spec === 'node:sqlite' || spec === 'sqlite';

  const recordIfSqlite = (node: ts.Node, kind: string, spec: string): void => {
    if (!isSqliteSpecifier(spec)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push(`${kind}(${spec}) at line ${line}`);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordIfSqlite(node, 'import', node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      recordIfSqlite(node, 'export', node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      recordIfSqlite(node, 'import-equals', node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        recordIfSqlite(node, 'require', arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

describe('Curia Mechanism Freeze Release Gate Integrity (ARCHITECTURE.md §1.1 & §8.1)', () => {
  it('1. Core Production LOC Budget: total <= 7,500 and per-package ceilings hold', () => {
    const locByPackage = {} as Record<CorePackage, number>;
    let totalCoreLoc = 0;

    for (const pkg of CORE_PACKAGES) {
      const srcDir = join(REPO_ROOT, 'packages', pkg, 'src');
      const tsFiles = collectFilesRecursive(srcDir, (name) => name.endsWith('.ts'));
      expect(tsFiles.length, `packages/${pkg}/src must contain production .ts files`).toBeGreaterThan(0);

      const pkgLoc = tsFiles.reduce((sum, absFile) => sum + countPhysicalLines(readFileSync(absFile, 'utf8')), 0);
      expect(pkgLoc, `packages/${pkg}/src LOC must be positive`).toBeGreaterThan(0);

      locByPackage[pkg] = pkgLoc;
      totalCoreLoc += pkgLoc;
    }

    expect(totalCoreLoc, `Total core LOC (${totalCoreLoc}) exceeded hard redline 7,500`).toBeLessThanOrEqual(7500);
    expect(locByPackage.core, `packages/core LOC (${locByPackage.core}) exceeded 1,900`).toBeLessThanOrEqual(1900);
    expect(locByPackage.engines, `packages/engines LOC (${locByPackage.engines}) exceeded 2,950`).toBeLessThanOrEqual(2950);
    expect(locByPackage.client, `packages/client LOC (${locByPackage.client}) exceeded 250`).toBeLessThanOrEqual(250);
    expect(locByPackage.cli, `packages/cli LOC (${locByPackage.cli}) exceeded 450`).toBeLessThanOrEqual(450);
  });

  it('2. FSM Hard Budget: strictly 5 states and 14 edges with 14 unique (from, event) pairs', () => {
    expect(RUN_STATES).toHaveLength(5);
    const stateSet = new Set(RUN_STATES);
    expect(stateSet.size).toBe(5);
    expect([...stateSet].sort()).toEqual(['EXECUTING', 'IDLE', 'PAUSED', 'SCOPING', 'VERIFYING']);

    expect(FSM_EDGES).toHaveLength(14);
    const uniquePairs = new Set<string>();
    for (const edge of FSM_EDGES) {
      expect(stateSet.has(edge.from), `Unknown edge.from state: ${edge.from}`).toBe(true);
      expect(stateSet.has(edge.to), `Unknown edge.to state: ${edge.to}`).toBe(true);
      uniquePairs.add(`${edge.from}::${edge.event}`);
    }
    expect(uniquePairs.size).toBe(14);
  });

  it('3. SQLite 6+1 Table Hard Budget: strictly 6 core tables + ledger_notes (+ FTS5 ledger_notes_fts)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const report = runSqliteMigrations(db);
      expect(report.toVersion).toBe(1);

      const rows = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { readonly name: string; readonly sql: string | null }[];

      const userTables = rows.filter(
        (row) => !row.name.startsWith('sqlite_') && !FTS5_LEDGER_SHADOW_TABLES.has(row.name),
      );

      expect(userTables.map((row) => row.name)).toEqual([
        'dep_index',
        'events',
        'ledger_notes',
        'ledger_notes_fts',
        'oracles',
        'requirements',
        'runs',
        'work_units',
      ]);

      const ftsRow = userTables.find((row) => row.name === 'ledger_notes_fts');
      expect(ftsRow?.sql).toMatch(/CREATE VIRTUAL TABLE\s+ledger_notes_fts\s+USING\s+fts5/i);
    } finally {
      db.close();
    }
  });

  it('4. Tool & Skill Hard Budget: <= 3 latched tools and strictly 4 SKILL.md files (each <= 120 lines)', () => {
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);
    const defs = createBerryToolDefinitions(service, state);

    expect(defs.length).toBeLessThanOrEqual(3);
    expect(defs.map((d) => d.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(latchedToolsForTier(0)).toEqual([]);
    expect(latchedToolsForTier(1)).toEqual([]);
    expect(latchedToolsForTier(2)).toEqual(['berry_plan', 'berry_step']);
    expect(latchedToolsForTier(3)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    const skillsDir = join(REPO_ROOT, 'packages/dsh-host/skills');
    const skillFiles = collectFilesRecursive(skillsDir, (name) => name === 'SKILL.md');
    expect(skillFiles).toHaveLength(4);

    for (const skillPath of skillFiles) {
      const rel = relative(REPO_ROOT, skillPath);
      const lines = countPhysicalLines(readFileSync(skillPath, 'utf8'));
      expect(lines, `${rel} must not be empty`).toBeGreaterThan(0);
      expect(lines, `${rel} (${lines} lines) exceeded 120-line budget`).toBeLessThanOrEqual(120);
    }
  });

  it('5. Bundle & Lazy CLI Invariants: dsh-host manifest contract & zero static node:sqlite in built CLI bin.js', () => {
    const hostDir = join(REPO_ROOT, 'packages/dsh-host');
    const hostPkg = JSON.parse(readFileSync(join(hostDir, 'package.json'), 'utf8')) as {
      readonly dependencies?: Record<string, string>;
      readonly exports?: Record<string, unknown>;
      readonly dsh?: {
        readonly bundle?: { readonly patch?: unknown };
        readonly client?: unknown;
      };
    };

    const workspaceRuntimeDeps = Object.entries(hostPkg.dependencies ?? {}).filter(([, version]) =>
      version.startsWith('workspace:'),
    );
    expect(workspaceRuntimeDeps).toEqual([]);

    const patchRel = hostPkg.dsh?.bundle?.patch;
    expect(typeof patchRel).toBe('string');
    expect((patchRel as string).trim().length).toBeGreaterThan(0);
    const patchAbs = resolve(hostDir, patchRel as string);
    expect(existsSync(patchAbs), `dsh.bundle.patch target missing: ${patchAbs}`).toBe(true);
    const patchBody = readFileSync(patchAbs, 'utf8').trim();
    expect(patchBody.length).toBeGreaterThan(0);
    expect(patchBody).toContain('dsh-berrycode');

    const dshClient = hostPkg.dsh?.client;
    expect(dshClient).not.toBeNull();
    expect(typeof dshClient).toBe('object');
    expect(Array.isArray(dshClient)).toBe(false);
    expect((dshClient as { readonly platform?: unknown }).platform).toBe('web');

    expect(hostPkg.exports?.['./client']).toBe('./lib/client.js');

    const cliPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages/cli/package.json'), 'utf8')) as { readonly dependencies?: Record<string, string>; readonly files?: readonly string[] };
    expect(Object.entries(cliPkg.dependencies ?? {}).filter(([, v]) => v.startsWith('workspace:'))).toEqual([]);
    expect(cliPkg.files).toEqual(['lib']);

    const cliBinPath = join(REPO_ROOT, 'packages/cli/lib/bin.js');
    if (existsSync(cliBinPath)) {
      const cliBinSource = readFileSync(cliBinPath, 'utf8');
      expect(findStaticSqliteImports(cliBinSource, 'packages/cli/lib/bin.js')).toEqual([]);
      expect(cliBinSource).not.toMatch(/^\s*import\b[^;\n]*['"]node:sqlite['"]/m);
    }
  });

  it('6. Demo Catalog Integrity: package.json demo:all covers all 63 examples/*.mjs files bidirectionally', () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      readonly scripts?: Record<string, string>;
    };
    const demoAll = rootPkg.scripts?.['demo:all'];
    expect(typeof demoAll).toBe('string');

    const steps = (demoAll as string)
      .split('&&')
      .map((part) => part.trim())
      .filter(Boolean);

    const referencedDemos: string[] = [];
    for (const step of steps) {
      const match = /^node\s+(examples\/[A-Za-z0-9._-]+\.mjs)$/.exec(step);
      expect(match, `Unexpected demo:all step format: "${step}"`).not.toBeNull();
      referencedDemos.push(match![1]!);
    }

    const uniqueReferenced = [...new Set(referencedDemos)];
    expect(uniqueReferenced).toHaveLength(63);
    expect(referencedDemos).toHaveLength(63);

    for (const relDemo of uniqueReferenced) {
      expect(existsSync(join(REPO_ROOT, relDemo)), `Missing demo script on disk: ${relDemo}`).toBe(true);
    }

    const diskDemos = readdirSync(join(REPO_ROOT, 'examples'), { withFileTypes: true })
      // 演示目录只认可执行 demo（`run-*.mjs`）；`perf-budget.mjs` 等 ESM 辅助模块不计入演示目录。
      .filter((entry) => entry.isFile() && /^run-.*\.mjs$/.test(entry.name))
      .map((entry) => `examples/${entry.name}`)
      .sort();

    expect(diskDemos).toHaveLength(63);
    expect([...uniqueReferenced].sort()).toEqual(diskDemos);
  });
});
