/**
 * V2-R4 (R3 residual 1): runs WITHOUT any transition event are no longer skipped by the open-time consistency check.
 *
 * Only a row still in its `createRun` shape (pause_reason NULL) may lack a transition. The store API accepts any creation
 * state and lets `updateRunFields` / `updateRunState` set every other column without events (contract pinned by evals), so
 * only pause_reason is compared. A deleted transition history is additionally caught by the anchor, pinned here for the
 * zero-events case.
 */
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneTamperedError, SqliteStateStore, type CreateRunInput } from '../src/sqlite-store.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const runInput = (runId: string, ws: string, state?: CreateRunInput['state']): CreateRunInput => ({
  runId,
  workspaceRoot: ws,
  ownerSessionId: 'sess-1',
  ownerPid: 1001,
  leaseMs: 60_000,
  tier: 2,
  state,
  originalObjective: 'obj',
  baseCommitSha: 'a'.repeat(40),
});

interface Fixture {
  readonly dbPath: string;
  readonly ws: string;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'berry-eventless-run-'));
  temps.push(dir);
  return { dbPath: join(dir, 'state.db'), ws: join(dir, 'ws') };
}

function raw(dbPath: string, fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

const reopen = (dbPath: string): void => SqliteStateStore.open({ dbPath }).close();
const deleteAllEvents = (dbPath: string): void => raw(dbPath, (db) => db.exec("DELETE FROM events WHERE run_id='run-1'"));

describe('V2-R4 residual 1: a run without any transition event', () => {
  it('createRun + reopen keeps the store API contract (default, IDLE, SCOPING, EXECUTING creation states)', () => {
    for (const state of [undefined, 'IDLE', 'SCOPING', 'EXECUTING', 'VERIFYING'] as const) {
      const f = fixture();
      const s = SqliteStateStore.open({ dbPath: f.dbPath });
      expect(s.createRun(runInput('run-1', f.ws, state)).state).toBe(state ?? 'SCOPING');
      s.close();
      expect(() => reopen(f.dbPath)).not.toThrow();
    }
  });

  it('a fresh IDLE row with default counters and no events opens (the /berry start crash-window shape)', () => {
    const f = fixture();
    SqliteStateStore.open({ dbPath: f.dbPath }).createRun(runInput('run-1', f.ws, 'IDLE'));
    expect(() => reopen(f.dbPath)).not.toThrow();
  });

  it('refuses a deleted transition history that left a pause_reason even when no anchor exists', () => {
    const f = fixture();
    const s = SqliteStateStore.open({ dbPath: f.dbPath });
    s.createRun(runInput('run-1', f.ws));
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
    s.runInShortTx((tx) => {
      tx.updateRunState('run-1', 'PAUSED', null);
      tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'pause_or_stop', from: 'SCOPING', to: 'PAUSED', reason: 'HUMAN_PAUSE' }));
    });
    s.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' });
    s.close();
    deleteAllEvents(f.dbPath);
    unlinkSync(`${f.dbPath}.anchor`);
    expect(() => reopen(f.dbPath)).toThrow(/pause_reason=HUMAN_PAUSE on a run without any transition event/);
  });

  it('store contract pin: createRun + updateRunFields/updateRunState without events (state/outcome/unit/epoch/progress) reopens', () => {
    const f = fixture();
    const s = SqliteStateStore.open({ dbPath: f.dbPath });
    s.createRun(runInput('run-1', f.ws));
    s.updateRunFields('run-1', {
      activeUnitId: 'unit-1',
      workspaceTreeEpoch: 7,
      ultracodeClarified: true,
      unitsDoneSinceAssess: 3,
      state: 'IDLE',
      outcome: 'completed',
    });
    s.close();
    expect(() => reopen(f.dbPath)).not.toThrow();
  });

  it('anchor pins the zero-events case: every event of an anchored run deleted -> tamper', () => {
    const f = fixture();
    const s = SqliteStateStore.open({ dbPath: f.dbPath });
    s.createRun(runInput('run-1', f.ws));
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', JSON.stringify({ step: 1 })));
    s.close();
    deleteAllEvents(f.dbPath);
    expect(() => reopen(f.dbPath)).toThrow(/Rollback\/truncation detected on open/);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath })).toThrow(ControlPlaneTamperedError);
  });
});
