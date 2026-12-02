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
import {
  MAX_FUNCTION_COMPLEXITY,
  MAX_FUNCTION_STATEMENTS,
  MAX_LINE_WIDTH,
  MAX_STATEMENTS_PER_FILE,
  BUNDLE_BYTE_CEILINGS,
  countCoreLoc,
  countPhysicalLines,
  evaluateBundleSizes,
  evaluateCoreCodeHealth,
  measureSourceHealth,
} from './helpers/code-health-budget.js';
import { readDemoCatalog } from './helpers/demo-catalog.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const FTS5_LEDGER_SHADOW_TABLES = new Set([
  'ledger_notes_fts_config',
  'ledger_notes_fts_content',
  'ledger_notes_fts_data',
  'ledger_notes_fts_docsize',
  'ledger_notes_fts_idx',
]);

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
  it('1. 2.0 4D AST Code-Health Gate: zero new minification/over-width/complexity regressions', () => {
    const loc = countCoreLoc();
    for (const pkg of ['core', 'engines', 'dsh-host', 'client', 'cli'] as const) {
      expect(loc.byPackage[pkg] ?? 0, `packages/${pkg}/src LOC must be positive`).toBeGreaterThan(0);
    }

    const health = evaluateCoreCodeHealth();
    expect(health.filesScanned).toBeGreaterThan(0);
    expect(health.baselineActive, 'Legacy code-health ratchet baseline must remain deleted (0 exemptions)').toBe(false);
    expect(
      health.violations,
      `4D AST code-health violations (limits: width<=${MAX_LINE_WIDTH}, stmts<=${MAX_STATEMENTS_PER_FILE}, fnCC<=${MAX_FUNCTION_COMPLEXITY}, fnStmts<=${MAX_FUNCTION_STATEMENTS}):\n${health.violations.map((v) => v.detail).join('\n')}`,
    ).toEqual([]);

    // Negative fixture proof: minified multi-statement & over-width code must be caught.
    const badSample = `export function f(a: number) { const x = a + 1; const y = x * 2; return y; }\n` +
      `export const longExpr = a1 + a2 + a3 + a4 + a5 + a6 + a7 + a8 + a9 + a10 + a11 + a12 + a13 + a14 + a15 + a16 + a17 + a18 + a19 + a20 + a21 + a22 + a23 + a24 + a25 + a26 + a27 + a28 + a29;\n`;
    const badMetrics = measureSourceHealth(badSample, 'fixture-bad.ts');
    expect(badMetrics.multiStmtLines).toBeGreaterThan(0);
    expect(badMetrics.overWidthLines).toBeGreaterThan(0);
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
      expect(report.toVersion).toBe(2);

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

  it('5b. Bundle Byte Cap (V2-R11 dim 2): every shipped bundle exists and stays under its ceiling', () => {
    const report = evaluateBundleSizes();
    const table = report.entries.map((e) => `${e.label}: ${e.actualBytes ?? 'MISSING'} / ${e.maxBytes} B`).join('\n');
    expect(report.entries).toHaveLength(BUNDLE_BYTE_CEILINGS.length + 1);
    expect(report.violations, `Bundle byte cap violations:\n${table}`).toEqual([]);
    for (const e of report.entries) {
      expect(e.actualBytes, `${e.label} must be measured`).not.toBeNull();
      expect(e.actualBytes ?? 0).toBeGreaterThan(0);
    }

    // Negative fixture proofs: a missing bundle and an over-ceiling bundle must both be caught.
    const missing = evaluateBundleSizes(join(REPO_ROOT, 'evals', '__no_such_build__'));
    expect(missing.violations.filter((v) => v.includes('missing'))).toHaveLength(BUNDLE_BYTE_CEILINGS.length + 1);
    const tight = evaluateBundleSizes(REPO_ROOT, BUNDLE_BYTE_CEILINGS.map((c) => ({ ...c, maxBytes: 1 })), 1);
    expect(tight.violations.filter((v) => v.includes('> ceiling'))).toHaveLength(BUNDLE_BYTE_CEILINGS.length + 1);
  });

  it('6. Demo Catalog Integrity: demo:all, single-run scripts and examples/README.md cover every examples/run-*.mjs bidirectionally', () => {
    const report = readDemoCatalog();
    const detail = report.violations.join('\n');
    expect(report.violations, `Demo catalog is not self-consistent:\n${detail}`).toEqual([]);
    expect(report.demoAllSteps).toHaveLength(report.diskDemos.length);
    expect(report.referencedDemos).toHaveLength(report.diskDemos.length);
    expect([...report.referencedDemos].sort()).toEqual([...report.diskDemos]);
    expect(report.readmeDemos).toEqual(report.referencedDemos);
    expect(report.demoScripts.size).toBe(report.diskDemos.length);
  });
});
