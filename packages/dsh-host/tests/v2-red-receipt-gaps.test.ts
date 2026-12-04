import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OracleExecutionReceipt, OracleRecord, WorkUnitRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions, type ToolHostHooks } from '../src/tools.js';
import { checkHostRedReceiptRequirement } from '../src/v2-tool-gates.js';
import { seedClosedClarification } from './clarification-fixture.js';

const cleanupPaths: string[] = [];
const cleanupStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function parseBody(res: DshToolResult): Record<string, unknown> {
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

function makeExec(name: string, sessionId: string, args: Record<string, unknown>): DshToolExecution {
  return { token: `tok-${Math.random().toString(36).slice(2)}`, name, arguments: args, sessionId, agent: { id: `agent-${sessionId}`, sessionId } };
}

function initRepo(files: Record<string, string>): { repoRoot: string; baseSha: string } {
  const repoRoot = makeTempDir('berry-redgap-');
  const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(repoRoot, rel), body);
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return { repoRoot, baseSha: git(['rev-parse', 'HEAD']) };
}

function setupHarness(opts: { tier: 2 | 3; workspaceRoot: string; baseCommitSha: string; hooks?: ToolHostHooks }) {
  const sessionId = 'sess-main';
  const runId = 'run-1';
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  cleanupStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(opts.workspaceRoot, store);
  state.latchSessionRun(sessionId, runId, opts.workspaceRoot, opts.tier);
  store.createRun({
    runId, workspaceRoot: opts.workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: opts.tier, state: 'SCOPING', originalObjective: 'Red receipt gaps', baseCommitSha: opts.baseCommitSha,
  });
  seedClosedClarification(store, runId);
  const defs = createBerryToolDefinitions(service, state, { runAnalyzers: false, ...opts.hooks });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
    byName.get(tool)!.execute(args, makeExec(tool, sessionId, args));
  return { state, service, store, call, runId };
}

const ASSERTING_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('t', () => { assert.equal(Math.max(2, 3), 3); });\n";

function receipt(oracleId: string, over: Partial<OracleExecutionReceipt> = {}): OracleExecutionReceipt {
  return {
    oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
    coveredPaths: [], v8DiffCoverage: null, summary: 'ok', ...over,
  };
}

const failing = (oracleId: string): OracleExecutionReceipt =>
  receipt(oracleId, {
    ok: false, exitCode: 1, passedCount: 0, failedCount: 1, summary: 'AssertionError: expected 2 got 1',
    errorCode: 'ORACLE_FAILED', failureCategory: 'DETERMINISTIC_CODE_DEFECT',
  });

describe('V2-R16 requireRedReceipt mode matrix (default stays passive per 2026-12-02 note)', () => {
  const unit: WorkUnitRecord = {
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'u', reqIds: ['REQ-1'],
    dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
  };
  const oracle: OracleRecord = {
    oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'unverified',
    dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
  };
  const gate = (mode: 'passive' | 'always' | 't3-only' | 'never' | undefined, tier: number, redReceiptSha: string | null = null) =>
    checkHostRedReceiptRequirement({
      config: mode ? { requireRedReceipt: mode } : {},
      tier, unit, oracle, lockedTestPaths: ['a.test.ts'], redReceiptSha,
      baseFiles: new Set<string>(), preRunWip: new Set<string>(), allUnits: [unit],
    }).ok;

  it.each([2, 3])('passive, unset and never pass a green-without-red oracle at T%i', (tier) => {
    expect(gate('passive', tier)).toBe(true);
    expect(gate(undefined, tier)).toBe(true);
    expect(gate('never', tier)).toBe(true);
  });

  it.each([2, 3])('always blocks a green-without-red new behavioral oracle at T%i and accepts it once red', (tier) => {
    expect(gate('always', tier)).toBe(false);
    expect(gate('always', tier, 'red:abc')).toBe(true);
  });

  it('t3-only blocks at T3 and passes at T2', () => {
    expect(gate('t3-only', 2)).toBe(true);
    expect(gate('t3-only', 3)).toBe(false);
  });
});

describe('V2-R05 red-receipt classification honours preRunWip', () => {
  async function runFailingOracle(wip: readonly string[]) {
    const { repoRoot, baseSha } = initRepo({ 'README.md': '# r\n' });
    writeFileSync(join(repoRoot, 'b.test.mjs'), ASSERTING_TEST);
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, baseCommitSha: baseSha });
    if (wip.length > 0) h.state.runWipBaselines.set(h.runId, wip);
    h.service.registerVerifier({ id: 'fail-v', verify: async (i) => failing(i.oracleId) });
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'x' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'b.test.mjs'], lockedTestPaths: ['b.test.mjs'] }],
    });
    expect(lock.isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    return h.store.getOracleMetaMap(h.runId).get('O-1')?.redReceiptSha ?? null;
  }

  it('records red for a brand-new test file (new_behavioral)', async () => {
    expect(await runFailingOracle([])).toMatch(/^red:/);
  });

  it('does not record red for a test file that pre-existed as run WIP (existing_regression)', async () => {
    expect(await runFailingOracle(['b.test.mjs'])).toBeNull();
  });
});

