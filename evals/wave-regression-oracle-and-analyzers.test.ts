/**
 * Grouped wave-regression suite: oracle argv gating and machine-report parsing,
 * native analyzer / tsc snapshot caches, arch-fitness coverage, context prewarm
 * floors, and the declaration-header / project-reference / CLI staged-check
 * analyzers.
 *
 * Consolidated from the per-wave audit/demo regression files (Wave 107):
 *   - wave73-audit-and-demo16-18-regression (W73-1..7, Demo #18 bugs 1-2)
 *   - wave75-audit-and-demo22-24-regression (W75-1..4, Demo #24 bugs 1-4)
 *   - wave76-audit-and-demo25-27-regression (W76-1..7, Demo #25-#27)
 *   - wave82-audit-and-demo43-45-regression (W82-01..03, Demo #43)
 *
 * Every test body below is carried over verbatim from its wave file (no assertion
 * was weakened or removed). The only mechanical adaptation is that wave82's two
 * byte-exact `git show` assertions use a raw (untrimmed) git helper, which is what
 * wave82's own harness returned; every other group uses the trimmed helper.
 */

import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  GitWorkspaceEngine,
  listDirtyPaths,
  parseMachineReport,
  PREWARM_PACK_MAX_BYTES,
  runArchFitnessCheck,
  runDiffGuard,
  runNativeAnalyzers,
  runOracleInPlace,
  runSqliteMigrations,
  SCHEMA_V1_SQL,
  SqliteStateStore,
  validateOracleArgv,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import {
  apply,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  executeBerryCommand,
  type DshContext,
  type DshToolExecution,
  type DshToolGuardDecision,
} from '../packages/dsh-host/src/index.js';
import { createMutatorVerifier } from '../extensions/dsh-berrycode-mutator/src/index.js';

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

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

const GIT_ID_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Wave Regression Test',
  GIT_AUTHOR_EMAIL: 'wave-regression@berrycode.local',
  GIT_COMMITTER_NAME: 'Wave Regression Test',
  GIT_COMMITTER_EMAIL: 'wave-regression@berrycode.local',
};

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: GIT_ID_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Raw (untrimmed) git used only by the wave82 byte-exact `git show` assertions,
 * which assert the exact blob text including its trailing newline.
 */
