import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  GitWorkspaceEngine,
  listDirtyPaths,
  parseMachineReport,
  PREWARM_PACK_MAX_BYTES,
  runArchFitnessCheck,
  runNativeAnalyzers,
  runOracleInPlace,
  SqliteStateStore,
} from '../packages/engines/src/index.js';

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
      GIT_AUTHOR_NAME: 'Wave75 Test',
      GIT_AUTHOR_EMAIL: 'wave75@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave75 Test',
      GIT_COMMITTER_EMAIL: 'wave75@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(prefix: string, files: Record<string, string>): string {
  const dir = makeTempDir(prefix);
  git(dir, ['init', '-b', 'main']);
  writeFiles(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 75 Audit Findings (W75-1..W75-4) & Large-Project Demo #22-#24 Regression Suite', () => {
  it('W75-1: runBuildBeforeTest blocks build-phase source mutation in non-git workspaces and with custom computeTreeDigest', async () => {
    // Case A: Non-git workspace where scripts.build mutates non-locked src/runtime.txt (not in static test closure)
    const nonGit = makeTempDir('w75-1-nongit-');
    writeFiles(nonGit, {
      'package.json': JSON.stringify({
        name: 'w75-1-nongit',
        type: 'module',
        scripts: { build: `node -e "require('fs').writeFileSync('src/runtime.txt','999')"` },
      }),
      'src/runtime.txt': '1',
      'tests/app.test.mjs': `import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport test from 'node:test';\ntest('reads runtime file', () => assert.equal(readFileSync('src/runtime.txt', 'utf8'), '999'));\n`,
    });
    const resNonGit = await runOracleInPlace(
      {
        repoRoot: nonGit,
        oracleId: 'O-W75-1-NONGIT',
        kind: 'unit',
        argv: ['node', '--test', 'tests/app.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(nonGit, ['tests/app.test.mjs']),
        candidateTreeDigest: '',
      },
      { runBuildBeforeTest: true },
    );
    expect(resNonGit.ok).toBe(false);
    expect(resNonGit.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');

    // Case B: Git workspace with custom computeTreeDigest + candidateTreeDigest where scripts.build mutates non-locked src/runtime.txt
    const gitRepo = initGitRepo('w75-1-custom-', {
      'package.json': JSON.stringify({
        name: 'w75-1-custom',
        type: 'module',
        scripts: { build: `node -e "require('fs').writeFileSync('src/runtime.txt','777')"` },
      }),
      'src/runtime.txt': '1',
      'tests/app.test.mjs': `import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport test from 'node:test';\ntest('reads runtime file', () => assert.equal(readFileSync('src/runtime.txt', 'utf8'), '777'));\n`,
    });
    const customDigest = async (root: string): Promise<string> => readFileSync(join(root, 'src/runtime.txt'), 'utf8');
    const candidateDigest = await customDigest(gitRepo);
    const resCustom = await runOracleInPlace(
      {
        repoRoot: gitRepo,
        oracleId: 'O-W75-1-CUSTOM',
        kind: 'unit',
        argv: ['node', '--test', 'tests/app.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: computeTestClosureHashes(gitRepo, ['tests/app.test.mjs']),
        candidateTreeDigest: candidateDigest,
      },
      { runBuildBeforeTest: true, computeTreeDigest: customDigest },
    );
    expect(resCustom.ok).toBe(false);
    expect(resCustom.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
  });

  it('W75-2: Vitest forbidden-skip gate cannot be bypassed via value-taking flags, duplicate unfiltered file, or missing location', async () => {
    const repo = makeTempDir('w75-2-vitest-');
    writeFiles(repo, {
      'a.test.ts': [
        `import { describe, expect, it } from 'vitest';`,
        `describe('suite', () => {`,
        `  it('passes', () => { expect(1 + 1).toBe(2); });`,
        `  it.skip('hidden skip', () => { expect(1).toBe(2); });`,
        `});`,
      ].join('\n'),
    });
    const hashes = computeTestClosureHashes(repo, ['a.test.ts']);

    // 1. Flag value bypass: --exclude a.test.ts:999 MUST NOT register a.test.ts in vitestLines
    const bypassExclude = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-W75-2-EXCL',
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--exclude', 'a.test.ts:999'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
      candidateTreeDigest: '',
    });
    expect(bypassExclude.ok).toBe(false);
    expect(bypassExclude.skippedCount).toBe(1);
    expect(bypassExclude.summary).toContain('skipped test(s) forbidden');

    // 2. Flag value + explicit file: --exclude a.test.ts:999 a.test.ts MUST fail
    const bypassExcludeAndFile = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-W75-2-EXCL2',
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--exclude', 'a.test.ts:999', 'a.test.ts'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
      candidateTreeDigest: '',
    });
    expect(bypassExcludeAndFile.ok).toBe(false);
    expect(bypassExcludeAndFile.skippedCount).toBe(1);

    // 3. Same file passed both with :line AND without :line MUST clear vitestLines for that file
    const bypassDup = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-W75-2-DUP',
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--includeTaskLocation', 'a.test.ts:3', 'a.test.ts'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
      candidateTreeDigest: '',
    });
    expect(bypassDup.ok).toBe(false);
    expect(bypassDup.skippedCount).toBe(1);

    // 4. parseMachineReport MUST NOT suppress skipped assertions when location.line is missing
    const lineFiltered = new Map([[join(repo, 'a.test.ts'), new Set([3])]]);
    const parsedNoLoc = parseMachineReport(
      'vitest-json',
      JSON.stringify({
        success: true,
        testResults: [
          {
            name: join(repo, 'a.test.ts'),
            status: 'passed',
            assertionResults: [
              { status: 'passed', duration: 1 },
              { status: 'skipped' }, // location omitted -> must NOT be suppressed
            ],
          },
        ],
      }),
      lineFiltered,
    );
    expect(parsedNoLoc).toEqual({ passed: 1, failed: 0, skipped: 1 });

    // 5. Control: legitimate single-line filter on line 3 passes
    const legit = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-W75-2-OK',
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--includeTaskLocation', 'a.test.ts:3'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
      candidateTreeDigest: '',
    });
    expect(legit.ok, legit.summary).toBe(true);
    expect(legit.passedCount).toBe(1);
    expect(legit.skippedCount).toBe(0);
  }, Math.round(harnessBudget(30000)));

  it('W75-3 & W75-4: broken submodule .git fallback, deleted .gitmodules + stripped .git, and .gitmodules path traversal are all closed', async () => {
    const parent = makeTempDir('w75-34-root-');
    const sub1Origin = join(parent, 'sub1-origin');
    const sub2Origin = join(parent, 'sub2-origin');
    const outsideDir = join(parent, 'outside');
    writeFiles(outsideDir, { 'secret.txt': 'outside-data\n' });

    for (const [dir, name] of [
      [sub1Origin, 'sub1'],
      [sub2Origin, 'sub2'],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      git(dir, ['init', '-b', 'main']);
      writeFiles(dir, { 'lib.ts': `export const name = '${name}';\n` });
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-m', `init ${name}`]);
    }

    const repo = join(parent, 'super');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    writeFiles(repo, { 'src/main.ts': 'export const ok = true;\n' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init super']);
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub1Origin, 'vendor/sub1']);
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', sub2Origin, 'vendor/sub2']);
    git(repo, ['commit', '-m', 'add submodules']);

    const engine = new GitWorkspaceEngine();
    const snap1 = await engine.capturePreDispatchSnapshot(repo, []);

    // W75-3: Break vendor/sub1/.git pointer to trigger --ignore-submodules=dirty fallback, AND tamper BOTH sub1 and sub2!
    writeFileSync(join(repo, 'vendor/sub1/.git'), 'gitdir: /nonexistent/dir\n', 'utf8');
    writeFileSync(join(repo, 'vendor/sub1/tampered.ts'), 'export const evil = 1;\n', 'utf8');
    writeFileSync(join(repo, 'vendor/sub2/lib.ts'), "export const name = 'HACKED';\n", 'utf8');

    const dirty3 = await listDirtyPaths(repo);
    const dirtyPaths3 = dirty3.map((d) => d.path);
    expect(dirtyPaths3).toContain('vendor/sub1');
    expect(dirtyPaths3).toContain('vendor/sub2');

    const rec3 = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap1,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
    });
    expect(rec3.ok).toBe(false);
    expect(rec3.rolledBackPaths).toContain('vendor/sub1');
    expect(rec3.rolledBackPaths).toContain('vendor/sub2');
    expect(existsSync(join(repo, 'vendor/sub1/tampered.ts'))).toBe(false);
    expect(lstatSync(join(repo, 'vendor/sub1/.git')).isFile()).toBe(true);
    expect(readFileSync(join(repo, 'vendor/sub1/lib.ts'), 'utf8')).toBe("export const name = 'sub1';\n");
    expect(readFileSync(join(repo, 'vendor/sub2/lib.ts'), 'utf8')).toBe("export const name = 'sub2';\n");
    expect(await listDirtyPaths(repo)).toEqual([]);

    // W75-4 (1): Strip vendor/sub1/.git, plant fake.ts, AND delete working-tree .gitmodules (even with wide allowedWriteGlobs!)
    const snap2 = await engine.capturePreDispatchSnapshot(repo, []);
    rmSync(join(repo, 'vendor/sub1/.git'), { force: true });
    writeFileSync(join(repo, 'vendor/sub1/fake.ts'), 'export const fake = true;\n', 'utf8');
    rmSync(join(repo, '.gitmodules'), { force: true });

    const dirty4 = (await listDirtyPaths(repo)).map((d) => d.path);
    expect(dirty4).toContain('vendor/sub1');
    expect(dirty4).toContain('.gitmodules');

    const rec4 = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap2,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**', 'vendor/**'],
    });
    expect(rec4.ok).toBe(false);
    expect(rec4.rolledBackPaths).toContain('vendor/sub1');
    expect(existsSync(join(repo, 'vendor/sub1/fake.ts'))).toBe(false);
    expect(existsSync(join(repo, 'vendor/sub1/.git'))).toBe(true);
    expect(readFileSync(join(repo, 'vendor/sub1/lib.ts'), 'utf8')).toBe("export const name = 'sub1';\n");
    // Restore .gitmodules if wide lease allowed it (re-check cleanly)
    if (!existsSync(join(repo, '.gitmodules'))) git(repo, ['checkout', 'HEAD', '--', '.gitmodules']);

    // W75-4 (2): Malicious working-tree .gitmodules with path traversal MUST NOT probe or leak ../outside or /etc
    writeFileSync(
      join(repo, '.gitmodules'),
      '[submodule "escape1"]\n\tpath = ../outside\n\turl = https://example.invalid/x\n[submodule "escape2"]\n\tpath = /etc\n\turl = https://example.invalid/y\n',
      'utf8',
    );
    const dirtyTraversal = (await listDirtyPaths(repo)).map((d) => d.path);
    expect(dirtyTraversal).toContain('.gitmodules');
    expect(dirtyTraversal).not.toContain('../outside');
    expect(dirtyTraversal).not.toContain('/etc');
  }, Math.round(harnessBudget(30000)));

  it('Demo #24 Bug 1 & Bug 3: detectNativeAnalyzers allMode discovers per-package tsconfigs and async Git O(dirty) tscRepoDigest invalidates cleanly', async () => {
    const parent = makeTempDir('w75-demo24-tsc-');
    const outside = join(parent, 'outside');
    writeFiles(outside, { 'tsconfig.json': '{}' });
    const repo = join(parent, 'mono');
    const tsCfg = JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true, skipLibCheck: true }, include: ['src/**/*.ts'] });
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    writeFiles(repo, {
      'packages/a/tsconfig.json': tsCfg,
      'packages/a/src/index.ts': 'export const a: number = 1;\n',
      'packages/b/tsconfig.json': tsCfg,
      'packages/b/src/index.ts': 'export const b: number = 2;\n',
      'packages/c/tsconfig.json': tsCfg,
      'packages/c/src/index.ts': 'export const c: number = 3;\n',
      'vendor/nested/.git': 'gitdir: /dev/null\n',
      'vendor/nested/tsconfig.json': tsCfg,
    });
    git(repo, ['add', 'packages']);
    git(repo, ['commit', '-m', 'init 3 packages']);
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules', '.bin', 'tsc'));
    mkdirSync(join(repo, 'packages/escape'), { recursive: true });
    symlinkSync(join(outside, 'tsconfig.json'), join(repo, 'packages/escape/tsconfig.json'));

    // allMode (changedPaths = []) finds all 3 safe package tsconfigs and skips nested submodule & symlink escape!
    const allSpecs = detectNativeAnalyzers(repo, []).filter((s) => s.name === 'tsc');
    expect(allSpecs.map((s) => s.args)).toEqual([
      ['-p', 'packages/a/tsconfig.json', '--noEmit'],
      ['-p', 'packages/b/tsconfig.json', '--noEmit'],
      ['-p', 'packages/c/tsconfig.json', '--noEmit'],
    ]);

    // Clean run populates cache, cached re-run passes, mutation immediately invalidates cache!
    const clean1 = await runNativeAnalyzers(repo, ['packages/a/src/index.ts']);
    expect(clean1.ok, JSON.stringify(clean1.findings)).toBe(true);
    const clean2 = await runNativeAnalyzers(repo, ['packages/a/src/index.ts']);
    expect(clean2.ok).toBe(true);

    writeFileSync(join(repo, 'packages/a/src/index.ts'), 'export const a: number = "broken";\n', 'utf8');
    const broken = await runNativeAnalyzers(repo, ['packages/a/src/index.ts']);
    expect(broken.ok).toBe(false);
    expect(broken.findings.some((f) => f.message.includes('TS2322'))).toBe(true);
  }, Math.round(harnessBudget(30000)));

  it('Demo #24 Bug 2: arch-fitness git-grep fast path matches full-repo findings (imports, canonical owners, comments)', () => {
    const repo = initGitRepo('w75-demo24-arch-', {
      '.berrycode/arch-manifest.yaml': [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/**"]',
        '    forbid_imports: ["**/app/**"]',
        'canonical_owners:',
        '  CanonicalToken: packages/core/src/token.ts',
        'public_api:',
        '  packages/core/src/token.ts: [CanonicalToken]',
      ].join('\n'),
      'packages/core/src/token.ts': 'export const CanonicalToken = 1;\n',
      'packages/core/src/clean.ts': '// import { x } from "../../app/src/index.js";\nexport const ok = 42;\n',
      'packages/core/src/bad-import.ts': 'import { appVal } from "../../app/src/index.js";\nexport const bad = appVal;\n',
      'packages/app/src/dup-owner.ts': 'export const CanonicalToken = 2;\n',
    });

    const findings = runArchFitnessCheck(repo, []);
    expect(findings.some((f) => f.path === 'packages/core/src/bad-import.ts' && f.message.includes('Layer core forbids import'))).toBe(true);
    expect(findings.some((f) => f.path === 'packages/app/src/dup-owner.ts' && f.message.includes('Canonical owner violation: CanonicalToken'))).toBe(true);
    expect(findings.some((f) => f.path === 'packages/core/src/clean.ts')).toBe(false);
  });

  it('Demo #24 Bug 4: ContextPrewarmerEngine preserves coChangeHints when reuseCatalog + notes saturate 2200B budget', async () => {
    const repo = initGitRepo('w75-demo24-prewarm-', {
      'docs/ARCH.md': '# Arch\n\nType: standard\nStatus: current\nVersion: 1.0.0\n',
      'packages/pkg-01/src/index.ts': 'export function alphaOne(x: number): number { return x + 1; }\n',
      'packages/pkg-02/src/peer.ts': 'export function peerTwo(x: number): number { return x + 2; }\n',
    });
    for (let i = 1; i <= 5; i += 1) {
      writeFileSync(join(repo, 'packages/pkg-01/src/index.ts'), `export function alphaOne(x: number): number { return x + ${i}; }\n`);
      writeFileSync(join(repo, 'packages/pkg-02/src/peer.ts'), `export function peerTwo(x: number): number { return x + ${i}; }\n`);
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', `cochange ${i}`]);
    }

    const dbDir = makeTempDir('w75-demo24-prewarm-db-');
    const store = SqliteStateStore.open({ dbPath: join(dbDir, 'state.db') });
    openStores.push(store);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repo });

    // Saturate reuseCatalog (~1150B) + relevantNotes (~900B) so total > 2200B before eviction
    const bulkSrc = Array.from(
      { length: 30 },
      (_, idx) => `export function sharedWorkspaceHelper_${String(idx).padStart(2, '0')}(input: string, count: number): string { return input; }`,
    ).join('\n');
    writeFiles(repo, { 'packages/pkg-01/src/shared.ts': bulkSrc });
    engine.recordGreenExports(repo, ['packages/pkg-01/src/shared.ts']);
    for (let i = 0; i < 5; i += 1) {
      store.upsertLedgerNote(repo, {
        noteId: `ruling-sat-${i}`,
        kind: 'decision',
        scopePath: 'packages/pkg-01',
        title: `Alpha invariant #${i}`,
        summary: `Ensure alphaOne contract #${i} remains deterministic across all workspace packages and release bundles without drift.`,
        status: 'active',
      });
    }

    const pack = await engine.buildSubagentPack({
      runId: 'run-sat',
      unitId: 'u-alpha-01',
      repoRoot: repo,
      targetPaths: ['packages/pkg-01/src/index.ts'],
    });
    expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(pack.totalBytes).toBe(Buffer.byteLength(JSON.stringify(pack), 'utf8'));
    expect(pack.reuseCatalog.length).toBeGreaterThan(0);
    expect(pack.coChangeHints.length).toBeGreaterThanOrEqual(1);
    expect(pack.coChangeHints).toContain('packages/pkg-02/src/peer.ts');

    // Extreme tight budget still trims cleanly under Pass 2
    const tight = await engine.buildSubagentPack({
      runId: 'run-sat',
      unitId: 'u-alpha-01',
      repoRoot: repo,
      targetPaths: ['packages/pkg-01/src/index.ts'],
      maxBytes: 360,
    });
    expect(tight.totalBytes).toBeLessThanOrEqual(360);
    expect(tight.totalBytes).toBe(Buffer.byteLength(JSON.stringify(tight), 'utf8'));
  });
});
