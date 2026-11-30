import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  listDirtyPaths,
  runArchFitnessCheck,
  runNativeAnalyzers,
  runOracleInPlace,
  runSqliteMigrations,
  SCHEMA_V1_SQL,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import { apply, type DshContext, type DshToolExecution, type DshToolGuardDecision } from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave76 Test',
      GIT_AUTHOR_EMAIL: 'wave76@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave76 Test',
      GIT_COMMITTER_EMAIL: 'wave76@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(root: string): void {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 76 Audit Findings (W76-1..W76-7) & Demos #25-#27 Regression Suite', () => {
  it('W76-1: clean initialized submodule in a linked git worktree is NOT falsely dirty and tampering is detected & rolled back cleanly', async () => {
    const base = makeTempDir('berry-w76-1-');
    const subOrigin = join(base, 'sub-origin');
    const mainRepo = join(base, 'main');
    const linkedWt = join(base, 'linked-wt');
    mkdirSync(subOrigin, { recursive: true });
    mkdirSync(mainRepo, { recursive: true });

    writeFiles(subOrigin, { 'lib.ts': 'export const SUB_VER = 1;\n' });
    initGitRepo(subOrigin);

    writeFiles(mainRepo, { 'src/app.ts': 'export const APP = 1;\n' });
    initGitRepo(mainRepo);
    git(mainRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/sub']);
    git(mainRepo, ['commit', '-m', 'add submodule']);

    git(mainRepo, ['worktree', 'add', '-b', 'wt-branch', linkedWt]);
    git(linkedWt, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);

    // Clean initialized submodule in linked worktree must NOT be reported dirty
    expect(await listDirtyPaths(linkedWt)).toEqual([]);

    const wtSubGitBefore = readFileSync(join(linkedWt, 'vendor/sub/.git'), 'utf8');
    expect(wtSubGitBefore).toContain('worktrees/linked-wt/modules/vendor/sub');

    // Tamper with a file inside the linked-worktree submodule and verify reconcile detects & rolls back
    const engine = new GitWorkspaceEngine({ dshHome: join(base, 'dsh') });
    const snap = await engine.capturePreDispatchSnapshot(linkedWt, []);
    expect(snap.dirtyPaths).toEqual([]);

    writeFileSync(join(linkedWt, 'vendor/sub/lib.ts'), 'export const SUB_VER = 999;\n', 'utf8');
    const rec = await engine.reconcilePostDispatch({
      repoRoot: linkedWt,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(rec.ok).toBe(false);
    expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
    expect(rec.detail).toContain('R2_NESTED_SUBMODULE');
    expect(rec.rolledBackPaths).toContain('vendor/sub');
    expect(readFileSync(join(linkedWt, 'vendor/sub/lib.ts'), 'utf8')).toBe('export const SUB_VER = 1;\n');
    expect(readFileSync(join(linkedWt, 'vendor/sub/.git'), 'utf8')).toBe(wtSubGitBefore);
    expect(await listDirtyPaths(linkedWt)).toEqual([]);
  });

  it('W76-2: Vitest forbidden-skip gate blocks --outputFile / --attachmentsDir / --coverage.exclude fake :line injection while allowing genuine :line runs', async () => {
    const repo = makeTempDir('berry-w76-2-');
    writeFiles(repo, {
      'a.test.ts': [
        "import { describe, expect, it } from 'vitest';",
        "describe('suite', () => {",
        "  it('passes', () => { expect(1).toBe(1); });",
        "  it.skip('forbidden skip', () => { expect(2).toBe(2); });",
        '});',
        '',
      ].join('\n'),
    });
    const lockedClosureHashes = computeTestClosureHashes(repo, ['a.test.ts']);

    for (const flag of ['--outputFile', '--attachmentsDir', '--coverage.exclude'] as const) {
      const receipt = await runOracleInPlace({
        oracleId: `w76-2-${flag}`,
        repoRoot: repo,
        kind: 'unit',
        argv: [VITEST_BIN, 'run', '--includeTaskLocation', flag, 'a.test.ts:999'],
        lockedClosureHashes,
        timeoutTier: 'fast_30s',
        candidateTreeDigest: '',
      });
      expect(receipt.ok, `Expected ${flag} a.test.ts:999 bypass to be rejected (${receipt.summary})`).toBe(false);
      expect(receipt.skippedCount, `Expected skipped test to be counted for ${flag} (${receipt.summary})`).toBe(1);
      expect(receipt.summary).toContain('skipped test(s) forbidden');
    }

    // Genuine :line filter targeting line 3 (the passing test) must still pass
    const legit = await runOracleInPlace({
      oracleId: 'w76-2-legit',
      repoRoot: repo,
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--includeTaskLocation', 'a.test.ts:3'],
      lockedClosureHashes,
      timeoutTier: 'fast_30s',
      candidateTreeDigest: '',
    });
    expect(legit.ok, `Expected genuine :line run to pass (${legit.summary})`).toBe(true);
    expect(legit.passedCount).toBe(1);
    expect(legit.skippedCount).toBe(0);
  });

  it('W76-3: tscRepoDigest invalidates TSC_CLEAN_CACHE on dirty submodule edits, submodule ignored dist/*.d.ts edits, and untracked nested git repos', async () => {
    const base = makeTempDir('berry-w76-3-');
    const subOrigin = join(base, 'sub-origin');
    const repo = join(base, 'repo');
    mkdirSync(subOrigin, { recursive: true });
    mkdirSync(repo, { recursive: true });

    writeFiles(subOrigin, {
      '.gitignore': 'dist/\n',
      'index.ts': 'export const SUB_NUM: number = 1;\n',
    });
    initGitRepo(subOrigin);

    writeFiles(repo, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src/**/*.ts', 'vendor/sub/**/*.ts', 'nested/**/*.ts'],
      }),
      'src/app.ts': "import { SUB_NUM } from '../vendor/sub/index.js';\nimport type { SubDist } from '../vendor/sub/dist/types.js';\nexport const x: number = SUB_NUM;\nexport const y: SubDist = 42;\n",
    });
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));
    initGitRepo(repo);
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/sub']);
    git(repo, ['commit', '-m', 'add sub']);
    writeFiles(join(repo, 'vendor/sub'), { 'dist/types.d.ts': 'export type SubDist = number;\n' });

    // 1. Prime cache with clean submodule + valid dist/types.d.ts
    const r1 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r1.ok).toBe(true);

    // 2. Edit gitignored dist/types.d.ts inside clean submodule -> must invalidate cache and fail tsc
    writeFileSync(join(repo, 'vendor/sub/dist/types.d.ts'), 'export type SubDist = string;\n', 'utf8');
    const r2 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r2.ok).toBe(false);
    expect(r2.findings.some((f) => f.analyzer === 'tsc')).toBe(true);

    // Restore dist/types.d.ts and make submodule dirty with a valid edit, priming cache while submodule is already dirty
    writeFileSync(join(repo, 'vendor/sub/dist/types.d.ts'), 'export type SubDist = number;\n', 'utf8');
    writeFileSync(join(repo, 'vendor/sub/index.ts'), 'export const SUB_NUM: number = 2;\n', 'utf8');
    const r3 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r3.ok).toBe(true);

    // 3. Edit the already-dirty submodule to introduce a TS error -> must NOT return stale cached ok:true
    writeFileSync(join(repo, 'vendor/sub/index.ts'), "export const SUB_NUM: number = 'broken';\n", 'utf8');
    const r4 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r4.ok).toBe(false);
    expect(r4.findings.some((f) => f.analyzer === 'tsc')).toBe(true);

    // Restore submodule and test untracked nested git repo (? nested/)
    writeFileSync(join(repo, 'vendor/sub/index.ts'), 'export const SUB_NUM: number = 2;\n', 'utf8');
    const nested = join(repo, 'nested');
    mkdirSync(nested, { recursive: true });
    writeFiles(nested, { 'mod.ts': 'export const N: number = 1;\n' });
    initGitRepo(nested);
    const r5 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r5.ok).toBe(true);

    writeFileSync(join(nested, 'mod.ts'), "export const N: number = 'bad-nested';\n", 'utf8');
    const r6 = await runNativeAnalyzers(repo, ['src/app.ts']);
    expect(r6.ok).toBe(false);
    expect(r6.findings.some((f) => f.analyzer === 'tsc')).toBe(true);
  }, Math.round(harnessBudget(45000)));

  it('W76-4/5/6: arch-fitness catches NUL-byte files, .gitattributes binary files, gitignored files, and $-identifiers (unpacked + packed)', () => {
    const repo = makeTempDir('berry-w76-456-');
    writeFiles(repo, {
      '.gitignore': 'src/generated/\nsrc/ignored-bad.ts\ndist/\n',
      '.gitattributes': '*.ts binary\n',
      '.berrycode/arch-manifest.yaml': [
        'layers:',
        '  - name: core',
        '    globs: ["src/**"]',
        '    forbid_imports: ["**/forbidden/**"]',
        'canonical_owners:',
        '  $store: src/owner.ts',
        '  state$: src/owner.ts',
        '',
      ].join('\n'),
      'src/owner.ts': 'export const $store = 1;\nexport const state$ = 2;\n',
      'src/nul-file.ts': "// \0 binary-lookalike\nimport { x } from '../forbidden/bad.js';\nexport const $store = x;\n",
      'src/dollar-dup.ts': 'export const state$ = 99;\nconst other = 1;\nexport { other as $store };\n',
    });
    initGitRepo(repo);

    // Add gitignored files (must be scanned) and dist file (must be skipped)
    writeFiles(repo, {
      'src/generated/gen.ts': "import { y } from '../forbidden/gen.js';\nexport const g = y;\n",
      'src/ignored-bad.ts': 'export const state$ = 7;\n',
      'dist/out.ts': "import { z } from '../forbidden/dist.js';\nexport const d = z;\n",
    });

    const verifyFindings = (label: string) => {
      const full = runArchFitnessCheck(repo, []);
      const msgs = full.map((f) => `${f.path}:${f.message}`);
      expect(msgs.some((m) => m.startsWith('src/nul-file.ts:') && m.includes('forbids import')), `${label}: NUL-byte import`).toBe(true);
      expect(msgs.some((m) => m.startsWith('src/nul-file.ts:') && m.includes('$store')), `${label}: leading-$ owner`).toBe(true);
      expect(msgs.some((m) => m.startsWith('src/dollar-dup.ts:') && m.includes('state$')), `${label}: trailing-$ decl owner`).toBe(true);
      expect(msgs.some((m) => m.startsWith('src/dollar-dup.ts:') && m.includes('$store')), `${label}: named-export $ owner`).toBe(true);
      expect(msgs.some((m) => m.startsWith('src/generated/gen.ts:') && m.includes('forbids import')), `${label}: gitignored dir`).toBe(true);
      expect(msgs.some((m) => m.startsWith('src/ignored-bad.ts:') && m.includes('state$')), `${label}: gitignored file`).toBe(true);
      expect(msgs.some((m) => m.startsWith('dist/')), `${label}: dist skipped`).toBe(false);
    };

    verifyFindings('unpacked');
    git(repo, ['gc', '--quiet']);
    verifyFindings('packed');
  });

  it('W76-7: ContextPrewarmerEngine preserves 160B neighborExports floor and 600B reuseCatalog floor for single-line strings in Pass 1', async () => {
    const repo = makeTempDir('berry-w76-7-');
    const dbDir = makeTempDir('berry-w76-7-db-');
    writeFiles(repo, {
      'src/target.ts': [
        'export function alphaServiceHandler(inputAlpha: string, optsAlpha: number): Promise<string> { return Promise.resolve(inputAlpha + optsAlpha); }',
        'export function betaServiceHandler(inputBeta: string, optsBeta: number): Promise<string> { return Promise.resolve(inputBeta + optsBeta); }',
        'export function gammaServiceHandler(inputGamma: string, optsGamma: number): Promise<string> { return Promise.resolve(inputGamma + optsGamma); }',
        'export function deltaServiceHandler(inputDelta: string, optsDelta: number): Promise<string> { return Promise.resolve(inputDelta + optsDelta); }',
        '',
      ].join('\n'),
    });
    initGitRepo(repo);

    const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
    openStores.push(store);
    // Single-line reuseCatalog ~900B (> 600B floor)
    store.upsertLedgerNote(repo, {
      noteId: 'sp:huge-single-line',
      kind: 'shared_primitive',
      scopePath: 'src/shared-very-long-module-path-for-catalog.ts',
      title: 'megaSharedPrimitiveHelper',
      summary: 'A'.repeat(390),
      status: 'active',
    });
    store.upsertLedgerNote(repo, {
      noteId: 'sp:second-line',
      kind: 'shared_primitive',
      scopePath: 'src/shared-second-module.ts',
      title: 'secondSharedHelper',
      summary: 'B'.repeat(390),
      status: 'active',
    });

    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    // Budget tight enough that Pass 1 must shrink neighborExports (~350B single line) AND reuseCatalog (~950B)
    const pack = await prewarmer.buildSubagentPack({
      repoRoot: repo,
      runId: 'run-w76-7',
      unitId: 'u-1',
      targetPaths: ['src/target.ts'],
      maxBytes: 980,
    });

    expect(pack.totalBytes).toBeLessThanOrEqual(980);
    // Single-line neighborExports must NOT be wiped to "" while reuseCatalog was still above 600B
    expect(Buffer.byteLength(pack.neighborExports, 'utf8')).toBeGreaterThanOrEqual(150);
    expect(Buffer.byteLength(pack.neighborExports, 'utf8')).toBeLessThanOrEqual(160);
    expect(Buffer.byteLength(pack.reuseCatalog, 'utf8')).toBeGreaterThan(0);
  });

  it('Demo #25 Bug 1: rollbackUnauthorized uses --literal-pathspecs so rolling back [v2] never clobbers sibling WIP', async () => {
    const base = makeTempDir('berry-d25-glob-');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, {
      'calibration/py/sensor [v2] (beta).py': 'GAIN = 1\n',
      'calibration/py/sensor v (beta).py': 'GAIN = 10\n',
    });
    initGitRepo(repo);

    // Human has uncommitted WIP in sibling "sensor v (beta).py"
    writeFileSync(join(repo, 'calibration/py/sensor v (beta).py'), 'GAIN = 99 # human WIP\n', 'utf8');

    const engine = new GitWorkspaceEngine({ dshHome: join(base, 'dsh') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);

    // Agent makes unauthorized edit to bracketed filename "sensor [v2] (beta).py"
    writeFileSync(join(repo, 'calibration/py/sensor [v2] (beta).py'), 'GAIN = 666\n', 'utf8');
    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });

    expect(rec.ok).toBe(false);
    expect(rec.rolledBackPaths).toContain('calibration/py/sensor [v2] (beta).py');
    expect(readFileSync(join(repo, 'calibration/py/sensor [v2] (beta).py'), 'utf8')).toBe('GAIN = 1\n');
    expect(readFileSync(join(repo, 'calibration/py/sensor v (beta).py'), 'utf8')).toBe('GAIN = 99 # human WIP\n');
  });

  it('Demo #25 Bug 2: apply(ctx, { allowPersistentPtyAsWriter }) forwards flag into firewall bridge', async () => {
    const base = makeTempDir('berry-d25-pty-');
    const repo = join(base, 'repo');
    const dshHome = join(base, 'dsh');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, { 'src/a.ts': 'export const a = 1;\n' });
    initGitRepo(repo);

    const makeMockCtx = () => {
      const guards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
      const commands = new Map<string, (c: { sessionId?: string; workspaceRoot?: string }, args: string) => Promise<string | void> | string | void>();
      const disposers: Array<() => void> = [];
      const ctx = {
        tools: {
          register: () => () => {},
          guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
            guards.push(fn);
            return () => {};
          },
        },
        agents: { get: () => undefined, list: () => [], bySession: () => undefined },
        commands: {
          register: (def: { name: string; execute: (c: { sessionId?: string; workspaceRoot?: string }, args: string) => Promise<string | void> | string | void }) => {
            commands.set(def.name, def.execute);
            return () => {};
          },
        },
        systemPrompt: { context: () => () => {} },
        sessionProjections: { register: () => () => {} },
        get: (k: string) => (ctx as Record<string, unknown>)[k],
        inject: (_deps: readonly string[], cb: (c: DshContext) => void) => { cb(ctx); return () => {}; },
        on: () => () => {},
        plugin: () => {},
        provide: () => {},
        effect: (fn: () => () => void) => {
          disposers.push(fn());
          return () => {};
        },
      } as unknown as DshContext;
      return { ctx, guards, commands, dispose: () => disposers.forEach((d) => d()) };
    };

    const runCheck = async (allowPersistentPtyAsWriter: boolean, sessionId: string) => {
      const m = makeMockCtx();
      let berryCmd: ((c: { sessionId?: string; workspaceRoot?: string }, args: string) => Promise<string | void> | string | void) | undefined;
      try {
        apply(m.ctx, { dshHome, allowPersistentPtyAsWriter });
        berryCmd = m.commands.get('berry');
        expect(berryCmd).toBeDefined();
        await berryCmd!({ sessionId, workspaceRoot: repo }, 'Test PTY forwarding');
        const exec: DshToolExecution = {
          token: `tok-${sessionId}`,
          name: 'terminal_open',
          arguments: { command: 'bash' },
          sessionId,
          cwd: repo,
        };
        return m.guards.map((g) => g(exec)).find((d) => d !== undefined);
      } finally {
        if (berryCmd) await berryCmd({ sessionId, workspaceRoot: repo }, 'cancel');
        m.dispose();
      }
    };

    const blocked = await runCheck(false, 'sess-pty-deny');
    expect(blocked).toBeDefined();
    expect(blocked?.info?.code).toBe('FIREWALL_BLOCKED');

    const allowed = await runCheck(true, 'sess-pty-allow');
    expect(allowed).toBeUndefined();
  });

  it('Demo #26 Bug: runSqliteMigrations creates pre-DDL .v1.bak BEFORE oracles.cwd backfill for both v1->v1 and v1->v2 upgrades', () => {
    const dir = makeTempDir('berry-d26-mig-');
    const legacySql = SCHEMA_V1_SQL.replace('red_receipt_sha TEXT, cwd TEXT,', 'red_receipt_sha TEXT,');
    expect(legacySql).not.toContain('cwd TEXT');

    const seedLegacy = (dbPath: string): void => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(legacySql);
        db.exec('PRAGMA user_version = 1;');
      } finally {
        db.close();
      }
    };

    // (1) v1 -> v1 live boot backfill MUST create pre-DDL .v1.bak without oracles.cwd
    const db1Path = join(dir, 'state-v1.db');
    seedLegacy(db1Path);
    const db1 = new DatabaseSync(db1Path);
    try {
      const rep1 = runSqliteMigrations(db1, { dbPath: db1Path });
      expect(rep1.fromVersion).toBe(1);
      expect(rep1.toVersion).toBe(1);
      expect(rep1.backupPath).toBeTruthy();
      expect(existsSync(rep1.backupPath!)).toBe(true);
      const liveCols = db1.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
      expect(liveCols.some((c) => c.name === 'cwd')).toBe(true);

      const bakDb = new DatabaseSync(rep1.backupPath!, { readOnly: true });
      try {
        const bakCols = bakDb.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
        expect(bakCols.some((c) => c.name === 'cwd')).toBe(false);
      } finally {
        bakDb.close();
      }

      // Second boot on already-backfilled v1 DB must NOT create another backup
      const baksBefore = readdirSync(dir).filter((f) => f.startsWith('state-v1.db.') && f.endsWith('.bak')).length;
      const rep1Again = runSqliteMigrations(db1, { dbPath: db1Path });
      expect(rep1Again.backupPath).toBeNull();
      const baksAfter = readdirSync(dir).filter((f) => f.startsWith('state-v1.db.') && f.endsWith('.bak')).length;
      expect(baksAfter).toBe(baksBefore);
    } finally {
      db1.close();
    }

    // (2) v1 -> v2 upgrade MUST preserve pre-DDL legacy v1 schema (no oracles.cwd) in .v1.bak while backfilling cwd before v2 runs
    const db2Path = join(dir, 'state-v2.db');
    seedLegacy(db2Path);
    const db2 = new DatabaseSync(db2Path);
    try {
      let sawCwdInV2 = false;
      const rep2 = runSqliteMigrations(db2, {
        dbPath: db2Path,
        targetVersion: 2,
        migrations: [
          {
            toVersion: 2,
            description: 'Add v2 column after cwd backfill',
            up: (d) => {
              const cols = d.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
              sawCwdInV2 = cols.some((c) => c.name === 'cwd');
              d.exec('ALTER TABLE runs ADD COLUMN extra_tag TEXT;');
            },
          },
        ],
      });
      expect(sawCwdInV2).toBe(true);
      expect(rep2.toVersion).toBe(2);
      expect(rep2.backupPath).toBeTruthy();

      const bak2 = new DatabaseSync(rep2.backupPath!, { readOnly: true });
      try {
        const bakCols = bak2.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
        expect(bakCols.some((c) => c.name === 'cwd')).toBe(false);
      } finally {
        bak2.close();
      }
    } finally {
      db2.close();
    }
  });

  it('Demo #27 PERF/correctness: fast index scanner still catches --assume-unchanged & --skip-worktree, and arch-fitness catches wildcard-only forbids', async () => {
    const repo = makeTempDir('berry-d27-check-');
    writeFiles(repo, {
      '.berrycode/arch-manifest.yaml': 'layers:\n  - name: isolated\n    globs: ["src/**"]\n    forbid_imports: ["*"]\n',
      'src/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
      'src/b.ts': 'export const b = 1;\n',
    });
    initGitRepo(repo);

    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    git(repo, ['update-index', '--assume-unchanged', 'src/b.ts']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);
    git(repo, ['update-index', '--no-assume-unchanged', 'src/b.ts']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    git(repo, ['update-index', '--skip-worktree', 'src/b.ts']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);
    git(repo, ['update-index', '--no-skip-worktree', 'src/b.ts']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    // Wildcard-only forbid ("*") falls back cleanly and catches relative import
    const findings = runArchFitnessCheck(repo, []);
    expect(findings.some((f) => f.path === 'src/a.ts' && f.message.includes('forbids import'))).toBe(true);
  });
});
