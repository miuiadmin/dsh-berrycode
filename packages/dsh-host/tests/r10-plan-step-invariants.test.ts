/**
 * V2-R10 plan/step invariants (Items 1-5) — host-level red->green tests.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshAgent, DshContext, DshPluginConfig, DshSessionEvent, DshToolResult } from '../src/dsh-types.js';
import { isHostAttestedWorkflowId, runHostAssessmentWorkflow } from '../src/bridges/workflow-assess-gate.js';
import { checkHostGuards } from '../src/plan-handlers.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { seedClosedClarification } from './clarification-fixture.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function mkTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function parseBody(res: DshToolResult): Record<string, unknown> {
  return JSON.parse(typeof res.content === 'string' ? res.content : 'null') as Record<string, unknown>;
}

function setupNonGitHarness(opts: {
  tier?: 2 | 3;
  state?: 'SCOPING' | 'EXECUTING' | 'VERIFYING';
  config?: DshPluginConfig;
}) {
  const repoRoot = mkTempDir('berry-r10-ws-');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(repoRoot, store);
  const runId = 'run-r10';
  const sessionId = 'sess-r10';
  const tier = opts.tier ?? 2;
  store.createRun({
    runId,
    workspaceRoot: repoRoot,
    ownerSessionId: sessionId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier,
    state: opts.state ?? 'SCOPING',
    originalObjective: 'R10 test',
    baseCommitSha: '0'.repeat(16),
  });
  if ((opts.state ?? 'SCOPING') === 'SCOPING') seedClosedClarification(store, runId);
  state.latchSessionRun(sessionId, runId, repoRoot, tier);
  const agent: DshAgent = { id: 'lead-r10', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
  const defs = createBerryToolDefinitions(service, state, {
    config: opts.config,
    runAnalyzers: opts.config?.archFitnessMode ? true : false,
  });
  const call = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
    defs.find((d) => d.name === tool)!.execute(args, {
      token: `${tool}-${Math.random()}`,
      name: tool,
      arguments: args,
      sessionId,
      agent,
    });
  return { repoRoot, state, service, store, runId, sessionId, agent, call };
}

describe('R10 Item 1: unrefined sketch slices cannot close out in T2 or T3', () => {
  it('T3 final_100pct and manual checkpoints downgrade READY_FOR_100PCT_CLOSEOUT to REFINE_NEXT_SLICE when pendingSketchCount > 0', async () => {
    for (const checkpoint of ['final_100pct', 'manual'] as const) {
      const h = setupNonGitHarness({ tier: 3, state: 'VERIFYING' });
      fs.writeFileSync(path.join(h.repoRoot, 'src/a.ts'), 'export const a = 1;\n');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Slice 1', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        {
          unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false,
          title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null,
        },
        {
          unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false,
          title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null,
        },
        {
          unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true,
          title: 'S2', reqIds: ['REQ-1'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null,
        },
      ]);
      h.store.upsertOracles(h.runId, [
        {
          oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'],
          proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0,
        },
      ]);

      const listeners: Array<(ev: DshSessionEvent) => void> = [];
      const wfEngine = {
        start: async () => {
          for (const fn of listeners) {
            fn({ type: 'tool/executed', agentId: 'a1', toolName: 'read' });
            fn({ type: 'tool/executed', agentId: 'a2', toolName: 'grep' });
          }
          return {
            id: `wf-${checkpoint}`,
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/a.ts:1', evidenceSymbol: 'export const a = 1', gap: '' }],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        },
      };
      const ctx = {
        get: (name: string) => (name === 'workflowEngine' ? wfEngine : undefined),
        on: (ev: string, fn: (ev: DshSessionEvent) => void) => {
          if (ev === 'session/event') listeners.push(fn);
          return () => {};
        },
      } as unknown as DshContext;

      const out = await runHostAssessmentWorkflow(
        ctx,
        { state: h.state, store: h.store },
        { runId: h.runId, workspaceRoot: h.repoRoot, checkpoint },
      );
      expect(out.ok).toBe(true);
      if (out.ok) {
        expect(out.verdict).toBe('REFINE_NEXT_SLICE');
        expect(isHostAttestedWorkflowId(h.state, h.runId, out.workflowId)).toBe(false);
      }
      const closeRes = await h.call('berry_step', { action: 'close', finalSummary: 'Premature close' });
      expect(closeRes.isError).toBe(true);
      expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).not.toBe('IDLE');
    }
  });

  it('T2 berry_step(close) rejects when an unrefined sketch slice remains even if all reqs are covered', async () => {
    const h = setupNonGitHarness({ tier: 2, state: 'VERIFYING' });
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Slice 1', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      {
        unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false,
        title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null,
      },
      {
        unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false,
        title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null,
      },
      {
        unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true,
        title: 'S2', reqIds: ['REQ-1'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null,
      },
    ]);
    h.store.upsertOracles(h.runId, [
      {
        oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'],
        proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0,
      },
    ]);

    const closeRes = await h.call('berry_step', { action: 'close', finalSummary: 'Premature close' });
    expect(closeRes.isError).toBe(true);
    expect(parseBody(closeRes).code).toBe('GUARD_BLOCKED');
    expect(String(parseBody(closeRes).detail)).toMatch(/I-SKETCH|unrefined sketch slice/i);
  });
});

describe('R10 Item 2: lock_plan monotonic reqs, no unamended overwrite of done/proven, sketchReqIds restart survival', () => {
  it('rejects downgrading active CLAR/REQ/EDGE to NG or shrinking forbiddenGlobs without /berry amend', async () => {
    const h = setupNonGitHarness({ tier: 3, state: 'SCOPING' });
    fs.writeFileSync(path.join(h.repoRoot, 'tests/a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => assert.equal(1, 1));\n");
    h.store.upsertRequirements(h.runId, [
      { reqId: 'CLAR-1', kind: 'CLAR', status: 'active', statement: 'Must validate JWT', revisionIntroduced: 1 },
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Core req', revisionIntroduced: 1, forbiddenGlobs: ['src/secret/**', 'src/admin/**'] },
      { reqId: 'EDGE-1', kind: 'EDGE', status: 'active', statement: 'Edge req', revisionIntroduced: 1 },
    ]);

    const unitAndOracle = {
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['CLAR-1', 'REQ-1', 'EDGE-1'], allowedWriteGlobs: ['src/app.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['CLAR-1', 'REQ-1', 'EDGE-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] }],
    };

    const clarToNg = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'CLAR-1', kind: 'NG', statement: 'Do not validate JWT' }],
      ...unitAndOracle,
    });
    expect(clarToNg.isError).toBe(true);
    expect(parseBody(clarToNg).code).toBe('GUARD_BLOCKED');
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId)).find((r) => r.reqId === 'CLAR-1')?.kind).toBe('CLAR');

    const edgeToNg = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'EDGE-1', kind: 'NG', statement: 'Ignore edge' }],
      ...unitAndOracle,
    });
    expect(edgeToNg.isError).toBe(true);
    expect(parseBody(edgeToNg).code).toBe('GUARD_BLOCKED');

    const shrinkGlobs = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Core req', forbiddenGlobs: ['src/secret/**'] }],
      ...unitAndOracle,
    });
    expect(shrinkGlobs.isError).toBe(true);
    expect(parseBody(shrinkGlobs).code).toBe('GUARD_BLOCKED');
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId)).find((r) => r.reqId === 'REQ-1')?.forbiddenGlobs).toEqual([
      'src/secret/**',
      'src/admin/**',
    ]);
  });

  it('rejects overwriting done unit / completed slice / proven oracle or mutating argv/lockedTestPaths, while allowing normal REFINE_NEXT_SLICE re-lock', async () => {
    const h = setupNonGitHarness({ tier: 3, state: 'SCOPING' });
    fs.writeFileSync(path.join(h.repoRoot, 'tests/a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => assert.equal(1, 1));\n");
    fs.writeFileSync(path.join(h.repoRoot, 'tests/b.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('b', () => assert.equal(1, 1));\n");

    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'S2', reqIds: ['REQ-2'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
    ]);
    h.store.upsertOracles(h.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 },
      { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/b.test.mjs'], lockedTestPaths: ['tests/b.test.mjs'], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null },
    ]);

    const overwriteDoneUnit = await h.call('berry_plan', {
      action: 'lock_plan',
      units: [{ unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
    });
    expect(overwriteDoneUnit.isError).toBe(true);
    expect(parseBody(overwriteDoneUnit).code).toBe('GUARD_BLOCKED');

    const overwriteDoneSlice = await h.call('berry_plan', {
      action: 'lock_plan',
      units: [{ unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] }],
    });
    expect(overwriteDoneSlice.isError).toBe(true);
    expect(parseBody(overwriteDoneSlice).code).toBe('GUARD_BLOCKED');

    const overwriteProvenOracle = await h.call('berry_plan', {
      action: 'lock_plan',
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] }],
    });
    expect(overwriteProvenOracle.isError).toBe(true);
    expect(parseBody(overwriteProvenOracle).code).toBe('GUARD_BLOCKED');

    const mutateUnprovenArgv = await h.call('berry_plan', {
      action: 'lock_plan',
      oracles: [{ oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/b.test.mjs'] }],
    });
    expect(mutateUnprovenArgv.isError).toBe(true);
    expect(parseBody(mutateUnprovenArgv).code).toBe('GUARD_BLOCKED');

    const mutateUnprovenPaths = await h.call('berry_plan', {
      action: 'lock_plan',
      oracles: [{ oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] }],
    });
    expect(mutateUnprovenPaths.isError).toBe(true);
    expect(parseBody(mutateUnprovenPaths).code).toBe('GUARD_BLOCKED');

    // Normal REFINE_NEXT_SLICE re-lock: refine sketch S-2 + add NEW task U-2 + NEW oracle O-3 -> succeeds
    const validRelock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-3', kind: 'REQ', statement: 'R3' }],
      units: [
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: false, reqIds: ['REQ-2', 'REQ-3'] },
        { unitId: 'U-2', parentId: 'S-2', kind: 'task', seq: 2, reqIds: ['REQ-2', 'REQ-3'], allowedWriteGlobs: ['src/b.ts'] },
      ],
      oracles: [{ oracleId: 'O-3', reqIds: ['REQ-3'], kind: 'unit', argv: ['node', '--test', 'tests/b.test.mjs'], lockedTestPaths: ['tests/b.test.mjs'] }],
    });
    expect(validRelock.isError, String(validRelock.content)).toBe(false);
    expect(parseBody(validRelock)).toMatchObject({ ok: true, state: 'EXECUTING' });
  });

  it('preserves sketchReqIds across host restart so SKETCH_REQ_SUPERSET_VIOLATION still blocks lock_plan', async () => {
    const repoRoot = mkTempDir('berry-r10-restart-');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'tests/a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => assert.equal(1, 1));\n");
    const dbPath = path.join(mkTempDir('berry-r10-db-'), 'state.db');

    const runId = 'run-restart-sketch';
    const sess1 = 'sess-1';
    const state1 = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    openStates.push(state1);
    const store1 = SqliteStateStore.open({ dbPath, now: () => 1_700_000_000_000 });
    state1.stores.set(repoRoot, store1);
    store1.createRun({ runId, workspaceRoot: repoRoot, ownerSessionId: sess1, ownerPid: 999991, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Restart sketch', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store1, runId);
    state1.latchSessionRun(sess1, runId, repoRoot, 3);
    const agent1: DshAgent = { id: 'a1', sessionId: sess1, workspaceRoot: repoRoot, cwd: repoRoot };
    const svc1 = new BerrycodeServiceImpl(state1);
    svc1.registerVerifier({
      id: 'ok-v',
      verify: async (i) => ({
        oracleId: i.oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
        coveredPaths: ['src/a.ts'], v8DiffCoverage: 1, summary: 'ok',
      }),
    });
    const defs1 = createBerryToolDefinitions(svc1, state1, {
      runAnalyzers: false,
      runAssessmentWorkflow: async () => ({ ok: true, verdict: 'REFINE_NEXT_SLICE', workflowId: 'wf-s1' }),
    });
    const call1 = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
      defs1.find((d) => d.name === tool)!
        .execute(args, { token: 't1', name: tool, arguments: args, sessionId: sess1, agent: agent1 });

    const initLock = await call1('berry_plan', {
      action: 'lock_plan',
      reqs: [
        { reqId: 'REQ-1', kind: 'REQ', statement: 'R1' },
        { reqId: 'REQ-2', kind: 'REQ', statement: 'R2' },
      ],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [
        { oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] },
      ],
    });
    expect(initLock.isError, String(initLock.content)).toBe(false);

    fs.writeFileSync(path.join(repoRoot, 'src/a.ts'), 'export const a = 1;\n');
    expect((await call1('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
    expect((await call1('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/a.ts'] })).isError).toBe(false);
    const s1Assess = await call1('berry_step', { action: 'assess', checkpoint: 'slice_closeout' });
    expect(s1Assess.isError, String(s1Assess.content)).toBe(false);
    expect(parseBody(s1Assess).state).toBe('SCOPING');
    state1.disposeAllStores();

    const state2 = new BerrycodeRuntimeState({ now: () => 1_700_000_120_000 });
    openStates.push(state2);
    const store2 = SqliteStateStore.open({ dbPath, now: () => 1_700_000_120_000, isPidAlive: () => false });
    store2.acquireRunLease(runId, sess1, process.pid, 60_000, () => false);
    state2.stores.set(repoRoot, store2);
    state2.latchSessionRun(sess1, runId, repoRoot, 3);
    const call2 = (args: Record<string, unknown>) =>
      createBerryToolDefinitions(new BerrycodeServiceImpl(state2), state2, { runAnalyzers: false })
        .find((d) => d.name === 'berry_plan')!
        .execute(args, { token: 't2', name: 'berry_plan', arguments: args, sessionId: sess1, agent: agent1 });

    // Attempt to refine S-2 via lock_plan while dropping REQ-2 (and keeping REQ-2 covered by O-1, or only binding REQ-3)
    const dropped = await call2({
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-3', kind: 'REQ', statement: 'R3' }],
      units: [
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: false, reqIds: ['REQ-3'] },
        { unitId: 'U-2', parentId: 'S-2', kind: 'task', seq: 2, reqIds: ['REQ-2', 'REQ-3'], allowedWriteGlobs: ['src/b.ts'] },
      ],
      oracles: [
        { oracleId: 'O-2', reqIds: ['REQ-3'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] },
      ],
    });
    expect(dropped.isError).toBe(true);
    expect(parseBody(dropped).code).toBe('GUARD_BLOCKED');
    expect(String(parseBody(dropped).detail)).toContain('SKETCH_REQ_SUPERSET_VIOLATION');
  });
});

describe('R10 Item 3: refine_sketch runs characterizeOraclesAtLock / markDeferredWave0Oracles / syncMetaRedReceipts', () => {
  it('characterizes mode=characterization oracle on refine_sketch so requireRedReceipt=always accepts it on submit_unit, and rejects red characterization oracle', async () => {
    const h = setupNonGitHarness({
      tier: 3,
      state: 'SCOPING',
      config: { requireRedReceipt: 'always', coverageEnforcement: 'off' },
    });
    fs.writeFileSync(
      path.join(h.repoRoot, 'src/mod.mjs'),
      'export const val = () => 42;\n',
    );
    fs.writeFileSync(
      path.join(h.repoRoot, 'tests/char-ok.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { val } from '../src/mod.mjs';\ntest('char ok', () => assert.equal(val(), 42));\n",
    );
    fs.writeFileSync(
      path.join(h.repoRoot, 'tests/char-bad.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('char bad', () => assert.equal(1, 2));\n",
    );
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'S1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'S2', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/mod.mjs'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'S2', reqIds: ['REQ-2'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
    ]);
    h.store.upsertOracles(h.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/char-ok.test.mjs'], lockedTestPaths: ['tests/char-ok.test.mjs'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 },
    ]);

    // 1) Failing characterization oracle in refine_sketch MUST be rejected with GUARD_BLOCKED
    const badRefine = await h.call('berry_plan', {
      action: 'refine_sketch',
      sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/mod.mjs'] }],
      oracles: [{ oracleId: 'O-BAD', reqIds: ['REQ-2'], kind: 'unit', mode: 'characterization', argv: ['node', '--test', 'tests/char-bad.test.mjs'], lockedTestPaths: ['tests/char-bad.test.mjs'] }],
    });
    expect(badRefine.isError).toBe(true);
    expect(parseBody(badRefine).code).toBe('GUARD_BLOCKED');

    // 2) Green characterization oracle in refine_sketch MUST persist characterization:<sha> redReceiptSha and pass submit_unit under requireRedReceipt='always'
    const okRefine = await h.call('berry_plan', {
      action: 'refine_sketch',
      sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/mod.mjs'] }],
      oracles: [{ oracleId: 'O-CHAR', reqIds: ['REQ-2'], kind: 'unit', mode: 'characterization', argv: ['node', '--test', 'tests/char-ok.test.mjs'], lockedTestPaths: ['tests/char-ok.test.mjs'] }],
    });
    expect(okRefine.isError, String(okRefine.content)).toBe(false);
    const meta = h.store.getOracleMetaMap(h.runId).get('O-CHAR');
    expect(meta?.redReceiptSha).toMatch(/^characterization:[0-9a-f]{64}$/);

    expect((await h.call('berry_plan', { action: 'lock_plan', sliceId: 'S-2' })).isError).toBe(false);
    expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' })).isError).toBe(false);
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2', changedPaths: ['src/mod.mjs'] });
    expect(sub.isError, String(sub.content)).toBe(false);
    expect(parseBody(sub)).toMatchObject({ ok: true, unitStatus: 'done' });
  });

  it('marks deferred:wave0_setup on new behavioral oracles depending on Wave 0 setup in refine_sketch', async () => {
    const h = setupNonGitHarness({ tier: 3, state: 'SCOPING' });
    fs.writeFileSync(
      path.join(h.repoRoot, 'tests/w1.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('w1', () => assert.equal(1, 1));\n",
    );
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'S1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'S2', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'U-0', parentId: 'S-1', kind: 'task', seq: 1, wave: 0, isSketch: false, title: 'Setup', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['package.json'], retryRung: 0, status: 'done', commitSha: null },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'S2', reqIds: ['REQ-2'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
    ]);

    const res = await h.call('berry_plan', {
      action: 'refine_sketch',
      sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', wave: 1, reqIds: ['REQ-2'], dependsOn: ['U-0'], allowedWriteGlobs: ['src/b.mjs'] }],
      oracles: [{ oracleId: 'O-W1', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/w1.test.mjs'], lockedTestPaths: ['tests/w1.test.mjs'] }],
    });
    expect(res.isError, String(res.content)).toBe(false);
    expect(h.store.getOracleMetaMap(h.runId).get('O-W1')?.redReceiptSha).toBe('deferred:wave0_setup');
  });
});

describe('R10 Item 4: non-git berry_step(close) with archFitnessMode=strict runs zero-config arch checks', () => {
  it('blocks berry_step(close) in a non-git workspace with archFitnessMode=strict when zero-config cycle exists, and passes when clean', async () => {
    const h = setupNonGitHarness({ tier: 2, state: 'VERIFYING', config: { archFitnessMode: 'strict' } });
    fs.writeFileSync(path.join(h.repoRoot, 'src/a.ts'), "import { b } from './b.js';\nexport const a = () => b();\n");
    fs.writeFileSync(path.join(h.repoRoot, 'src/b.ts'), "import { a } from './a.js';\nexport const b = () => a();\n");
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Cycle check', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null },
    ]);
    h.store.upsertOracles(h.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 },
    ]);

    const blocked = await h.call('berry_step', { action: 'close', finalSummary: 'Done with cycle' });
    expect(blocked.isError).toBe(true);
    expect(parseBody(blocked).code).toBe('GUARD_BLOCKED');
    expect(String(parseBody(blocked).detail)).toContain('I4');

    // Break the cycle -> close succeeds under strict mode
    fs.writeFileSync(path.join(h.repoRoot, 'src/b.ts'), 'export const b = () => 1;\n');
    const ok = await h.call('berry_step', { action: 'close', finalSummary: 'Clean now' });
    expect(ok.isError, String(ok.content)).toBe(false);
    expect(parseBody(ok)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  });

  it('checkHostGuards scans non-git repo under strict when changedPaths=[], without breaking empty changedPaths on clean repos', async () => {
    const nonGit = mkTempDir('berry-r10-nongit-');
    fs.mkdirSync(path.join(nonGit, 'src'), { recursive: true });
    fs.writeFileSync(path.join(nonGit, 'src/a.ts'), "import '../tests/x.test.ts';\nexport const a = 1;\n");
    const strictRes = await checkHostGuards(nonGit, [], '', undefined, 'strict');
    expect(strictRes.arch.length).toBeGreaterThan(0);
    const warnRes = await checkHostGuards(nonGit, [], '', undefined, 'warn');
    expect(warnRes.arch).toEqual([]);
  });
});

describe('R10 Item 5: non-Node flaky touches fallback and persistent flakeIsolations', () => {
  it('treats empty coveredPaths as touching changed unit surface so passing probe becomes FLAKY_REGRESSION (not SUSPECTED_FLAKE)', async () => {
    const h = setupNonGitHarness({ tier: 2, state: 'SCOPING', config: { autoFlakyProbe: true, coverageEnforcement: 'off' } });
    const markerDir = mkTempDir('berry-r10-py-');
    const marker = path.join(markerDir, 'count');
    fs.writeFileSync(path.join(h.repoRoot, 'src/app.py'), 'def ok():\n    return True\n');
    fs.writeFileSync(
      path.join(h.repoRoot, 'tests/test_flaky.py'),
      [
        'import os, unittest',
        `MARKER = ${JSON.stringify(marker)}`,
        'class T(unittest.TestCase):',
        '    def test_flaky(self):',
        '        if not os.path.exists(MARKER):',
        '            open(MARKER, "w").write("1")',
        '            self.fail("transient")',
        '        self.assertTrue(True)',
        '',
      ].join('\n'),
    );

    const lockRes = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Python test' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.py'] }],
      oracles: [{
        oracleId: 'O-PY',
        reqIds: ['REQ-1'],
        kind: 'unit',
        argv: ['python3', '-m', 'unittest', 'tests/test_flaky.py'],
        lockedTestPaths: ['tests/test_flaky.py'],
      }],
    });
    expect(lockRes.isError, String(lockRes.content)).toBe(false);
    expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);

    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/app.py'] });
    expect(sub.isError).toBe(true);
    const body = parseBody(sub);
    expect(body).toMatchObject({ decision: 'FIX_RACE', retryRung: 1 });
    const verEvs = h.store.listEvents(h.runId).filter((e) => e.kind === 'verification');
    expect(JSON.parse(verEvs[verEvs.length - 1]!.payloadJson)).toMatchObject({ failureCategory: 'FLAKY_REGRESSION' });
  });

  it('reconstructs flakeIsolations from SQLite verification events across host restart so 4th SUSPECTED_FLAKE trips FLAKY_STORM_EXCEEDED', async () => {
    const repoRoot = mkTempDir('berry-r10-flake-restart-');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'tests/f.test.mjs'), 'export {};\n');
    const dbPath = path.join(mkTempDir('berry-r10-flake-db-'), 'state.db');

    const runId = 'run-flake-persist';
    const sess = 'sess-flake';
    const agent: DshAgent = { id: 'a1', sessionId: sess, workspaceRoot: repoRoot, cwd: repoRoot };
    const mkHost = (nowMs: number, isRestart = false) => {
      const state = new BerrycodeRuntimeState({ now: () => nowMs });
      openStates.push(state);
      const service = new BerrycodeServiceImpl(state);
      service.registerVerifier({
        id: 'flake-v',
        verify: async (i) => ({
          oracleId: i.oracleId,
          ok: false,
          exitCode: 1,
          durationMs: 2,
          passedCount: 0,
          failedCount: 1,
          skippedCount: 0,
          failureCategory: 'SUSPECTED_FLAKE',
          errorCode: 'ORACLE_FAILED',
          coveredPaths: [],
          v8DiffCoverage: null,
          summary: 'flaky failure',
        }),
      });
      const store = SqliteStateStore.open({ dbPath, now: () => nowMs, ...(isRestart ? { isPidAlive: () => false } : {}) });
      if (isRestart) store.acquireRunLease(runId, sess, process.pid, 60_000, () => false);
      state.stores.set(repoRoot, store);
      state.latchSessionRun(sess, runId, repoRoot, 2);
      const defs = createBerryToolDefinitions(service, state, { runAnalyzers: false });
      const call = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
        defs.find((d) => d.name === tool)!.execute(args, { token: `t-${Math.random()}`, name: tool, arguments: args, sessionId: sess, agent });
      return { state, store, call };
    };

    const h1 = mkHost(1_700_000_000_000);
    h1.store.createRun({ runId, workspaceRoot: repoRoot, ownerSessionId: sess, ownerPid: 999992, leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Flake persist', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(h1.store, runId);
    expect((await h1.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/f.test.mjs'], lockedTestPaths: ['tests/f.test.mjs'] }],
    })).isError).toBe(false);
    expect((await h1.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);

    for (let i = 0; i < 3; i += 1) {
      const fl = await h1.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
      expect(parseBody(fl)).toMatchObject({ decision: 'ISOLATE_DEBT', retryRung: 0, state: 'EXECUTING' });
    }
    h1.state.disposeAllStores();

    // Restart host with fresh BerrycodeRuntimeState / empty HostMem
    const h2 = mkHost(1_700_000_120_000, true);
    const storm = await h2.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(parseBody(storm)).toMatchObject({ code: 'FLAKY_STORM_EXCEEDED', decision: 'BREAKER', state: 'PAUSED' });
  });
});
