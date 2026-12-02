import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStateStore, type UpsertOracleInput, type UpsertUnitInput } from '../src/index.js';

const stores: SqliteStateStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
});

function openWithRun(): SqliteStateStore {
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  stores.push(store);
  store.createRun({
    runId: 'run-c',
    workspaceRoot: '/tmp/fake-ws-v2cols',
    ownerSessionId: 's1',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 2,
    originalObjective: 'obj',
    baseCommitSha: 'abcdef0123456789',
  });
  return store;
}

const slice = (o: Partial<UpsertUnitInput> = {}): UpsertUnitInput => ({
  unitId: 'S-2',
  parentId: null,
  kind: 'slice',
  seq: 2,
  wave: 1,
  isSketch: true,
  title: 'Sketch slice',
  reqIds: ['REQ-9'],
  dependsOn: [],
  allowedWriteGlobs: [],
  retryRung: 0,
  status: 'pending',
  commitSha: null,
  ...o,
});

describe('v2 columns round trip', () => {
  it('round-trips oracles.baseline_failure_sig', () => {
    const store = openWithRun();
    const oracle: UpsertOracleInput = {
      oracleId: 'O-1',
      reqIds: ['REQ-9'],
      kind: 'unit',
      argv: ['node', '--test', 'a.test.mjs'],
      proofStatus: 'unverified',
      dirtyEpoch: 0,
      provenEpoch: null,
      lastExitCode: null,
      baselineFailureSig: 'sig-abc123',
    };
    store.upsertOracles('run-c', [oracle]);
    const got = store.runInShortTx((tx) => tx.listOracles('run-c'));
    expect(got[0]?.baselineFailureSig).toBe('sig-abc123');
  });

  it('upsertUnits keeps a non-empty sketch_req_ids_json when a later upsert carries none', () => {
    const store = openWithRun();
    store.upsertUnits('run-c', [slice({ sketchReqIds: ['REQ-9', 'REQ-10'] })]);
    // Refinement turns the sketch into a concrete slice: no sketch reqs on the new row.
    store.upsertUnits('run-c', [slice({ isSketch: false, reqIds: ['REQ-9'] })]);
    const got = store.runInShortTx((tx) => tx.listUnits('run-c')).find((u) => u.unitId === 'S-2');
    expect(got?.sketchReqIds).toEqual(['REQ-9', 'REQ-10']);
  });
});
