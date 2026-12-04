/**
 * V2-R06 hollow-test guard through berry_plan: lock_plan and refine_sketch both run the diff-guard
 * validator over newly locked test files and reject empty test bodies and focused (.only) tests.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WorkUnitRecord } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { seedClosedClarification } from './clarification-fixture.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const EMPTY_BODY_TEST = "import { it } from 'vitest';\nit('does the thing', () => {});\n";
const FOCUSED_TEST = "import { expect, it } from 'vitest';\nit.only('does the thing', () => {\n  expect(1).toBe(1);\n});\n";
const GOOD_TEST = "import { expect, it } from 'vitest';\nit('does the thing', () => {\n  expect(1).toBe(1);\n});\n";

function makeHarness() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-hollow-ws-'));
  tempDirs.push(workspaceRoot);
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  service.registerVerifier({
    id: 'ok-v',
    verify: async (i) => ({
      oracleId: i.oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
      coveredPaths: [], v8DiffCoverage: 0.92, summary: 'ok',
    }),
  });
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  const runId = 'run-hollow';
  const sessionId = 'sess-hollow';
  state.latchSessionRun(sessionId, runId, workspaceRoot, 2);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'SCOPING', originalObjective: 'hollow', baseCommitSha: '0000000000000000',
  });
  seedClosedClarification(store, runId);
  const defs = createBerryToolDefinitions(service, state);
  const call = async (args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === 'berry_plan')!.execute(args, { token: `p-${Math.random()}`, name: 'berry_plan', arguments: args, sessionId });
  const writeTest = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(workspaceRoot, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspaceRoot, rel), text);
  };
  return { store, runId, call, writeTest };
}

const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const oracle = (oracleId: string, reqIds: string[], testPath: string) => ({
  oracleId, reqIds, kind: 'unit', argv: ['node', '--test', testPath], lockedTestPaths: [testPath],
});

describe('lock_plan rejects hollow locked tests end to end', () => {
  const lockWith = async (testText: string) => {
    const h = makeHarness();
    h.writeTest('tests/a.test.ts', testText);
    const res = await h.call({
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [oracle('O-1', ['REQ-1'], 'tests/a.test.ts')],
    });
    return { h, res };
  };

  it('blocks an empty test body with EMPTY_TEST_BODY', async () => {
    const { h, res } = await lockWith(EMPTY_BODY_TEST);
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toContain('EMPTY_TEST_BODY@tests/a.test.ts');
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('SCOPING');
  });

  it('blocks a focused .only test with FOCUSED_TEST', async () => {
    const { res } = await lockWith(FOCUSED_TEST);
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toContain('FOCUSED_TEST@tests/a.test.ts');
  });

  it('accepts a test with a real assertion', async () => {
    const { res } = await lockWith(GOOD_TEST);
    expect(res.isError).toBe(false);
  });
});

describe('refine_sketch rejects hollow locked tests', () => {
  const sketchSlice: WorkUnitRecord = {
    unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 1, isSketch: true, title: 'S-2', reqIds: ['REQ-2'],
    dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'sketch', commitSha: null,
  };
  const refineWith = async (testText: string) => {
    const h = makeHarness();
    h.store.upsertRequirements(h.runId, [{ reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'S2', revisionIntroduced: 1 }]);
    h.store.upsertUnits(h.runId, [sketchSlice]);
    h.writeTest('tests/b.test.ts', testText);
    const res = await h.call({
      action: 'refine_sketch',
      sliceId: 'S-2',
      tasks: [{ unitId: 'T-2', kind: 'task', seq: 1, reqIds: ['REQ-2'], allowedWriteGlobs: ['src/b.ts'] }],
      oracles: [oracle('O-2', ['REQ-2'], 'tests/b.test.ts')],
    });
    const stored = h.store.runInShortTx((tx) => tx.listOracles(h.runId)).map((o) => o.oracleId);
    return { res, stored };
  };

  it('blocks an oracle whose locked test has an empty body', async () => {
    const { res, stored } = await refineWith(EMPTY_BODY_TEST);
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toContain('EMPTY_TEST_BODY@tests/b.test.ts');
    expect(stored).not.toContain('O-2');
  });

  it('blocks an oracle whose locked test uses .only', async () => {
    const { res, stored } = await refineWith(FOCUSED_TEST);
    expect(res.isError).toBe(true);
    expect(body(res).code).toBe('FIREWALL_BLOCKED');
    expect(String(body(res).detail)).toContain('FOCUSED_TEST@tests/b.test.ts');
    expect(stored).not.toContain('O-2');
  });

  it('accepts an oracle whose locked test has a real assertion', async () => {
    const { res, stored } = await refineWith(GOOD_TEST);
    expect(res.isError).toBe(false);
    expect(stored).toContain('O-2');
  });
});
