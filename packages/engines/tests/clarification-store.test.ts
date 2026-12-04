import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlyStoreWriteError, RunLockedError, SqliteStateStore, type UpsertRequirementInput } from '../src/sqlite-store.js';

const fixtures: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of fixtures.splice(0)) cleanup();
});

function fixture(tier: 2 | 3 = 3) {
  const dir = mkdtempSync(join(tmpdir(), 'berry-clarification-'));
  const dbPath = join(dir, 'state.sqlite');
  const stores = new Set<SqliteStateStore>();
  let now = 1_700_000_000_000;
  const open = (readOnly = false) => {
    const store = SqliteStateStore.open({ dbPath, readOnly, now: () => now, isPidAlive: () => true });
    stores.add(store);
    return store;
  };
  const close = (store: SqliteStateStore) => {
    store.close();
    stores.delete(store);
  };
  fixtures.push(() => {
    for (const store of stores) close(store);
    rmSync(dir, { recursive: true, force: true });
  });
  const store = open();
  const create = (runId: string) => {
    store.createRun({
      runId, workspaceRoot: join(dir, runId), ownerSessionId: 'owner', ownerPid: process.pid,
      leaseMs: 60_000, tier, originalObjective: 'Confirm the output format', baseCommitSha: 'a'.repeat(40),
    });
    store.runInShortTx((tx) => tx.appendEvent(runId, 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
  };
  create('run');
  // R14 permits the same proven live owner to recover a recently expired lease; go beyond that bounded window.
  return { store, open, close, create, expire: () => { now += 4_000_000; } };
}

const pending = { runId: 'run', objectiveRevision: 1, expectedSeq: null, payloadJson: '{ "pending": true }' };
const closedPayload = '{"pending":false}';
const clar = (reqId: string): UpsertRequirementInput => ({
  reqId, kind: 'CLAR', status: 'active', statement: 'User selected JSON', revisionIntroduced: 1,
});
const requirements = (store: SqliteStateStore, runId = 'run') => store.runInShortTx((tx) => tx.listRequirements(runId));

describe('tiered clarification checkpoint storage', () => {
  it('returns the latest reserved assessment for this run and revision, including after reopen', () => {
    const { store, open, close, create } = fixture();
    create('other');
    expect(store.getClarificationCheckpoint('run', 1)).toBeNull();
    expect(store.commitClarificationCheckpoint(pending)).toBe(true);
    const first = store.getClarificationCheckpoint('run', 1)!;
    expect(first.payloadJson).toBe(pending.payloadJson);

    store.runInShortTx((tx) => {
      tx.appendEvent('run', 'assessment', '{"phase":"preflight","objectiveRevision":1}');
      tx.appendEvent('run', 'assessment', 'legacy opaque payload');
    });
    expect(store.commitClarificationCheckpoint({ ...pending, runId: 'other' })).toBe(true);
    expect(store.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(store.commitClarificationCheckpoint({ ...pending, expectedSeq: first.seq, payloadJson: closedPayload, finalRequirements: [] })).toBe(true);
    const last = store.getClarificationCheckpoint('run', 1)!;
    expect(last.seq).toBeGreaterThan(first.seq);
    expect(last.payloadJson).toBe(closedPayload);
    expect(store.listEvents('run').at(-1)).toMatchObject({
      seq: last.seq, kind: 'assessment',
      payloadJson: JSON.stringify({ phase: 'tiered_clarification', objectiveRevision: 1, payloadJson: closedPayload }),
    });
    close(store);

    const reopened = open(true);
    expect(reopened.getClarificationCheckpoint('run', 1)).toEqual(last);
    expect(reopened.getClarificationCheckpoint('run', 2)).toBeNull();
    expect(reopened.listRuns().find((run) => run.runId === 'run')?.ultracodeClarified).toBe(true);
    expect(() => reopened.commitClarificationCheckpoint({ ...pending, expectedSeq: last.seq })).toThrow(ReadOnlyStoreWriteError);
  });

  it('rejects a stale sequence, stale objective revision, or non-SCOPING run without changing data', () => {
    const { store } = fixture();
    expect(store.commitClarificationCheckpoint(pending)).toBe(true);
    const first = store.getClarificationCheckpoint('run', 1)!;
    const eventCount = store.listEvents('run').length;
    expect(store.commitClarificationCheckpoint({ ...pending, finalRequirements: [clar('CLAR-stale')] })).toBe(false);
    expect(store.listEvents('run')).toHaveLength(eventCount);
    expect(requirements(store)).toEqual([]);
    expect(store.listRuns()[0]?.ultracodeClarified).toBe(false);

    store.reconcileAmendment({ runId: 'run', newObjective: 'Confirm JSON settings', supersededReqIds: [], addedReqs: [], impactedUnitIds: [] });
    expect(store.commitClarificationCheckpoint({ ...pending, expectedSeq: first.seq })).toBe(false);
    expect(store.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(store.getClarificationCheckpoint('run', 2)).toBeNull();
    const current = { ...pending, objectiveRevision: 2 };
    expect(store.commitClarificationCheckpoint(current)).toBe(true);
    const second = store.getClarificationCheckpoint('run', 2)!;

    store.runInShortTx((tx) => {
      tx.updateRunState('run', 'EXECUTING', null);
      tx.appendEvent('run', 'transition', JSON.stringify({ event: 'lock_plan', from: 'SCOPING', to: 'EXECUTING' }));
    });
    expect(store.commitClarificationCheckpoint({ ...current, expectedSeq: second.seq })).toBe(false);
    expect(store.getClarificationCheckpoint('run', 2)).toEqual(second);
  });

  it('rolls back the event and earlier CLAR insert when another CLAR collides, then commits a valid closure', () => {
    const { store, create } = fixture();
    create('other');
    store.upsertRequirements('other', [clar('CLAR-collision')]);
    expect(store.commitClarificationCheckpoint(pending)).toBe(true);
    const first = store.getClarificationCheckpoint('run', 1)!;
    const finish = { ...pending, expectedSeq: first.seq, payloadJson: closedPayload };
    const before = store.listEvents('run');
    expect(() => store.commitClarificationCheckpoint({ ...finish, finalRequirements: [clar('CLAR-format'), clar('CLAR-collision')] }))
      .toThrow(/belongs to another run/);
    expect(store.listEvents('run')).toEqual(before);
    expect(store.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(requirements(store)).toEqual([]);
    expect(requirements(store, 'other')).toMatchObject([clar('CLAR-collision')]);
    expect(store.listRuns().find((run) => run.runId === 'run')?.ultracodeClarified).toBe(false);

    expect(store.commitClarificationCheckpoint({ ...finish, finalRequirements: [clar('CLAR-format')] })).toBe(true);
    expect(store.getClarificationCheckpoint('run', 1)?.payloadJson).toBe(closedPayload);
    expect(requirements(store)).toMatchObject([clar('CLAR-format')]);
    expect(store.listRuns().find((run) => run.runId === 'run')?.ultracodeClarified).toBe(true);
  });

  it('closes T2 checkpoints without setting the T3 compatibility flag', () => {
    const { store } = fixture(2);
    expect(store.commitClarificationCheckpoint({ ...pending, payloadJson: closedPayload, finalRequirements: [clar('CLAR-format')] }))
      .toBe(true);
    expect(store.getClarificationCheckpoint('run', 1)?.payloadJson).toBe(closedPayload);
    expect(requirements(store)).toMatchObject([clar('CLAR-format')]);
    expect(store.listRuns()[0]?.ultracodeClarified).toBe(false);
  });

  it('rejects malformed payloads and non-CLAR or wrong-revision requirements', () => {
    const { store } = fixture();
    expect(() => store.commitClarificationCheckpoint({ ...pending, payloadJson: '{' })).toThrow(SyntaxError);
    expect(() => store.commitClarificationCheckpoint({ ...pending, finalRequirements: [{ ...clar('REQ-1'), kind: 'REQ' }] }))
      .toThrow(/must be CLARs/);
    expect(() => store.commitClarificationCheckpoint({ ...pending, finalRequirements: [{ ...clar('CLAR-1'), revisionIntroduced: 2 }] }))
      .toThrow(/current objective revision/);
    expect(store.getClarificationCheckpoint('run', 1)).toBeNull();
    expect(requirements(store)).toEqual([]);
    expect(store.listRuns()[0]?.ultracodeClarified).toBe(false);
  });

  it('fences a non-owner with the correct sequence and the original owner after expiry', () => {
    const { store, open, expire } = fixture();
    expect(store.commitClarificationCheckpoint(pending)).toBe(true);
    const first = store.getClarificationCheckpoint('run', 1)!;
    const finish = { ...pending, expectedSeq: first.seq, payloadJson: closedPayload, finalRequirements: [clar('CLAR-format')] };
    const stranger = open();
    expect(stranger.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(() => stranger.commitClarificationCheckpoint(finish)).toThrow(RunLockedError);
    expire();
    expect(() => store.commitClarificationCheckpoint(finish)).toThrow(RunLockedError);
    expect(store.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(requirements(store)).toEqual([]);
    expect(store.listRuns()[0]?.ultracodeClarified).toBe(false);

    stranger.takeoverRunLease('run', 'new-owner', process.pid, 60_000);
    expect(() => store.commitClarificationCheckpoint(finish)).toThrow(RunLockedError);
    expect(stranger.getClarificationCheckpoint('run', 1)).toEqual(first);
    expect(stranger.commitClarificationCheckpoint(finish)).toBe(true);
  });
});