describe('V2-R13 coverage degradedReason reaches submit_unit and the verification event', () => {
  it('surfaces source_map_miss as advisory instead of dropping it', async () => {
    const { repoRoot, baseSha } = initRepo({ 'c.test.mjs': ASSERTING_TEST });
    const lines = Array.from({ length: 12 }, (_, i) => `export const line${i} = compute(${i});`);
    writeFileSync(join(repoRoot, 'src', 'feature.ts'), `${lines.join('\n')}\n`);
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, baseCommitSha: baseSha, hooks: { config: { coverageEnforcement: 'strict' } } });
    h.service.registerVerifier({
      id: 'dist-only-cov',
      verify: async (i) =>
        receipt(i.oracleId, {
          coveredPaths: ['dist/feature.js'],
          v8DiffCoverage: 1,
          fileCoverage: { 'dist/feature.js': { executableLines: [1, 2, 3], coveredLines: [1, 2, 3] } },
        }),
    });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'x' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'c.test.mjs'], lockedTestPaths: ['c.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/feature.ts'] });
    expect(sub.isError).toBe(false);
    expect(String(parseBody(sub).coverageDegradedReason)).toMatch(/^source_map_miss/);
    const covEvents = h.store
      .listEvents(h.runId)
      .filter((e) => e.kind === 'verification')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
      .filter((p) => p.phase === 'rung4_coverage');
    expect(covEvents).toHaveLength(1);
    expect(String(covEvents[0]!.coverageDegradedReason)).toMatch(/^source_map_miss/);
  });
});

const nodeTest = (expr: string) =>
  `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f } from './src/f.mjs';\ntest('f', () => { assert.equal(${expr}); });\n`;

describe('V2-R16 characterization oracles', () => {
  async function lockCharacterization(expr: string, config: ToolHostHooks['config'] = {}) {
    const { repoRoot, baseSha } = initRepo({ 'src/f.mjs': 'export const f = (x) => x * 2;\n' });
    writeFileSync(join(repoRoot, 'f.test.mjs'), nodeTest(expr));
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, baseCommitSha: baseSha, hooks: { config } });
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'x' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{
        oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', mode: 'characterization',
        argv: ['node', '--test', 'f.test.mjs'], lockedTestPaths: ['f.test.mjs'],
      }],
    });
    return { h, lock };
  }

  it('runs silently on the clean baseline, persists the mode and R4-locks immediately', async () => {
    const { h, lock } = await lockCharacterization('f(2), 4', { requireRedReceipt: 'always' });
    expect(lock.isError).toBe(false);
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.redReceiptSha).toMatch(/^characterization:/);
    expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId)).find((o) => o.oracleId === 'O-1')?.mode).toBe('characterization');
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(sub.isError).toBe(false);
  });

  it('rejects lock_plan when the characterization oracle is not green on the baseline', async () => {
    const { lock } = await lockCharacterization('f(2), 5');
    expect(parseBody(lock)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(lock).detail)).toContain('must be green on the clean baseline');
  });
});

describe('V2-R16 deferred:wave0_setup', () => {
  async function lockWithWave0(expr: string) {
    const { repoRoot, baseSha } = initRepo({ 'src/f.mjs': 'export const f = (x) => x * 2;\n' });
    writeFileSync(join(repoRoot, 'f.test.mjs'), nodeTest(expr));
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, baseCommitSha: baseSha, hooks: { config: { requireRedReceipt: 'always' } } });
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'x' }],
      units: [
        { unitId: 'W0', kind: 'task', seq: 1, wave: 0, reqIds: [], allowedWriteGlobs: ['package.json'] },
        { unitId: 'U-1', kind: 'task', seq: 2, wave: 1, reqIds: ['REQ-1'], dependsOn: ['W0'], allowedWriteGlobs: ['src/**'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'f.test.mjs'], lockedTestPaths: ['f.test.mjs'] }],
    });
    expect(lock.isError).toBe(false);
    const w0 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'W0')!;
    h.store.upsertUnits(h.runId, [{ ...w0, status: 'done' }]);
    return h;
  }
  const rerunEvents = (h: ReturnType<typeof setupHarness>) =>
    h.store.listEvents(h.runId).map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>).filter((p) => p.action === 'deferred_wave0_rerun');

  it('writes the marker at lock_plan and records the real red on claim_unit', async () => {
    const h = await lockWithWave0('f(2), 5');
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.redReceiptSha).toBe('deferred:wave0_setup');
    expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.redReceiptSha).toMatch(/^red:/);
    expect(rerunEvents(h)).toEqual([expect.objectContaining({ oracleId: 'O-1', ok: false })]);
  });

  it('clears the marker when the oracle is already green at claim, so the always gate blocks', async () => {
    const h = await lockWithWave0('f(2), 4');
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(h.store.getOracleMetaMap(h.runId).get('O-1')?.redReceiptSha).toBeNull();
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(parseBody(sub)).toMatchObject({ ok: false, code: 'ORACLE_ALREADY_GREEN' });
  });
});
