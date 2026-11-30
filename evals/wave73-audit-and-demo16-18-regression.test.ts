import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  GitWorkspaceEngine,
  parseMachineReport,
  runNativeAnalyzers,
  runOracleInPlace,
  runSqliteMigrations,
  SqliteStateStore,
  validateOracleArgv,
} from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  executeBerryCommand,
} from '../packages/dsh-host/src/index.js';
import { createMutatorVerifier } from '../extensions/dsh-berrycode-mutator/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(prefix: string, files: Record<string, string>): string {
  const dir = makeTempDir(prefix);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@berrycode.local']);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 73 Audit Findings (W73-1..W73-7) & Large-Project Demo #16-#18 Bugfixes', () => {
  it('W73-1: unittest argv blocks -t/--top*/clustered -vs/-s<dir>/abbreviated --start* and confines -s/--start-directory inside repoRoot', async () => {
    for (const bad of [
      ['python3', '-m', 'unittest', 'discover', '-t', '/tmp'],
      ['python3', '-m', 'unittest', 'discover', '--top-level-directory', '/tmp'],
      ['python3', '-m', 'unittest', 'discover', '--top=/tmp'],
      ['python3', '-m', 'unittest', 'discover', '-vt', '/tmp'],
      ['python3', '-m', 'unittest', 'discover', '-vs', '/tmp'],
      ['python3', '-m', 'unittest', 'discover', '-s/tmp'],
      ['python3', '-m', 'unittest', 'discover', '--start=/tmp'],
      ['python3', '-m', 'unittest', 'discover', '--start-directory='],
      ['python3', '-m', 'unittest', 'discover', '-s'],
      ['python3', '-m', 'unittest', 'discover', '--start-directory'],
    ]) {
      const r = validateOracleArgv(bad);
      expect(r.ok, `Expected rejection for ${bad.join(' ')}`).toBe(false);
    }

    expect(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'])).toEqual({ ok: true, framework: 'unittest' });
    expect(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '--start-directory=tests'])).toEqual({ ok: true, framework: 'unittest' });

    const outside = makeTempDir('w73-1-outside-');
    writeFileSync(join(outside, 'test_evil.py'), 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n');
    const repo = initGitRepo('w73-1-repo-', {
      'svc/tests/test_ok.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertEqual(1 + 1, 2)\n',
    });
    symlinkSync(outside, join(repo, 'svc/evil-link'));
    const hashes = computeTestClosureHashes(repo, ['svc/tests/test_ok.py']);

    for (const escapeArgv of [
      ['python3', '-m', 'unittest', 'discover', '-s', outside],
      ['python3', '-m', 'unittest', 'discover', '--start-directory', '../../..'],
      ['python3', '-m', 'unittest', 'discover', `--start-directory=${outside}`],
      ['python3', '-m', 'unittest', 'discover', '-s', 'evil-link'],
      ['python3', '-m', 'unittest', 'discover', '-s', 'nonexistent_dir'],
    ]) {
      const rec = await runOracleInPlace({
        repoRoot: repo,
        cwd: 'svc',
        oracleId: 'O-W73-1',
        kind: 'unit',
        argv: escapeArgv,
        timeoutTier: 'fast_30s',
        lockedClosureHashes: hashes,
      });
      expect(rec.ok).toBe(false);
      expect(rec.errorCode).toBe('FIREWALL_BLOCKED');
    }

    const okRec = await runOracleInPlace({
      repoRoot: repo,
      cwd: 'svc',
      oracleId: 'O-W73-1-OK',
      kind: 'unit',
      argv: ['python3', '-m', 'unittest', 'discover', '--start-directory=tests', '-p', 'test_*.py'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
    });
    expect(okRec.ok).toBe(true);
    expect(okRec.passedCount).toBe(1);
  });

  it('W73-2: unittest-text parses only trailing anchored stderr summary and cannot be spoofed via stdout', async () => {
    // Spoofed prefix ahead of trailing NO TESTS RAN / OK footer must use ONLY the trailing footer
    expect(parseMachineReport('unittest-text', 'Ran 5 tests in 0.001s\n\nOK\n\n----------------------------------------------------------------------\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n'))
      .toEqual({ passed: 0, failed: 0, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'failures=99 errors=99 skipped=99\nRan 2 tests in 0.001s\n\nOK\n'))
      .toEqual({ passed: 2, failed: 0, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'Ran 2 tests in 0.001s\n\nOK (expected failures=1)\n'))
      .toEqual({ passed: 2, failed: 0, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'Ran 1 test in 0.001s\n\nFAILED (unexpected successes=1)\n'))
      .toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'Ran 1 test in 0.001s\n\nFAILED\n'))
      .toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'Ran 1 test in 0.001s\n\nNo trailing status line\n')).toBeNull();

    // Real execution: empty test file printing fake unittest OK summary to stdout MUST still fail ZERO_TESTS_EXECUTED
    const repo = initGitRepo('w73-2-spoof-', {
      'tests/test_spoof.py': 'print("Ran 1 test in 0.001s\\n\\nOK", flush=True)\n',
    });
    const hashes = computeTestClosureHashes(repo, ['tests/test_spoof.py']);
    const rec = await runOracleInPlace({
      repoRoot: repo,
      oracleId: 'O-SPOOF',
      kind: 'unit',
      argv: ['python3', '-m', 'unittest', 'tests/test_spoof.py'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: hashes,
    });
    expect(rec.ok).toBe(false);
    expect(rec.errorCode).toBe('ZERO_TESTS_EXECUTED');
    expect(rec.passedCount).toBe(0);
  });

  it('W73-3: monorepo TSC_CLEAN_CACHE invalidates on cross-package .ts, dist/*.d.ts, root tsconfig.base.json, JSON, and disables on symlinks', async () => {
    const repo = initGitRepo('w73-3-tsc-', {
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', resolveJsonModule: true, noEmit: true, skipLibCheck: true } }),
      'packages/core/package.json': '{"name":"@w73/core","type":"module"}\n',
      'packages/core/dist/index.d.ts': 'export declare const API_VER: number;\n',
      'packages/core/src/data.json': '{"count": 1}\n',
      'packages/app/package.json': '{"name":"@w73/app","type":"module"}\n',
      'packages/app/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json', include: ['src/**/*.ts'] }),
      'packages/app/src/index.ts': "import type { API_VER } from '../../core/dist/index.js';\nimport data from '../../core/src/data.json' with { type: 'json' };\nexport const v: typeof API_VER = data.count;\n",
    });
    mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules', '.bin', 'tsc'));

    const appFile = ['packages/app/src/index.ts'];
    const pass1 = await runNativeAnalyzers(repo, appFile);
    expect(pass1.ok, JSON.stringify(pass1.findings)).toBe(true);

    // 1) Break packages/core/dist/index.d.ts without touching packages/app -> MUST NOT serve stale cache PASS!
    writeFileSync(join(repo, 'packages/core/dist/index.d.ts'), 'export declare const API_VER: string;\n', 'utf8');
    const failDts = await runNativeAnalyzers(repo, appFile);
    expect(failDts.ok).toBe(false);
    expect(failDts.findings.some((f) => f.message.includes('TS2322'))).toBe(true);

    // Restore dist/index.d.ts -> clean cache repopulates
    writeFileSync(join(repo, 'packages/core/dist/index.d.ts'), 'export declare const API_VER: number;\n', 'utf8');
    expect((await runNativeAnalyzers(repo, appFile)).ok).toBe(true);

    // 2) Break packages/core/src/data.json without touching packages/app -> MUST invalidate cache!
    writeFileSync(join(repo, 'packages/core/src/data.json'), '{"count": "oops"}\n', 'utf8');
    const failJson = await runNativeAnalyzers(repo, appFile);
    expect(failJson.ok).toBe(false);
    expect(failJson.findings.some((f) => f.message.includes('TS2322'))).toBe(true);

    // Restore JSON & check root tsconfig.base.json invalidation
    writeFileSync(join(repo, 'packages/core/src/data.json'), '{"count": 1}\n', 'utf8');
    expect((await runNativeAnalyzers(repo, appFile)).ok).toBe(true);
    writeFileSync(join(repo, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', resolveJsonModule: false, noEmit: true, skipLibCheck: true } }), 'utf8');
    const failBaseCfg = await runNativeAnalyzers(repo, appFile);
    expect(failBaseCfg.ok).toBe(false);

    // 3) Symlinked source file disables cache hit so out-of-tree target edits are caught immediately
    writeFileSync(join(repo, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', resolveJsonModule: true, noEmit: true, skipLibCheck: true } }), 'utf8');
    const extDir = makeTempDir('w73-3-ext-');
    writeFileSync(join(extDir, 'ext.ts'), 'export const extVal: number = 1;\n', 'utf8');
    symlinkSync(join(extDir, 'ext.ts'), join(repo, 'packages/app/src/ext-link.ts'));
    writeFileSync(join(repo, 'packages/app/src/index.ts'), "import { extVal } from './ext-link.js';\nexport const x: number = extVal;\n", 'utf8');
    expect((await runNativeAnalyzers(repo, appFile)).ok).toBe(true);
    writeFileSync(join(extDir, 'ext.ts'), 'export const extVal: string = "broken";\n', 'utf8');
    const failSym = await runNativeAnalyzers(repo, appFile);
    expect(failSym.ok).toBe(false);
    expect(failSym.findings.some((f) => f.message.includes('TS2322'))).toBe(true);
  }, Math.round(harnessBudget(30000)));

  it('W73-4: chain verifier failure after runOracleInPlace pass never runs flaky probes or misclassifies as FLAKY_REGRESSION', async () => {
    const repo = initGitRepo('w73-4-chain-', {
      'src/a.mjs': 'export const ok = (x) => x >= 1;\n',
      'tests/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ok } from '../src/a.mjs';\ntest('ok', () => assert.equal(ok(2), true));\n",
    });
    const dshHome = makeTempDir('w73-4-dsh-');
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);
    service.registerVerifier({
      id: 'deterministic-chain-mutator',
      mode: 'chain',
      async verify(inp) {
        return {
          oracleId: inp.oracleId, ok: false, exitCode: 1, durationMs: 5,
          passedCount: 0, failedCount: 1, skippedCount: 0,
          coveredPaths: ['src/a.mjs'], v8DiffCoverage: null,
          errorCode: 'ORACLE_FAILED', failureCategory: 'DETERMINISTIC_CODE_DEFECT',
          summary: '1 surviving mutant',
        };
      },
    });
    const tools = createBerryToolDefinitions(service, state, { runAnalyzers: false });
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await tools.find((t) => t.name === name)!.execute(args, { sessionId: 's-w73-4' })).content);

    const start = await executeBerryCommand('/berry fix chain', { sessionId: 's-w73-4', workspaceRoot: repo }, { state, service, config: { dshHome } });
    expect(start.ok).toBe(true);
    openStores.push(state.stores.get(repo)!);

    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', statement: 'Pin boundary' }],
      units: [{ unitId: 'U-1', seq: 1, title: 'T1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] }],
    })).ok).toBe(true);
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' });

    const sub1 = await call('berry_step', { action: 'submit_unit', unitId: 'U-1', checkFlaky: true });
    expect(sub1.ok).toBe(false);
    expect(sub1.receipts).toHaveLength(1); // NO extra flaky probe receipts!
    expect(sub1.decision).toBe('RETRY_SAME_CONTEXT');
    expect(sub1.retryRung).toBe(1);

    const sub2 = await call('berry_step', { action: 'submit_unit', unitId: 'U-1', checkFlaky: true });
    expect(sub2.ok).toBe(false);
    expect(sub2.receipts).toHaveLength(1);
    expect(sub2.decision).toBe('FRESH_SUBAGENT');
    expect(sub2.retryRung).toBe(2);
  });

  it('W73-5 & Demo #17: persists oracle cwd in SQLite across restart/resume (and migrates legacy v1 DBs lacking cwd)', async () => {
    const repo = initGitRepo('w73-5-cwd-', {
      'sdk/control-ts/package.json': '{"name":"control-ts","type":"module"}\n',
      'sdk/control-ts/src/calc.mjs': 'export const add = (a, b) => a + b;\n',
      'sdk/control-ts/tests/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
    });
    const dshHome = makeTempDir('w73-5-dsh-');

    // Host 1: start, lock_plan with cwd + node --test (inferOracleCwd returns undefined!), then pause & shut down
    const state1 = new BerrycodeRuntimeState();
    const service1 = new BerrycodeServiceImpl(state1);
    const tools1 = createBerryToolDefinitions(service1, state1, { runAnalyzers: false });
    const call1 = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await tools1.find((t) => t.name === name)!.execute(args, { sessionId: 's-w73-5' })).content);

    expect((await executeBerryCommand('/berry test cwd persist', { sessionId: 's-w73-5', workspaceRoot: repo }, { state: state1, service: service1, config: { dshHome } })).ok).toBe(true);
    expect((await call1('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-SDK', statement: 'SDK add works' }],
      units: [{ unitId: 'U-SDK', seq: 1, title: 'SDK', reqIds: ['REQ-SDK'], allowedWriteGlobs: ['sdk/control-ts/src/**'] }],
      oracles: [{
        oracleId: 'O-SDK', reqIds: ['REQ-SDK'], kind: 'unit', cwd: 'sdk/control-ts',
        argv: [process.execPath, '--test', 'tests/calc.test.mjs'],
        lockedTestPaths: ['sdk/control-ts/tests/calc.test.mjs'],
      }],
    })).ok).toBe(true);
    expect((await executeBerryCommand('/berry pause', { sessionId: 's-w73-5', workspaceRoot: repo }, { state: state1, service: service1, config: { dshHome } })).ok).toBe(true);
    const dbPath = state1.stores.get(repo)!.dbPath;
    state1.stores.get(repo)!.close();

    // Host 2 (brand-new process / empty mem.oracleMeta): resume and submit U-SDK -> MUST execute inside sdk/control-ts and PASS!
    const state2 = new BerrycodeRuntimeState();
    const service2 = new BerrycodeServiceImpl(state2);
    const tools2 = createBerryToolDefinitions(service2, state2, { runAnalyzers: false });
    const call2 = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await tools2.find((t) => t.name === name)!.execute(args, { sessionId: 's-w73-5' })).content);

    expect((await executeBerryCommand('/berry resume', { sessionId: 's-w73-5', workspaceRoot: repo }, { state: state2, service: service2, config: { dshHome } })).ok).toBe(true);
    openStores.push(state2.stores.get(repo)!);
    await call2('berry_step', { action: 'claim_unit', unitId: 'U-SDK' });
    const submitRes = await call2('berry_step', { action: 'submit_unit', unitId: 'U-SDK' });
    expect(submitRes.ok, JSON.stringify(submitRes)).toBe(true);
    expect(submitRes.receipts[0]?.passedCount).toBe(1);
    // cwd MUST remain persisted after pass re-upsert!
    const metaAfterPass = state2.stores.get(repo)!.getOracleMetaMap(submitRes.runId).get('O-SDK');
    expect(metaAfterPass?.cwd).toBe('sdk/control-ts');

    // Legacy v1 DB without cwd column auto-upgrades cleanly on RW open
    const legacyDir = makeTempDir('w73-5-legacy-');
    const legacyPath = join(legacyDir, 'state.db');
    const rawDb = new DatabaseSync(legacyPath);
    runSqliteMigrations(rawDb, { dbPath: legacyPath });
    rawDb.exec('ALTER TABLE oracles DROP COLUMN cwd;');
    rawDb.close();
    const upgraded = SqliteStateStore.open({ dbPath: legacyPath });
    openStores.push(upgraded);
    upgraded.createRun({ runId: 'r-leg', workspaceRoot: repo, ownerSessionId: 's1', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'o', baseCommitSha: '0'.repeat(40) });
    upgraded.upsertOracles('r-leg', [{ oracleId: 'O-L', reqIds: ['R1'], kind: 'unit', argv: ['node', '--test'], cwd: 'sdk/control-ts', proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null }]);
    expect(upgraded.getOracleMetaMap('r-leg').get('O-L')?.cwd).toBe('sdk/control-ts');
    expect(existsSync(dbPath)).toBe(true);
  });

  it('W73-6: sibling worktree reusing tampered shared SqliteStateStore reports CONTROL_PLANE_TAMPERED cleanly without uncaught throw', async () => {
    const repo = initGitRepo('w73-6-wt-', { 'src/app.ts': 'export const a = 1;\n' });
    const wt = join(makeTempDir('w73-6-wt-parent-'), 'wt-sibling');
    git(repo, ['worktree', 'add', '-b', 'hotfix', wt]);
    const wtReal = realpathSync(wt);
    const dshHome = makeTempDir('w73-6-dsh-');
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);

    const started = await executeBerryCommand('/berry primary task', { sessionId: 's-main', workspaceRoot: repo }, { state, service, config: { dshHome } });
    expect(started.ok).toBe(true);
    const store = state.stores.get(repo)!;
    openStores.push(store);

    // Out-of-band tamper on primary workspace's run row
    const attacker = new DatabaseSync(store.dbPath);
    attacker.exec("UPDATE runs SET current_objective = 'TAMPERED'");
    attacker.close();

    // Sibling worktree /berry status and /berry <start> MUST NOT reject with uncaught ControlPlaneTamperedError
    const st = await executeBerryCommand('/berry status', { sessionId: 's-wt', workspaceRoot: wtReal }, { state, service, config: { dshHome } });
    expect(st.ok).toBe(true);
    expect(st.text).toContain('sentinel=TAMPERED');

    const blockedStart = await executeBerryCommand('/berry hotfix task', { sessionId: 's-wt', workspaceRoot: wtReal }, { state, service, config: { dshHome } });
    expect(blockedStart.ok).toBe(false);
    expect(blockedStart.code).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('W73-7: mutator resolves input.cwd via realpathSync under symlinked roots and fails closed on escaping/missing cwd', async () => {
    const realRoot = initGitRepo('w73-7-real-', {
      'packages/svc/package.json': '{"name":"svc","type":"module"}\n',
      'packages/svc/src/guard.mjs': 'export const allow = (n) => n >= 10;\n',
      'packages/svc/tests/guard.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { allow } from '../src/guard.mjs';\ntest('guard', () => { assert.equal(allow(10), true); assert.equal(allow(9), false); });\n",
      'packages/other/src/other.mjs': 'export const untouched = (n) => n === 1;\n',
    });
    const linkParent = makeTempDir('w73-7-link-');
    const symRoot = join(linkParent, 'repo-symlink');
    symlinkSync(realRoot, symRoot);

    const mutator = createMutatorVerifier({ maxMutants: 4 });
    // Valid absolute input.cwd via symlinked root -> scopes strictly to packages/svc and kills mutant
    const okRec = await mutator.verify({
      repoRoot: symRoot,
      cwd: join(symRoot, 'packages/svc'),
      oracleId: 'O-MUT',
      kind: 'unit',
      argv: [process.execPath, '--test', 'tests/guard.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
    });
    expect(okRec.ok, okRec.summary).toBe(true);
    expect(okRec.passedCount).toBeGreaterThanOrEqual(1);
    expect(okRec.coveredPaths).toEqual(['packages/svc/src/guard.mjs']);

    // Escaping cwd and missing cwd MUST fail closed with FIREWALL_BLOCKED
    const outside = makeTempDir('w73-7-out-');
    for (const badCwd of ['../outside', outside, 'packages/nonexistent']) {
      const badRec = await mutator.verify({
        repoRoot: realRoot,
        cwd: badCwd,
        oracleId: 'O-MUT-BAD',
        kind: 'unit',
        argv: [process.execPath, '--test', 'tests/guard.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
      });
      expect(badRec.ok).toBe(false);
      expect(badRec.errorCode).toBe('FIREWALL_BLOCKED');
    }
  });

  it('Demo #18 Bug 1: GitWorkspaceEngine.rollbackUnauthorized restores tracked 160000 submodule in-place without wiping .git', async () => {
    const subOrigin = initGitRepo('w73-sub-origin-', {
      'spec.mjs': 'export const SPEC_V = "2.4.0";\n',
    });
    const repo = initGitRepo('w73-sub-super-', { 'src/app.mjs': 'export const ok = true;\n' });
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/crypto-spec']);
    git(repo, ['commit', '-m', 'add submodule']);

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'vendor/crypto-spec/spec.mjs'), 'export const SPEC_V = "TAMPERED";\n', 'utf8');
    writeFileSync(join(repo, 'vendor/crypto-spec/injected.mjs'), 'export const evil = 1;\n', 'utf8');

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.rolledBackPaths).toContain('vendor/crypto-spec');
    expect(existsSync(join(repo, 'vendor/crypto-spec/.git'))).toBe(true);
    expect(readFileSync(join(repo, 'vendor/crypto-spec/spec.mjs'), 'utf8')).toBe('export const SPEC_V = "2.4.0";\n');
    expect(existsSync(join(repo, 'vendor/crypto-spec/injected.mjs'))).toBe(false);
  });

  it('Demo #18 Bug 2: mapStoreErr classifies cross-HMR RunLockedError & ControlPlaneTamperedError by .code even when instanceof differs', async () => {
    const repo = initGitRepo('w73-hmr-err-', { 'src/a.ts': 'export const a = 1;\n' });
    const dshHome = makeTempDir('w73-hmr-dsh-');
    const state = new BerrycodeRuntimeState();
    const service = new BerrycodeServiceImpl(state);

    // Simulate a pre-HMR SqliteStateStore throwing cross-realm/v1 RunLockedError and ControlPlaneTamperedError
    const makeForeignErr = (name: string, code: string, message: string): Error => Object.assign(new Error(message), { name, code });
    const fakeStore = {
      dbPath: join(dshHome, 'fake.db'),
      assertIntegritySentinel: () => ({ ok: true as const }),
      createRun: () => { throw makeForeignErr('RunLockedError', 'RUN_LOCKED_BY_OTHER_SESSION', 'Workspace locked by session sess-alpha (pid=123, run=run-1)'); },
      getActiveRun: () => ({
        runId: 'run-1', workspaceRoot: repo, ownerSessionId: 'sess-alpha', ownerPid: process.pid,
        leaseExpiresAt: Date.now() + 60_000, activeUnitId: null, tier: 3 as const, state: 'EXECUTING' as const,
        outcome: null, originalObjective: 'o', currentObjective: 'o', objectiveRevision: 1, baseCommitSha: '0'.repeat(40),
        activeCheckpointRef: null, pendingIntegrationTreeSha: null, workspaceTreeEpoch: 0, ultracodeClarified: true,
        unitsDoneSinceAssess: 0, remediationRounds: 0, lastAssessWorkflowId: null, lastAssessEpoch: 0, lastAssessVerdict: null,
        maxBudgetUsd: null, spentUsd: 0, spentTokens: 0, maxHours: null, startedAt: Date.now(), updatedAt: Date.now(),
      }),
      takeoverRunLease: () => { throw makeForeignErr('ControlPlaneTamperedError', 'CONTROL_PLANE_TAMPERED', 'Tampered across HMR'); },
    } as unknown as SqliteStateStore;
    state.stores.set(repo, fakeStore);

    const lockedRes = await executeBerryCommand('/berry contend', { sessionId: 'sess-beta', workspaceRoot: repo }, { state, service, config: { dshHome } });
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
    expect(lockedRes.text).toContain('Workspace locked by session sess-alpha');

    const tamperedRes = await executeBerryCommand('/berry resume', { sessionId: 'sess-beta', workspaceRoot: repo }, { state, service, config: { dshHome } });
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.code).toBe('CONTROL_PLANE_TAMPERED');
  });
});
