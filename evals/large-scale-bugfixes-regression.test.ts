import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  parseMachineReport,
  runNativeAnalyzers,
  runOracleInPlace,
  SqliteStateStore,
  validateOracleArgv,
} from '../packages/engines/src/index.js';
import {
  apply as applyHost,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
  executeBerryCommand,
  HMR_RETAINER_SYMBOL,
  name as hostPluginName,
  runHostAssessmentWorkflow,
  type DshCommandDefinition,
  type DshContext,
  type DshSessionEvent,
} from '../packages/dsh-host/src/index.js';
import { seedClosedClarification } from '../packages/dsh-host/tests/clarification-fixture.js';
import { createMutatorVerifier } from '../extensions/dsh-berrycode-mutator/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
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
  git(dir, ['config', 'user.email', 'test@local']);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function parseTool(res: { readonly content: string }): Record<string, unknown> {
  return JSON.parse(res.content) as Record<string, unknown>;
}

afterEach(() => {
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* closed */ }
  }
  const retained = (globalThis as Record<PropertyKey, Map<string, { state?: BerrycodeRuntimeState }> | undefined>)[HMR_RETAINER_SYMBOL];
  retained?.get(hostPluginName)?.state?.disposeAllStores();
  retained?.delete(hostPluginName);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

// Every case here drives real git / node / tsc / SQLite work, so the inherited
// 15s vitest default is infrastructure budget, not a behaviour assertion. Each
// case routes its safety-net timeout through the single-source harnessBudget:
// 2x locally, scaled by the CI machine factor. Never a bare constant.
describe('Large-Scale 9-Bug Regression Suite', () => {
  it('Bug 1: filters gitignored dist/*.js from submit_unit, /berry review, reuse catalog, and prewarm pack', async () => {
    const repo = initGitRepo('berry-bug1-', {
      '.gitignore': 'dist/\nnode_modules/\n',
      'packages/kernel/src/money.ts': 'export function formatMoneyCents(cents: number): string { return `$${(cents / 100).toFixed(2)}`; }\n',
      'packages/kernel/tests/money.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('money', () => { assert.equal(1 + 1, 2); });\n",
    });
    const dshHome = makeTempDir('berry-bug1-dsh-');
    mkdirSync(join(repo, 'dist'), { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      const id = String(i).padStart(2, '0');
      writeFileSync(
        join(repo, `dist/bundle-${id}.js`),
        `export function compiledBundleHelper${id}(payload, opts) { return [payload, opts]; }\n`,
        'utf8',
      );
    }
    writeFileSync(
      join(repo, 'packages/kernel/src/money.ts'),
      'export function formatMoneyCents(cents: number): string { return `$${(cents / 100).toFixed(2)}`; }\nexport const MONEY_PRECISION = 2;\n',
      'utf8',
    );

    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    const state = new BerrycodeRuntimeState();
    state.stores.set(repo, store);
    const service = new BerrycodeServiceImpl(state);
    const runId = 'run-bug1';
    const sessionId = 'sess-bug1';
    store.createRun({
      runId, workspaceRoot: repo, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
      tier: 2, state: 'SCOPING', originalObjective: 'Filter gitignored dist', baseCommitSha: git(repo, ['rev-parse', 'HEAD']),
    });
    state.latchSessionRun(sessionId, runId, repo, 2);

    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
    let recordedPaths: readonly string[] = [];
    const tools = createBerryToolDefinitions(service, state, {
      runAnalyzers: false,
      onUnitVerified: (_rid, _uid, ws, paths) => {
        recordedPaths = paths ?? [];
        prewarmer.recordGreenExports(ws, recordedPaths);
      },
    });
    const call = async (toolName: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === toolName)!.execute(args, { token: 't', name: toolName, arguments: args, sessionId, cwd: repo });

    expect((await call('berry_plan', { action: 'preflight', evidence: ['Fixture specifies the money and notification contracts'], blockingQuestions: [] })).isError).toBe(false);
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Money helper' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['packages/kernel/**'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'packages/kernel/tests/money.test.mjs'], lockedTestPaths: ['packages/kernel/tests/money.test.mjs'] }],
    })).isError).toBe(false);
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(sub.isError).toBe(false);
    expect(recordedPaths).toContain('packages/kernel/src/money.ts');
    expect(recordedPaths.some((p) => p.startsWith('dist/'))).toBe(false);

    // Even direct recordGreenExports with dist/*.js ignores dist/
    prewarmer.recordGreenExports(repo, ['dist/bundle-00.js', 'packages/kernel/src/money.ts']);
    const catalog = prewarmer.compileSliceReuseCatalog(runId);
    expect(catalog).toContain('packages/kernel/src/money.ts');
    expect(catalog).toContain('formatMoneyCents');
    expect(catalog).not.toContain('dist/bundle-');

    // buildSubagentPack filters dist/* out of targetPaths so unit-relevant ledger notes are not crowded out
    store.upsertLedgerNote(repo, {
      noteId: 'dec-money', kind: 'decision', scopePath: 'packages/kernel/src/money.ts',
      title: 'Money rounding', summary: 'Use integer cents arithmetic for money formatting', status: 'active',
    });
    const pack = await prewarmer.buildSubagentPack({
      repoRoot: repo, runId, unitId: 'U-2',
      targetPaths: ['dist/bundle-00.js', 'dist/bundle-01.js', 'dist/bundle-02.js', 'packages/kernel/src/money.ts'],
    });
    expect(pack.reuseCatalog).toContain('formatMoneyCents');
    expect(pack.relevantNotes.some((n) => n.includes('Money rounding'))).toBe(true);
  }, Math.round(harnessBudget(15_000)));

  it('Bug 2 & 3: uncapped 6-package tsconfig discovery catches #6 TS2322 via CLI check, caches clean tsc digests, and scopes submit_unit analyzers', async () => {
    const pkgs = [
      'apps/api-server',
      'apps/web-dashboard',
      'packages/analytics',
      'packages/auth',
      'packages/billing',
      'packages/kernel',
    ];
    const files: Record<string, string> = {};
    for (const pkg of pkgs) {
      files[`${pkg}/tsconfig.json`] = JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src/**/*.ts'],
      });
      files[`${pkg}/src/index.ts`] = `export const name = ${JSON.stringify(pkg)};\n`;
    }
    const repo = initGitRepo('berry-bug23-', files);
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));

    // Dirty all 6 packages, with a real TS2322 error in #6 (packages/kernel)
    for (const pkg of pkgs) {
      writeFileSync(
        join(repo, `${pkg}/src/index.ts`),
        pkg === 'packages/kernel'
          ? 'export const brokenCount: number = "not-a-number";\n'
          : `export const ok = ${JSON.stringify(pkg)};\n`,
        'utf8',
      );
    }
    const dirtyTs = pkgs.map((p) => `${p}/src/index.ts`);
    const detected = detectNativeAnalyzers(repo, dirtyTs);
    expect(detected.map((s) => s.args[1])).toEqual(pkgs.map((p) => `${p}/tsconfig.json`).sort());

    // Compiled CLI `berrycode check` MUST fail (exit 1) and report TS2322 in packages/kernel/src/index.ts
    const cliFail = spawnSync(process.execPath, ['--no-warnings', CLI_BIN, 'check'], { cwd: repo, encoding: 'utf8' });
    expect(cliFail.status).toBe(1);
    expect(cliFail.stdout).toContain('packages/kernel/src/index.ts');
    expect(cliFail.stdout).toContain('TS2322');

    // Fix packages/kernel -> all 6 pass, and second runNativeAnalyzers hits clean-digest cache
    writeFileSync(join(repo, 'packages/kernel/src/index.ts'), 'export const fixedCount: number = 42;\n', 'utf8');
    const pass1 = await runNativeAnalyzers(repo, dirtyTs);
    expect(pass1.ok).toBe(true);
    expect(pass1.analyzersRun).toContain('tsc');
    const pass2 = await runNativeAnalyzers(repo, dirtyTs);
    expect(pass2.ok).toBe(true);
    expect(pass2.analyzersRun).toContain('tsc');
    expect(pass2.durationMs).toBeLessThan(Math.max(pass1.durationMs, 150));

    // Break packages/kernel again -> cache MUST invalidate immediately and report TS2322
    writeFileSync(join(repo, 'packages/kernel/src/index.ts'), 'export const brokenAgain: number = "oops";\n', 'utf8');
    const failAfterCache = await runNativeAnalyzers(repo, dirtyTs);
    expect(failAfterCache.ok).toBe(false);
    expect(failAfterCache.findings.some((f) => f.path === 'packages/kernel/src/index.ts' && f.message.includes('TS2322'))).toBe(true);
  }, Math.round(harnessBudget(30000)));

  it('Bug 4 & 5: chains Rung-5 mutator after runOracleInPlace (preserving V8 coverage & closure hashes), merges receipts, and skips out-of-scope polyglot/TS units', async () => {
    const repo = initGitRepo('berry-bug45-', {
      'services/edge-ts/package.json': '{"name":"edge-ts","type":"module"}\n',
      'services/edge-ts/src/guard.mjs': 'export function allow(n, min = 3) { return n >= min; }\n',
      'services/edge-ts/tests/guard.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { allow } from '../src/guard.mjs';",
        "test('pins >= boundary', () => { assert.equal(allow(3, 3), true); assert.equal(allow(2, 3), false); });",
        '',
      ].join('\n'),
      'services/notify-ts/package.json': '{"name":"notify-ts","type":"module"}\n',
      'services/notify-ts/src/notify.mjs': 'export function send(x) { return x === "ok"; }\n',
      'services/notify-ts/tests/notify.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { send } from '../src/notify.mjs';",
        "test('notify', () => { assert.equal(send('ok'), true); });",
        '',
      ].join('\n'),
      'services/ml-py/tests/test_score.py': [
        'import unittest',
        'class ScoreTest(unittest.TestCase):',
        '    def test_ok(self):',
        '        self.assertEqual(2 + 2, 4)',
        '',
      ].join('\n'),
    });
    const dshHome = makeTempDir('berry-bug45-dsh-');
    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    const state = new BerrycodeRuntimeState();
    state.stores.set(repo, store);
    const service = new BerrycodeServiceImpl(state);
    const runId = 'run-bug45';
    const sessionId = 'sess-bug45';
    store.createRun({
      runId, workspaceRoot: repo, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
      tier: 2, state: 'SCOPING', originalObjective: 'Chain mutator + polyglot scope', baseCommitSha: git(repo, ['rev-parse', 'HEAD']),
    });
    state.latchSessionRun(sessionId, runId, repo, 2);

    // Mount global mutator targeting services/edge-ts/src/guard.mjs
    service.registerVerifier(createMutatorVerifier({ targetPaths: ['services/edge-ts/src/guard.mjs'], maxMutants: 4 }));

    const tools = createBerryToolDefinitions(service, state, { runAnalyzers: false });
    const call = async (toolName: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === toolName)!.execute(args, { token: 't', name: toolName, arguments: args, sessionId, cwd: repo });

    expect((await call('berry_plan', { action: 'preflight', evidence: ['Fixture specifies the money and notification contracts'], blockingQuestions: [] })).isError).toBe(false);
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [
        { reqId: 'REQ-EDGE', kind: 'REQ', statement: 'Edge guard' },
        { reqId: 'REQ-NOTIFY', kind: 'REQ', statement: 'Notify service' },
        { reqId: 'REQ-PY', kind: 'REQ', statement: 'Python scorer' },
      ],
      units: [
        { unitId: 'U-EDGE', kind: 'task', seq: 1, reqIds: ['REQ-EDGE'], allowedWriteGlobs: ['services/edge-ts/src/**'] },
        { unitId: 'U-NOTIFY', kind: 'task', seq: 2, reqIds: ['REQ-NOTIFY'], allowedWriteGlobs: ['services/notify-ts/src/**'] },
        { unitId: 'U-PY', kind: 'task', seq: 3, reqIds: ['REQ-PY'], allowedWriteGlobs: ['services/ml-py/**'] },
      ],
      oracles: [
        { oracleId: 'O-EDGE', reqIds: ['REQ-EDGE'], kind: 'unit', argv: [process.execPath, '--test', 'services/edge-ts/tests/guard.test.mjs'], lockedTestPaths: ['services/edge-ts/tests/guard.test.mjs'] },
        { oracleId: 'O-NOTIFY', reqIds: ['REQ-NOTIFY'], kind: 'unit', argv: [process.execPath, '--test', 'services/notify-ts/tests/notify.test.mjs'], lockedTestPaths: ['services/notify-ts/tests/notify.test.mjs'] },
        { oracleId: 'O-PY', reqIds: ['REQ-PY'], kind: 'unit', cwd: 'services/ml-py', argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], lockedTestPaths: ['services/ml-py/tests/test_score.py'] },
      ],
    })).isError).toBe(false);

    // 1) U-EDGE runs built-in runOracleInPlace (collecting V8 coverage!) AND chains mutator Rung-5 -> merged receipt!
    await call('berry_step', { action: 'claim_unit', unitId: 'U-EDGE' });
    writeFileSync(join(repo, 'services/edge-ts/src/guard.mjs'), 'export function allow(n, min = 3) { return n >= min; } // W103\n');
    const edgeRes = parseTool(await call('berry_step', { action: 'submit_unit', unitId: 'U-EDGE' }));
    expect(edgeRes.ok).toBe(true);
    const edgeReceipt = (edgeRes.receipts as Record<string, unknown>[])[0]!;
    expect(edgeReceipt.v8DiffCoverage).not.toBeNull();
    expect(Number(edgeReceipt.v8DiffCoverage)).toBeGreaterThan(0);
    expect(String(edgeReceipt.summary)).toContain('Oracle passed (1 passed)');
    expect(String(edgeReceipt.summary)).toContain('0 survived');

    // 2) U-NOTIFY is a different TS service -> mutator skips out-of-scope edge-ts target instead of false survivor!
    await call('berry_step', { action: 'claim_unit', unitId: 'U-NOTIFY' });
    writeFileSync(join(repo, 'services/notify-ts/src/notify.mjs'), 'export function send(x) { return x === "ok"; } // W103\n');
    const notifyRes = parseTool(await call('berry_step', { action: 'submit_unit', unitId: 'U-NOTIFY' }));
    expect(notifyRes.ok).toBe(true);
    const notifyReceipt = (notifyRes.receipts as Record<string, unknown>[])[0]!;
    expect(Number(notifyReceipt.v8DiffCoverage)).toBeGreaterThan(0);
    expect(String(notifyReceipt.summary)).toContain('skipped');

    // 3) U-PY runs real python3 -m unittest with subdirectory cwd -> mutator skips non-JS/TS oracle cleanly!
    const hasPy = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
    if (hasPy) {
      await call('berry_step', { action: 'claim_unit', unitId: 'U-PY' });
      writeFileSync(join(repo, 'services/ml-py/score.py'), 'def score(x):\n    return x\n');
      const pyRes = parseTool(await call('berry_step', { action: 'submit_unit', unitId: 'U-PY' }));
      expect(pyRes.ok).toBe(true);
      const pyReceipt = (pyRes.receipts as Record<string, unknown>[])[0]!;
      expect(pyReceipt.passedCount).toBe(1);
    }
  }, Math.round(harnessBudget(20000)));

  it('Bug 6: mid-execution T3 A4 recovery does not bump remediationRounds or trip duplicateGap on consecutive crashes', async () => {
    const repo = initGitRepo('berry-bug6-', { 'src/app.ts': 'export const ok = 1;\n' });
    const dshHome = makeTempDir('berry-bug6-dsh-');
    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    const state = new BerrycodeRuntimeState();
    state.stores.set(repo, store);
    const runId = 'run-bug6';
    store.createRun({
      runId, workspaceRoot: repo, ownerSessionId: 's-1', ownerPid: process.pid, leaseMs: 60_000,
      tier: 3, state: 'EXECUTING', originalObjective: 'Recovery stability', baseCommitSha: git(repo, ['rev-parse', 'HEAD']),
    });
    store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Unfinished unit', revisionIntroduced: 1 }]);
    store.upsertUnits(runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Work', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
    store.upsertOracles(runId, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null }]);

    const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
    const emit = (ev: DshSessionEvent) => { for (const fn of listeners.get('session/event') ?? []) fn(ev); };
    const wfEngine = {
      start: async () => {
        emit({ type: 'tool/executed', agentId: 'a1', toolName: 'read', payload: { callId: `c1-${Math.random()}` } });
        emit({ type: 'tool/executed', agentId: 'a2', toolName: 'grep', payload: { callId: `c2-${Math.random()}` } });
        return {
          id: `wf-rec-${Math.random().toString(36).slice(2, 6)}`,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'CONTINUE',
            requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/app.ts:1', gap: 'U-1 not yet completed' }],
            evidenceAudit: { allOraclesProvenAndFresh: false, blockingFindings: [] },
            planMandatedDefects: [],
            remediationTasks: [],
          }),
        };
      },
    };
    const ctx = {
      get: (k: string) => (k === 'workflowEngine' ? wfEngine : undefined),
      on: (event: string, fn: (...a: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); };
      },
      workflowEngine: wfEngine,
    } as unknown as DshContext;

    const r1 = await runHostAssessmentWorkflow(ctx, { state, store }, { runId, workspaceRoot: repo, checkpoint: 'recovery', recoveryDrift: true });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.paused).toBe(false);
      expect(r1.remediationRounds).toBe(0);
    }

    // Second consecutive crash before completing U-1 must NOT trip duplicateGap / REMEDIATION_LIMIT_REACHED
    const r2 = await runHostAssessmentWorkflow(ctx, { state, store }, { runId, workspaceRoot: repo, checkpoint: 'recovery', recoveryDrift: true });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.paused).toBe(false);
      expect(r2.remediationRounds).toBe(0);
      expect(r2.pauseReason).toBeUndefined();
    }
    expect(store.getActiveRun(repo)?.state).toBe('EXECUTING');
  }, Math.round(harnessBudget(15_000)));

  it('Bug 7: validateOracleArgv & parseMachineReport support python3 -m unittest and runOracleInPlace enforces contained cwd', async () => {
    expect(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'])).toEqual({ ok: true, framework: 'unittest' });
    expect(validateOracleArgv(['python3', '-c', 'print(1)'])).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    expect(parseMachineReport('unittest-text', '...\n----------------------------------------------------------------------\nRan 3 tests in 0.002s\n\nOK\n')).toEqual({ passed: 3, failed: 0, skipped: 0 });
    expect(parseMachineReport('unittest-text', 'Ran 4 tests in 0.004s\n\nFAILED (failures=1, errors=1, skipped=1)\n')).toEqual({ passed: 1, failed: 2, skipped: 1 });
    expect(parseMachineReport('unittest-text', 'Ran 0 tests in 0.000s\n\nOK\n')).toEqual({ passed: 0, failed: 0, skipped: 0 });

    const repo = initGitRepo('berry-bug7-', {
      'services/py-svc/tests/test_math.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_add(self): self.assertEqual(1 + 1, 2)\n',
    });
    const escaped = await runOracleInPlace({
      repoRoot: repo,
      cwd: '../outside',
      oracleId: 'O-ESC',
      kind: 'unit',
      argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: '',
    });
    expect(escaped.ok).toBe(false);
    expect(escaped.errorCode).toBe('FIREWALL_BLOCKED');

    if (spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0) {
      const ok = await runOracleInPlace({
        repoRoot: repo,
        cwd: 'services/py-svc',
        oracleId: 'O-PY-CWD',
        kind: 'unit',
        argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: {},
        candidateTreeDigest: '',
      });
      expect(ok.ok).toBe(true);
      expect(ok.passedCount).toBe(1);
    }
  }, Math.round(harnessBudget(15_000)));

  it('Bug 8 & 9: linked git worktrees deduplicate in-process handles, avoid cross-process false CONTROL_PLANE_TAMPERED, and isolate CLI berrycode debt per workspace', async () => {
    const repo = initGitRepo('berry-bug89-main-', { 'src/app.ts': 'export const v = 1;\n' });
    const wt = join(makeTempDir('berry-bug89-wt-'), 'linked-wt');
    git(repo, ['worktree', 'add', wt, '-b', 'hotfix/wt']);
    const dshHome = makeTempDir('berry-bug89-dsh-');

    try {
      // Part A: In-process getStore deduplicates by resolved dbPath across main repo and linked worktree
      const state = new BerrycodeRuntimeState();
      const service = new BerrycodeServiceImpl(state);
      const rMain = await executeBerryCommand('/berry Main objective', { sessionId: 's-main', workspaceRoot: repo }, { state, service, config: { dshHome } });
      expect(rMain.ok).toBe(true);
      const rWt = await executeBerryCommand('/berry Worktree hotfix', { sessionId: 's-wt', workspaceRoot: wt }, { state, service, config: { dshHome } });
      expect(rWt.ok).toBe(true);
      const sMain = state.stores.get(repo)!;
      const sWt = state.stores.get(wt)!;
      expect(sMain).toBe(sWt);
      expect(sMain.assertIntegritySentinel()).toEqual({ ok: true });

      // Part B: Separate handles (cross-process linked worktree concurrency) do NOT falsely trip CONTROL_PLANE_TAMPERED
      const procA = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      const procB = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: wt });
      openStores.push(procA, procB);

      procB.upsertLedgerNote(wt, {
        noteId: 'debt-wt-only', kind: 'debt', scopePath: 'src/app.ts', title: 'Worktree debt',
        summary: 'Only in linked worktree', ceiling: '1', dueAt: null, maxFileLoc: null, upgradePlan: 'Fix in wt', status: 'active',
      });
      expect(procA.assertIntegritySentinel()).toEqual({ ok: true });
      procA.upsertLedgerNote(repo, {
        noteId: 'debt-main-only', kind: 'debt', scopePath: 'src/app.ts', title: 'Main checkout debt',
        summary: 'Only in main checkout', ceiling: '1', dueAt: null, maxFileLoc: null, upgradePlan: 'Fix in main', status: 'active',
      });
      expect(procB.assertIntegritySentinel()).toEqual({ ok: true });

      // Genuine out-of-band tamper on procA's own workspace MUST still trip CONTROL_PLANE_TAMPERED
      const attacker = new DatabaseSync(procA.dbPath);
      try {
        attacker.prepare("UPDATE ledger_notes SET summary = 'tampered' WHERE note_id = 'debt-main-only'").run();
      } finally {
        attacker.close();
      }
      expect(procA.assertIntegritySentinel()).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
      // Meanwhile procB's own workspace is still untouched!
      expect(procB.assertIntegritySentinel()).toEqual({ ok: true });

      // Part C (Bug 9): Compiled CLI `berrycode debt` strictly scopes to current checkout workspace_root
      const mainDebtCli = spawnSync(process.execPath, ['--no-warnings', CLI_BIN, 'debt'], {
        cwd: repo, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8',
      });
      expect(mainDebtCli.status).toBe(0);
      expect(mainDebtCli.stdout).toContain('debt-main-only');
      expect(mainDebtCli.stdout).not.toContain('debt-wt-only');

      const wtDebtCli = spawnSync(process.execPath, ['--no-warnings', CLI_BIN, 'debt'], {
        cwd: wt, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8',
      });
      expect(wtDebtCli.status).toBe(0);
      expect(wtDebtCli.stdout).toContain('debt-wt-only');
      expect(wtDebtCli.stdout).not.toContain('debt-main-only');

      const wtQueryCli = spawnSync(process.execPath, ['--no-warnings', CLI_BIN, 'debt', 'Main'], {
        cwd: wt, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8',
      });
      expect(wtQueryCli.status).toBe(0);
      expect(wtQueryCli.stdout).not.toContain('debt-main-only');
      state.disposeAllStores();
    } finally {
      try { git(repo, ['worktree', 'remove', '--force', wt]); } catch { /* ignore */ }
    }
  }, Math.round(harnessBudget(15_000)));

  it('Demo #19 Bug 2: mutator inferOracleScopePrefixes ignores root .env.* and polyglot config files so package-scoped oracles do not mutate sibling packages', async () => {
    const repo = initGitRepo('berry-mutator-env-', {
      '.env.local': 'LOCAL_FLAG=1\n',
      'pyproject.toml': '[project]\nname = "demo"\n',
      'go.mod': 'module demo\n',
      'Cargo.toml': '[workspace]\n',
      'package.json': JSON.stringify({ name: 'mono', private: true }),
      'packages/parser/package.json': JSON.stringify({ name: '@mono/parser' }),
      'packages/parser/src/parse.mjs': 'export function isPositive(n) { return n >= 1; }\n',
      'packages/parser/tests/parse.test.mjs': `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { isPositive } from '../src/parse.mjs';\ntest('boundary', () => { assert.equal(isPositive(1), true); assert.equal(isPositive(0), false); });\n`,
      'packages/plugin-sdk/package.json': JSON.stringify({ name: '@mono/plugin-sdk' }),
      'packages/plugin-sdk/src/guard.mjs': 'export function allow(n) { return n >= 10; }\n',
    });

    const closure = computeTestClosureHashes(repo, ['packages/parser/tests/parse.test.mjs']);
    expect(Object.keys(closure)).toEqual(expect.arrayContaining(['.env.local', 'pyproject.toml', 'go.mod', 'Cargo.toml']));

    const mutator = createMutatorVerifier({ targetPaths: ['packages/plugin-sdk/src/guard.mjs'], maxMutants: 4 });
    const res = await mutator.verify({
      repoRoot: repo,
      oracleId: 'orc-parser',
      kind: 'unit',
      argv: [process.execPath, '--test', 'packages/parser/tests/parse.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: closure,
      candidateTreeDigest: '',
    });
    expect(res.ok, res.summary).toBe(true);
    expect(res.summary).toContain('skipped');
  }, Math.round(harnessBudget(15_000)));

  it('Demo #21 Bug 4: cold /berry resume rehydrates state.reuseCatalogs from SQLite shared_primitive notes for A4 recovery and subsequent slice_closeout workflows', async () => {
    const repo = initGitRepo('berry-resume-catalog-', { 'src/shared.ts': 'export function calcTax(v: number): number { return v * 0.1; }\n' });
    const dshHome = makeTempDir('berry-resume-cat-dsh-');
    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    const runId = 'run-resume-cat';
    store.createRun({ runId, workspaceRoot: repo, ownerSessionId: 's-old', ownerPid: 999999, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'E-commerce marathon', currentObjective: 'E-commerce marathon', baseCommitSha: git(repo, ['rev-parse', 'HEAD']) });
    seedClosedClarification(store, runId);
    expect(store.getClarificationCheckpoint(runId, 1)).not.toBeNull();
    store.runInShortTx((tx) => tx.updateRunState(runId, 'EXECUTING', null));
    store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Keep catalog', revisionIntroduced: 1 }]);
    store.upsertUnits(runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Unit 1', scopeSummary: 'src', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], revisionBound: 1, retryRung: 0, status: 'in_progress', commitSha: null }]);
    store.updateRunFields(runId, { activeUnitId: 'U-1' });
    store.upsertLedgerNote(repo, { noteId: 'prim-1', kind: 'shared_primitive', scopePath: 'src/shared.ts', title: 'calcTax', summary: 'export function calcTax(v: number): number', status: 'active' });
    store.close();
    writeFileSync(join(repo, 'src/shared.ts'), 'export function calcTax(v: number): number { return v * 0.2; }\n', 'utf8');

    // Clear HMR retainer to simulate cold SIGKILL restart with empty in-memory reuseCatalogs
    const g = globalThis as Record<PropertyKey, unknown>;
    const prevRetainer = g[HMR_RETAINER_SYMBOL];
    delete g[HMR_RETAINER_SYMBOL];
    try {
      const commands = new Map<string, DshCommandDefinition>();
      const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
      const seenCatalogs: (string | undefined)[] = [];
      const wfEngine = {
        start: async (opts: { readonly args?: Record<string, unknown> }) => {
          seenCatalogs.push(typeof opts.args?.reuseCatalog === 'string' ? opts.args.reuseCatalog : undefined);
          for (const fn of listeners.get('session/event') ?? []) {
            fn({ id: 's-new' }, { type: 'tool/executed', sessionId: 's-new', agentId: 'aud-1', toolName: 'read', payload: { callId: 'c1' } } as DshSessionEvent);
            fn({ id: 's-new' }, { type: 'tool/executed', sessionId: 's-new', agentId: 'aud-2', toolName: 'grep', payload: { callId: 'c2' } } as DshSessionEvent);
          }
          return {
            id: 'wf-rec-cat',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'CONTINUE',
              requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/shared.ts:1', gap: 'U-1 in progress' }],
              evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
              architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        },
      };
      const ctx: DshContext = {
        get: (k: string) => (k === 'workflowEngine' ? wfEngine : undefined),
        on: (ev, fn) => { const arr = listeners.get(ev) ?? []; arr.push(fn); listeners.set(ev, arr); return () => {}; },
        inject: (_deps, fn) => { fn(ctx); return () => {}; },
        commands: { register: (def) => { commands.set(def.name, def); return () => {}; } },
      };

      const service = applyHost(ctx, { dshHome });
      const berryCmd = commands.get('berry');
      expect(berryCmd).toBeDefined();
      const out = String(await berryCmd!.execute!({ sessionId: 's-new', workspaceRoot: repo }, 'resume'));
      const jsonIdx = out.indexOf('{');
      expect(jsonIdx).toBeGreaterThanOrEqual(0);
      const parsed = JSON.parse(out.slice(jsonIdx)) as { assessment?: { ok?: boolean } };
      expect(parsed.assessment?.ok, out).toBe(true);
      expect(seenCatalogs).toHaveLength(1);
      expect(seenCatalogs[0]).toContain('src/shared.ts: calcTax');
      const bucket = (g[HMR_RETAINER_SYMBOL] as Map<string, { state: BerrycodeRuntimeState }> | undefined)?.get(hostPluginName);
      expect(bucket?.state.reuseCatalogs.get(runId)).toContain('src/shared.ts: calcTax');
      expect(service.getActiveRunSummary('s-new')?.runId).toBe(runId);
      bucket?.state.disposeAllStores();
    } finally {
      if (prevRetainer !== undefined) g[HMR_RETAINER_SYMBOL] = prevRetainer;
      else delete g[HMR_RETAINER_SYMBOL];
    }
  }, Math.round(harnessBudget(15_000)));
});
