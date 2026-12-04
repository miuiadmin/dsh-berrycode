import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyEventHashChain, type RunOutcome, type RunState } from '@berrycode/core';
import { expect, it } from 'vitest';
import { ControlPlaneTamperedError, SqliteStateStore } from '../src/sqlite-store.js';

const legacyId = 'run-legacy';
const nextId = 'run-next';
const reason = 'Stop scoping — user request';
const start = { event: 'start_run', from: 'IDLE', to: 'SCOPING', tier: 2 };
const cancel = { event: 'cancel', from: 'SCOPING', to: 'IDLE' };
const pause = { event: 'pause_scoping', from: 'SCOPING', to: 'PAUSED' };

type Payload = Record<string, unknown>;
interface LegacyStop {
  canonical: Payload | null;
  duplicate: Payload | null;
  state: RunState;
  outcome: RunOutcome;
  pauseReason?: string;
  between?: { kind: 'checkpoint' | 'transition'; payload: Payload };
  duplicateUnitId?: string;
  clearOutcome?: boolean;
}

function withFixture(test: (dbPath: string, workspaceRoot: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'berry-legacy-cancel-'));
  try {
    test(join(root, 'state.db'), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function startRun(store: SqliteStateStore, workspaceRoot: string, runId: string): void {
  store.createRun({
    runId,
    workspaceRoot,
    ownerSessionId: 'session-' + runId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 2,
    state: 'IDLE',
    originalObjective: 'Check a legacy stop against its immutable event ledger',
    baseCommitSha: '0'.repeat(40),
  });
  store.runInShortTx((tx) => {
    tx.updateRunState(runId, 'SCOPING', null);
    tx.appendEvent(runId, 'transition', JSON.stringify(start));
  });
}

function writeLegacyStop(dbPath: string, workspaceRoot: string, stop: LegacyStop) {
  const store = SqliteStateStore.open({ dbPath, workspaceRoot });
  try {
    startRun(store, workspaceRoot, legacyId);
    // Prior to 71c8d9b, berry_step stop called applyTr (row + canonical event in one tx),
    // then logEv (an event-only tx). Use the same path to get the real hashes and anchor.
    store.runInShortTx((tx) => {
      tx.updateRunState(legacyId, stop.state, stop.outcome);
      if (stop.pauseReason !== undefined) store.updateRunFields(legacyId, { pauseReason: stop.pauseReason });
      if (stop.canonical) tx.appendEvent(legacyId, 'transition', JSON.stringify(stop.canonical));
    });
    if (stop.between) {
      const { kind, payload } = stop.between;
      store.runInShortTx((tx) => tx.appendEvent(legacyId, kind, JSON.stringify(payload)));
    }
    if (stop.duplicate) {
      store.runInShortTx((tx) => tx.appendEvent(legacyId, 'transition', JSON.stringify(stop.duplicate), stop.duplicateUnitId));
    }
    if (stop.clearOutcome) {
      // Use a real transaction to keep the anchor current: consistency must reject the row itself.
      store.runInShortTx((tx) => tx.updateRunState(legacyId, stop.state, null));
    }
    return store.listEvents(legacyId);
  } finally {
    store.close();
  }
}

function readStopRow(dbPath: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT state, outcome, pause_reason FROM runs WHERE run_id=?').get(legacyId);
  } finally {
    db.close();
  }
}

const legacyCancel = (why: string): LegacyStop => ({
  canonical: { ...cancel, outcome: 'cancelled', ...(why ? { reason: why } : {}) },
  duplicate: { ...cancel, reason: why },
  state: 'IDLE',
  outcome: 'cancelled',
});

const legacyPause = (why: string): LegacyStop => ({
  canonical: { ...pause, ...(why ? { reason: why } : {}) },
  duplicate: { ...pause, reason: why },
  state: 'PAUSED',
  outcome: null,
});

it.each([reason, ''])('cold-opens a legacy cancel with reason %j and starts the next run', (why) => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, legacyCancel(why));
    const cancelled = { state: 'IDLE', outcome: 'cancelled', pause_reason: null };
    expect(readStopRow(dbPath)).toEqual(cancelled);
    expect(before.map(({ kind, payloadJson }) => [kind, JSON.parse(payloadJson)])).toEqual([
      ['transition', start],
      ['transition', { ...cancel, outcome: 'cancelled', ...(why ? { reason: why } : {}) }],
      ['transition', { ...cancel, reason: why }],
    ]);
    expect(verifyEventHashChain(before)).toMatchObject({ ok: true });

    const readOnly = SqliteStateStore.open({ dbPath, workspaceRoot, readOnly: true });
    try {
      expect(readOnly.snapshotPinned).toBe(true);
      expect(readOnly.getActiveRun(workspaceRoot)).toBeNull();
      expect(readOnly.listEvents(legacyId)).toEqual(before);
    } finally {
      readOnly.close();
    }

    const writable = SqliteStateStore.open({ dbPath, workspaceRoot });
    try {
      expect(writable.snapshotPinned).toBe(false);
      expect(writable.listEvents(legacyId)).toEqual(before);
      startRun(writable, workspaceRoot, nextId);
      expect(writable.getActiveRun(workspaceRoot)).toMatchObject({ runId: nextId, state: 'SCOPING' });
    } finally {
      writable.close();
    }

    const reopened = SqliteStateStore.open({ dbPath, workspaceRoot, readOnly: true });
    try {
      const events = reopened.listEvents(legacyId);
      expect(events).toEqual(before);
      expect(verifyEventHashChain(events)).toMatchObject({ ok: true });
      expect(readStopRow(dbPath)).toEqual(cancelled);
      expect(reopened.getActiveRun(workspaceRoot)).toMatchObject({ runId: nextId, state: 'SCOPING' });
      const nextEvents = reopened.listEvents(nextId);
      expect(nextEvents.map(({ payloadJson }) => payloadJson)).toEqual([JSON.stringify(start)]);
      expect(verifyEventHashChain(nextEvents)).toMatchObject({ ok: true });
    } finally {
      reopened.close();
    }
  });
});

