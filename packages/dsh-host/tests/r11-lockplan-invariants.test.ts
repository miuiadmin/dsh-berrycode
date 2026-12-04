/**
 * V2-R11 Item 2: host lock_plan must not overwrite in_progress/claimed units without /berry amend,
 * must reject sketch slices dropping reqIds, and must preserve inherited sketchReqIds in mem.sketchReqIds.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshAgent, DshToolResult } from '../src/dsh-types.js';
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

const parseBody = (res: DshToolResult): Record<string, unknown> =>
  JSON.parse(typeof res.content === 'string' ? res.content : 'null') as Record<string, unknown>;

function setupHarness(stateName: 'SCOPING' | 'EXECUTING' = 'SCOPING') {
  const repoRoot = mkTempDir('berry-r11-lp-');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, 'tests/a.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('a', () => assert.equal(1, 1));\n",
  );
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(repoRoot, store);
  const runId = 'run-r11-lp';
  const sessionId = 'sess-r11-lp';
  store.createRun({
    runId,
    workspaceRoot: repoRoot,
    ownerSessionId: sessionId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    state: stateName,
    originalObjective: 'R11 lock_plan invariants',
    baseCommitSha: '0'.repeat(16),
  });
  if (stateName === 'SCOPING') seedClosedClarification(store, runId);
  state.latchSessionRun(sessionId, runId, repoRoot, 3);
  const agent: DshAgent = { id: 'lead-r11', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
  const defs = createBerryToolDefinitions(service, state, { runAnalyzers: false });
  const call = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>) =>
    defs.find((d) => d.name === tool)!.execute(args, {
      token: `${tool}-${Math.random()}`,
      name: tool,
      arguments: args,
      sessionId,
      agent,
    });
  return { repoRoot, state, store, runId, call };
}

describe('R11 Item 2: lock_plan in_progress protection & sketchReqIds preservation', () => {
  it('blocks lock_plan from overwriting a claimed in_progress unit without /berry amend', async () => {
    const h = setupHarness('SCOPING');
    const lock1 = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
      ],
      oracles: [
        {
          oracleId: 'O-1',
          reqIds: ['REQ-1'],
          kind: 'unit',
          argv: ['node', '--test', 'tests/a.test.mjs'],
          lockedTestPaths: ['tests/a.test.mjs'],
        },
      ],
    });
    expect(lock1.isError, String(lock1.content)).toBe(false);

    const claim = await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(claim.isError, String(claim.content)).toBe(false);

    // Move run back to SCOPING as if after REFINE_NEXT_SLICE/pause, while U-1 remains in_progress.
    h.store.runInShortTx((tx) => tx.updateRunState(h.runId, 'SCOPING', null));
    const overwriteInProgress = await h.call('berry_plan', {
      action: 'lock_plan',
      units: [
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/other.ts'] },
      ],
    });
    expect(overwriteInProgress.isError).toBe(true);
    expect(parseBody(overwriteInProgress).code).toBe('GUARD_BLOCKED');
    expect(String(parseBody(overwriteInProgress).detail)).toMatch(/in_progress|amend/i);
    const u1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U-1')!;
    expect(u1.status).toBe('in_progress');
    expect(u1.allowedWriteGlobs).toEqual(['src/a.ts']);
  });

  it('blocks lock_plan from dropping reqIds on an existing sketch slice and preserves sketchReqIds in memory', async () => {
    const h = setupHarness('SCOPING');
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
      { reqId: 'REQ-3', kind: 'REQ', status: 'active', statement: 'R3', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      {
        unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false,
        title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null,
      },
      {
        unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, isSketch: false,
        title: 'U1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'pending', commitSha: null,
      },
      {
        unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true,
        title: 'S2', reqIds: ['REQ-2', 'REQ-3'], sketchReqIds: ['REQ-2', 'REQ-3'],
        dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null,
      },
    ]);
    h.store.upsertOracles(h.runId, [
      {
        oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'],
        lockedTestPaths: ['tests/a.test.mjs'], proofStatus: 'unverified', dirtyEpoch: 1, provenEpoch: null, lastExitCode: null,
      },
    ]);

    const shrinkSketch = await h.call('berry_plan', {
      action: 'lock_plan',
      units: [{ unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] }],
    });
    expect(shrinkSketch.isError).toBe(true);
    expect(parseBody(shrinkSketch).code).toBe('GUARD_BLOCKED');
    expect(String(parseBody(shrinkSketch).detail)).toMatch(/cannot drop sketch requirements/i);

    // Re-lock expanding S-2 with REQ-4 while inheriting original sketchReqIds ['REQ-2', 'REQ-3']:
    // mem.sketchReqIds must store sketchReqIds (['REQ-2', 'REQ-3']), not overwrite with u.reqIds.
    const expandSketch = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-4', kind: 'REQ', statement: 'R4' }],
      units: [
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2', 'REQ-3', 'REQ-4'] },
        { unitId: 'U-2', parentId: 'S-1', kind: 'task', seq: 2, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/b.ts'] },
      ],
      oracles: [
        {
          oracleId: 'O-2', reqIds: ['REQ-2', 'REQ-3', 'REQ-4'], kind: 'unit',
          argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'],
        },
      ],
    });
    expect(expandSketch.isError, String(expandSketch.content)).toBe(false);
    const savedS2 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-2')!;
    expect(savedS2.sketchReqIds).toEqual(['REQ-2', 'REQ-3']);

    // Verify mem.sketchReqIds preserves ['REQ-2', 'REQ-3'] (does not force REQ-4 if REQ-4 is removed at refine_sketch).
    const s1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')!;
    h.store.upsertUnits(h.runId, [{ ...s1, status: 'done' }]);
    h.store.runInShortTx((tx) => tx.updateRunState(h.runId, 'SCOPING', null));
    const refineDropReq4 = await h.call('berry_plan', {
      action: 'refine_sketch',
      sliceId: 'S-2',
      reqIds: ['REQ-2', 'REQ-3'],
      tasks: [{ unitId: 'U-3', reqIds: ['REQ-2', 'REQ-3'], allowedWriteGlobs: ['src/c.ts'] }],
    });
    expect(refineDropReq4.isError, String(refineDropReq4.content)).toBe(false);
  });
});