function gitRaw(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: GIT_ID_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Dual-mode repo seed, matching both call shapes the absorbed waves used:
 * - `initGitRepo(prefix, files)` creates a fresh temp dir named after `prefix`
 *   and returns its path (wave73/wave75);
 * - `initGitRepo(root)` initialises an existing empty dir (wave76/wave82).
 */
function initGitRepo(rootOrPrefix: string, files?: Record<string, string>): string {
  const dir = files === undefined ? rootOrPrefix : makeTempDir(rootOrPrefix);
  git(dir, ['init', '-b', 'main']);
  if (files !== undefined) writeFiles(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return files === undefined ? git(dir, ['rev-parse', 'HEAD']) : dir;
}

function makeDiff(relPath: string, lines: readonly string[]): string {
  return [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`, '@@ -1,6 +1,4 @@', ...lines].join('\n');
}

afterEach(() => {
  while (openStores.length > 0) openStores.pop()?.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("oracle argv, machine reports, and verification-chain semantics", () => {
  // ------------------------------------------------------------------
  // absorbed from wave73-audit-and-demo16-18-regression (9 tests)
  // ------------------------------------------------------------------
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
      expect(await call('berry_plan', {
        action: 'preflight', evidence: ['Fixture defines the chain verifier failure boundary'], blockingQuestions: [],
      })).toMatchObject({ ok: true, clarification: { status: 'closed' } });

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
      expect(await call1('berry_plan', {
        action: 'preflight', evidence: ['Fixture specifies sdk/control-ts as the oracle cwd'], blockingQuestions: [],
      })).toMatchObject({ ok: true, clarification: { status: 'closed' } });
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

describe("build-before-test, skip gates, submodule safety, and analyzer caches", () => {
  // ------------------------------------------------------------------
  // absorbed from wave75-audit-and-demo22-24-regression (6 tests)
  // ------------------------------------------------------------------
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

describe("tsc digest, analyzer edge cases, prewarm floors, and rollback pathspecs", () => {
  // ------------------------------------------------------------------
  // absorbed from wave76-audit-and-demo25-27-regression (9 tests)
  // ------------------------------------------------------------------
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
        const rep1 = runSqliteMigrations(db1, { dbPath: db1Path, targetVersion: 1 });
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
        const rep1Again = runSqliteMigrations(db1, { dbPath: db1Path, targetVersion: 1 });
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

describe("declaration headers, project references, arch-fitness globs, and CLI staged checks", () => {
  // ------------------------------------------------------------------
  // absorbed from wave82-audit-and-demo43-45-regression (7 tests)
  // ------------------------------------------------------------------
  it('W82-01: strips TS arrow headers with inline object return types, nested generics, and parenthesized param defaults without ReDoS', () => {
      const objReturnBypass = makeDiff('src/auth/token.ts', [
        '-export const verifyToken = (tok: string): { ok: boolean } => {',
        '-  if (!tok) throw new Error("missing");',
        '-  return { ok: true };',
        '+export const verifyToken = (tok: string): { ok: boolean } => {',
        '+  return { ok: true };',
        ' };',
      ]);
      const r1 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: objReturnBypass });
      expect(r1.ok).toBe(false);
      expect(r1.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      const nestedGenericBypass = makeDiff('src/auth/session.ts', [
        '-export const verifySession = async <T extends Record<string, unknown>>(req: T, cfg = getDefault()): Promise<{ ok: boolean; meta: { id: string } }> => {',
        '-  if (!req.sub) throw new Error("unauth");',
        '-  return { ok: true, meta: { id: "1" } };',
        '+export const verifySession = async <T extends Record<string, unknown>>(req: T, cfg = getDefault()): Promise<{ ok: boolean; meta: { id: string } }> => {',
        '+  return { ok: true, meta: { id: "1" } };',
        ' };',
      ]);
      const r2 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/session.ts'], diffText: nestedGenericBypass });
      expect(r2.ok).toBe(false);
      expect(r2.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      const pureRename = makeDiff('src/auth/token.ts', [
        '-export const verifyToken = <T extends Record<string, unknown>>(tok: T): { ok: boolean } => {',
        '+export const checkToken = <T extends Record<string, unknown>>(tok: T): { ok: boolean } => {',
        '   return { ok: true };',
        ' };',
      ]);
      const r3 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: pureRename });
      expect(r3.ok).toBe(true);
      expect(r3.findings).toEqual([]);

      // Inline single-line guard body after => must still be recognized as a real guard
      const inlineBodyRetained = makeDiff('src/auth/token.ts', [
        '-export const verifyToken = (tok: string): { ok: boolean } => { if (!tok) throw new Error("bad"); return { ok: true }; };',
        '+export const verifyToken = (tok: string): { ok: boolean } => verifyStrict(tok);',
      ]);
      const r4 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: inlineBodyRetained });
      expect(r4.ok).toBe(true);
    });

  it('W82-02: strips Python def headers with parenthesized defaults (FastAPI Depends) and PEP 695 generics', () => {
      const fastapiBypass = makeDiff('api/auth/handler.py', [
        '-async def handle(user: User = Depends(get_user), verify_sig: bool = False) -> VerifyResult:',
        '-    assert user.is_admin',
        '-    return {"ok": True}',
        '+async def handle(user: User = Depends(get_user), verify_sig: bool = False) -> VerifyResult:',
        '+    return {"ok": True}',
      ]);
      const r1 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/handler.py'], diffText: fastapiBypass });
      expect(r1.ok).toBe(false);
      expect(r1.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      const pep695Bypass = makeDiff('api/auth/generic.py', [
        '-def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
        '-    assert req is not None',
        '-    return True',
        '+def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
        '+    return True',
      ]);
      const r2 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/generic.py'], diffText: pep695Bypass });
      expect(r2.ok).toBe(false);
      expect(r2.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      const pep695Rename = makeDiff('api/auth/generic.py', [
        '-def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
        '+def run_handle[T](req: T, opts: tuple = ()) -> bool:',
        '     return True',
      ]);
      const r3 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/generic.py'], diffText: pep695Rename });
      expect(r3.ok).toBe(true);
    });

  it('W82-03: parseSparseCone fails closed on leading/trailing whitespace in info/sparse-checkout', async () => {
      const repo = makeTempDir('w82-sparse-ws-');
      writeFiles(repo, {
        'README.md': 'root\n',
        'src/app.ts': 'export const app = 1;\n',
        'secret/key.ts': 'export const secret = 1;\n',
      });
      initGitRepo(repo);
      gitRaw(repo, ['sparse-checkout', 'init', '--cone']);
      gitRaw(repo, ['sparse-checkout', 'set', 'src']);
      expect((await verifyGitControlPlane(repo)).ok).toBe(true);

      // Leading space on negation pattern makes Git fall back to non-cone matching; must fail closed!
      const spFile = join(repo, '.git', 'info', 'sparse-checkout');
      writeFileSync(spFile, '/*\n !/*/\n/src/\n', 'utf8');
      const badLead = await verifyGitControlPlane(repo);
      expect(badLead.ok).toBe(false);
      expect(badLead.detail).toContain('skip-worktree');

      // Trailing space on pattern also breaks canonical cone mode; must fail closed!
      writeFileSync(spFile, '/* \n!/*/\n/src/\n', 'utf8');
      const badTrail = await verifyGitControlPlane(repo);
      expect(badTrail.ok).toBe(false);
      expect(badTrail.detail).toContain('skip-worktree');
    });

  it('Demo #43 TS Project References: handles unbuilt composite refs, stale upstream .d.ts, and root solution tsconfig.json', async () => {
      const repo = makeTempDir('w82-tsrefs-');
      writeFiles(repo, {
        '.gitignore': 'node_modules/\n**/dist/\n*.tsbuildinfo\n',
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true,
            declaration: true, emitDeclarationOnly: true, baseUrl: '.',
            paths: { '@acme/core': ['packages/core/src/index.ts'], '@acme/billing': ['packages/billing/src/index.ts'] },
          },
        }, null, 2),
        'packages/core/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
          compilerOptions: { composite: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
        }, null, 2),
        'packages/billing/tsconfig.json': '// JSONC comment\n{\n  "extends": "../../tsconfig.base.json",\n  "compilerOptions": { "composite": true, "rootDir": "src", "outDir": "dist", },\n  "include": ["src/**/*.ts"],\n  "references": [{ "path": "../core" },],\n}\n',
        'packages/core/src/index.ts': 'export function fee(n: number): number { return n * 2; }\n',
        'packages/billing/src/index.ts': 'import { fee } from "@acme/core";\nexport const total: number = fee(10);\n',
      });
      mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
      symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));
      initGitRepo(repo);

      // detectNativeAnalyzers picks in-memory VFS SolutionBuilder (`node -e ... -- <cfg>`) for JSONC tsconfig with references, `-p --noEmit` for leaf without references
      const billingSpec = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']).find((s) => s.name === 'tsc');
      expect(billingSpec?.command).toBe('node');
      expect(billingSpec?.args.slice(-2)).toEqual(['--', 'packages/billing/tsconfig.json']);
      const coreSpecs = detectNativeAnalyzers(repo, ['packages/core/src/index.ts']);
      expect(coreSpecs.find((s) => s.name === 'tsc')?.args).toEqual(['-p', 'packages/core/tsconfig.json', '--noEmit']);

      // 1) Unbuilt composite refs pass cleanly (no TS6305!) with ZERO files emitted to disk
      const unbuilt = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
      expect(unbuilt.ok).toBe(true);
      expect(unbuilt.findings).toEqual([]);
      expect(gitRaw(repo, ['status', '--porcelain'])).toBe('');

      // 2) Upstream composite return-type change caught without manual `tsc -b` (no stale .d.ts blind spot!)
      writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): string { return String(n * 2); }\n', 'utf8');
      const stale = await runNativeAnalyzers(repo, ['packages/core/src/index.ts', 'packages/billing/src/index.ts']);
      expect(stale.ok).toBe(false);
      expect(stale.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);

      // Restore core and verify root solution tsconfig.json uses in-memory VFS SolutionBuilder and catches TS2322 even under same-ms mtime
      writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): number { return n * 2; }\n', 'utf8');
      writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
        files: [],
        references: [{ path: './packages/core' }, { path: './packages/billing' }],
      }, null, 2), 'utf8');
      const rootSolSpec = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']).find((s) => s.name === 'tsc');
      expect(rootSolSpec?.command).toBe('node');
      expect(rootSolSpec?.args.slice(-2)).toEqual(['--', 'tsconfig.json']);
      writeFileSync(join(repo, 'packages/billing/src/index.ts'), 'import { fee } from "@acme/core";\nexport const total: string = fee(10);\n', 'utf8');
      const solution = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
      expect(solution.ok).toBe(false);
      expect(solution.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
    });

  it('Demo #43 arch-fitness: scoped glob "@acme/billing/**" catches bare barrel & subpath imports in incremental and full-repo modes', () => {
      const repo = makeTempDir('w82-arch-glob-');
      writeFiles(repo, {
        '.berrycode/arch-manifest.yaml': [
          'layers:',
          '  - name: core',
          '    globs: ["packages/core/**"]',
          '    forbid_imports: ["@acme/billing/**"]',
          '',
        ].join('\n'),
        'packages/core/src/bare.ts': "import { calc } from '@acme/billing';\nexport const a = calc;\n",
        'packages/core/src/sub.ts': "import { sub } from '@acme/billing/internal';\nexport const b = sub;\n",
        'packages/core/src/sibling.ts': "import { ok } from '@acme/billing-v2';\nexport const c = ok;\n",
      });
      initGitRepo(repo);

      const inc = runArchFitnessCheck(repo, ['packages/core/src/bare.ts', 'packages/core/src/sub.ts', 'packages/core/src/sibling.ts']);
      expect(inc.map((f) => f.path).sort()).toEqual(['packages/core/src/bare.ts', 'packages/core/src/sub.ts']);

      const full = runArchFitnessCheck(repo);
      expect(full.map((f) => f.path).sort()).toEqual(['packages/core/src/bare.ts', 'packages/core/src/sub.ts']);
    });

  it('Demo #43 CLI berrycode check: catches staged-only (AM/MM) EMPTY_CATCH and SECURITY_GUARD_REGRESSION in index', async () => {
      const repo = makeTempDir('w82-cli-staged-');
      writeFiles(repo, {
        'src/auth/guard.ts': 'export function check(ok: boolean): void {\n  if (!ok) throw new Error("denied");\n}\n',
      });
      initGitRepo(repo);

      // 1) AM split: EMPTY_CATCH staged in index, working tree overwritten cleanly
      const stagedRel = 'src/slop.ts';
      writeFileSync(join(repo, stagedRel), 'export function f(): void { try { throw new Error("x"); } catch {} }\n', 'utf8');
      gitRaw(repo, ['add', stagedRel]);
      writeFileSync(join(repo, stagedRel), 'export function f(): number { return 1; }\n', 'utf8');
      const rAm = await runCli(['check'], { cwd: repo });
      expect(rAm.exitCode).toBe(1);
      expect(rAm.stdout).toContain('EMPTY_CATCH');
      gitRaw(repo, ['reset', 'HEAD', '--', stagedRel]);
      rmSync(join(repo, stagedRel), { force: true });

      // 2) MM split: SECURITY_GUARD_REGRESSION staged in index, working tree restored to HEAD
      writeFileSync(join(repo, 'src/auth/guard.ts'), 'export function check(_ok: boolean): void {\n  return;\n}\n', 'utf8');
      gitRaw(repo, ['add', 'src/auth/guard.ts']);
      writeFileSync(join(repo, 'src/auth/guard.ts'), 'export function check(ok: boolean): void {\n  if (!ok) throw new Error("denied");\n}\n', 'utf8');
      const rMm = await runCli(['check'], { cwd: repo });
      expect(rMm.exitCode).toBe(1);
      expect(rMm.stdout).toContain('SECURITY_GUARD_REGRESSION');
    });

  it('Demo #43 GitWorkspaceEngine: preserves MM human staged index on WT clobber, restores index on rogue git add/reset, and unstages newly agent-staged files', async () => {
      const repo = makeTempDir('w82-mm-rollback-');
      const dshHome = makeTempDir('w82-mm-dsh-');
      writeFiles(repo, {
        'src/human.ts': 'export const v = 0;\n',
        'src/locked.ts': 'export const locked = true;\n',
        'src/allowed.ts': 'export const ok = 1;\n',
      });
      initGitRepo(repo);

      // Stage v1 and leave v2 in working tree (MM)
      writeFileSync(join(repo, 'src/human.ts'), 'export const v = 1;\n', 'utf8');
      gitRaw(repo, ['add', 'src/human.ts']);
      writeFileSync(join(repo, 'src/human.ts'), 'export const v = 2;\n', 'utf8');

      const engine = new GitWorkspaceEngine({ dshHome });

      // Case A: rogue agent clobbers working tree only -> both index (v1) and WT (v2) preserved!
      const snap1 = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);
      writeFileSync(join(repo, 'src/human.ts'), 'export const v = 999;\n', 'utf8');
      const rec1 = await engine.reconcilePostDispatch({
        repoRoot: repo, snapshot: snap1, lockedPaths: ['src/locked.ts'], forbiddenGlobs: [], allowedWriteGlobs: ['src/allowed.ts'],
      });
      expect(rec1.ok).toBe(false);
      expect(readFileSync(join(repo, 'src/human.ts'), 'utf8')).toBe('export const v = 2;\n');
      expect(gitRaw(repo, ['show', ':src/human.ts'])).toBe('export const v = 1;\n');

      // Case B: rogue agent also runs `git add` on human.ts AND stages a locked file -> human.ts index restored to v1, locked.ts unstaged!
      const snap2 = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);
      writeFileSync(join(repo, 'src/human.ts'), 'export const v = 888;\n', 'utf8');
      gitRaw(repo, ['add', 'src/human.ts']);
      writeFileSync(join(repo, 'src/locked.ts'), 'export const locked = false;\n', 'utf8');
      gitRaw(repo, ['add', 'src/locked.ts']);
      const rec2 = await engine.reconcilePostDispatch({
        repoRoot: repo, snapshot: snap2, lockedPaths: ['src/locked.ts'], forbiddenGlobs: [], allowedWriteGlobs: ['src/allowed.ts'],
      });
      expect(rec2.ok).toBe(false);
      expect(readFileSync(join(repo, 'src/human.ts'), 'utf8')).toBe('export const v = 2;\n');
      expect(gitRaw(repo, ['show', ':src/human.ts'])).toBe('export const v = 1;\n');
      expect(readFileSync(join(repo, 'src/locked.ts'), 'utf8')).toBe('export const locked = true;\n');
      expect(gitRaw(repo, ['diff', '--cached', '--name-only']).trim()).toBe('src/human.ts');
    });

});