it.each([reason, ''])('cold-opens a legacy pause with reason %j and no persisted pause reason', (why) => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, legacyPause(why));
    expect(before.map(({ payloadJson }) => JSON.parse(payloadJson))).toEqual([
      start,
      { ...pause, ...(why ? { reason: why } : {}) },
      { ...pause, reason: why },
    ]);
    for (const readOnly of [true, false]) {
      const reopened = SqliteStateStore.open({ dbPath, workspaceRoot, readOnly });
      try {
        expect(reopened.getActiveRun(workspaceRoot)).toMatchObject({ runId: legacyId, state: 'PAUSED', outcome: null });
        const events = reopened.listEvents(legacyId);
        expect(events).toEqual(before);
        expect(verifyEventHashChain(events)).toMatchObject({ ok: true });
      } finally {
        reopened.close();
      }
    }
    expect(readStopRow(dbPath)).toEqual({ state: 'PAUSED', outcome: null, pause_reason: null });
  });
});

const good = legacyCancel(reason);

it('uses the immediately preceding transition even when a non-transition event intervenes', () => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, {
      ...good,
      between: { kind: 'checkpoint', payload: { note: 'Unrelated event' } },
    });
    const reopened = SqliteStateStore.open({ dbPath, workspaceRoot, readOnly: true });
    try {
      expect(reopened.listEvents(legacyId)).toEqual(before);
      expect(reopened.getActiveRun(workspaceRoot)).toBeNull();
    } finally {
      reopened.close();
    }
  });
});

const completed = { event: 'all_invariants_closed', from: 'VERIFYING', to: 'IDLE' };
const aborted = { event: 'abort', from: 'PAUSED', to: 'IDLE' };
const nearMatches: [string, LegacyStop][] = [
  ['duplicate close', { ...good, canonical: { ...completed, outcome: 'completed', reason }, duplicate: { ...completed, reason }, outcome: 'completed' }],
  ['duplicate abort', { ...good, canonical: { ...aborted, outcome: 'aborted', reason }, duplicate: { ...aborted, reason }, outcome: 'aborted' }],
  ['missing canonical predecessor', { ...good, canonical: null }],
  ['intervening transition', { ...good, between: { kind: 'transition', payload: start } }],
  ['cleared persisted cancel outcome', { ...good, clearOutcome: true }],
  ['missing canonical cancel outcome', { ...good, canonical: { ...cancel, reason } }],
  ['different reason', { ...good, duplicate: { ...cancel, reason: 'Different reason' } }],
  ['nonempty reason with an omitted predecessor reason', { ...good, canonical: { ...cancel, outcome: 'cancelled' } }],
  ['explicitly empty predecessor reason', { ...legacyCancel(''), canonical: { ...cancel, outcome: 'cancelled', reason: '' } }],
  ['no reason key on the duplicate', { ...legacyCancel(''), duplicate: cancel }],
  ['matching but non-string reasons', { ...good, canonical: { ...cancel, outcome: 'cancelled', reason: null }, duplicate: { ...cancel, reason: null } }],
  ['wrong source state on both events', { ...good, canonical: { ...good.canonical, from: 'PAUSED' }, duplicate: { ...good.duplicate, from: 'PAUSED' } }],
  ['wrong persisted state', { ...good, state: 'SCOPING' }],
  ['explicit null outcome on the duplicate', { ...good, duplicate: { ...good.duplicate, outcome: null } }],
  ['unexpected key on the duplicate', { ...good, duplicate: { ...good.duplicate, extra: true } }],
  ['unexpected key on the canonical event', { ...good, canonical: { ...good.canonical, extra: true } }],
  ['unit-scoped duplicate', { ...good, duplicateUnitId: 'unit-1' }],
  ['single pause with missing persisted reason', { ...legacyPause('HUMAN_PAUSE'), duplicate: null }],
  ['legacy pause with contradictory persisted reason', { ...legacyPause(reason), pauseReason: 'HUMAN_PAUSE' }],
];

it.each(nearMatches)('rejects a validly hashed near match: %s', (_name, stop) => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, stop);
    expect(verifyEventHashChain(before)).toMatchObject({ ok: true });
    if (stop.clearOutcome) {
      expect(readStopRow(dbPath)).toEqual({ state: 'IDLE', outcome: null, pause_reason: null });
    }
    for (const readOnly of [true, false]) {
      expect(() => SqliteStateStore.open({ dbPath, workspaceRoot, readOnly }).close()).toThrow(ControlPlaneTamperedError);
    }
  });
});

it('rejects an exact legacy pair if unhashed event metadata diverges from the anchor', () => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, legacyCancel(reason));
    const db = new DatabaseSync(dbPath);
    try {
      expect(db.prepare('UPDATE events SET created_at = created_at + 1 WHERE seq=?').run(before[2]!.seq).changes).toBe(1);
    } finally {
      db.close();
    }
    for (const readOnly of [true, false]) {
      expect(() => SqliteStateStore.open({ dbPath, workspaceRoot, readOnly }).close())
        .toThrow(/State anchor mismatch on open for run run-legacy/);
    }
  });
});

it('rejects an exact legacy cancel payload when the event hash chain no longer matches', () => {
  withFixture((dbPath, workspaceRoot) => {
    const before = writeLegacyStop(dbPath, workspaceRoot, legacyCancel(reason));
    expect(verifyEventHashChain(before)).toMatchObject({ ok: true });
    const db = new DatabaseSync(dbPath);
    try {
      // Change only the serialized bytes, not the parsed legacy shape or the stored hash.
      expect(db.prepare("UPDATE events SET payload_json = payload_json || ' ' WHERE seq=?")
        .run(before[2]!.seq).changes).toBe(1);
    } finally {
      db.close();
    }
    for (const readOnly of [true, false]) {
      expect(() => SqliteStateStore.open({ dbPath, workspaceRoot, readOnly }).close())
        .toThrow(/Offline event hash chain tamper detected on open for run-legacy at index 2/);
    }
  });
});
