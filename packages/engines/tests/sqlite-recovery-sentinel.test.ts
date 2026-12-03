import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeEventHash, GENESIS_HASH } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStateStore, type CreateRunInput } from '../src/index.js';

interface RecoveryPayload {
  prevOwnerSessionId: string;
  prevOwnerPid: number;
  prevLeaseExpiresAt: number;
  newOwnerSessionId: string;
  newOwnerPid: number;
  newLeaseExpiresAt: number;
}

/** Takeover by `sess-2` through the real API, then rewrite the newest recovery event so exactly one field disagrees with `runs`. */
function takeoverThenForge(dbPath: string, forge: (payload: RecoveryPayload) => RecoveryPayload): void {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT event_hash,payload_json FROM events WHERE run_id='run-1' AND kind='recovery' ORDER BY seq DESC LIMIT 1").get() as {
      event_hash: string;
      payload_json: string;
    };
    const prev = db
      .prepare("SELECT event_hash FROM events WHERE run_id='run-1' AND kind<>'recovery' ORDER BY seq DESC LIMIT 1")
      .get() as { event_hash: string } | undefined;
    const payload = JSON.stringify(forge(JSON.parse(row.payload_json) as RecoveryPayload));
    // The event stays last in the chain, so re-chaining it from its predecessor keeps the hash chain intact.
    const hash = computeEventHash(prev?.event_hash ?? GENESIS_HASH, 'recovery', payload);
    db.prepare("UPDATE events SET event_hash=?,payload_json=? WHERE run_id='run-1' AND kind='recovery'").run(hash, payload);
  } finally {
    db.close();
  }
}

const temps: string[] = [];
const stores: SqliteStateStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const runInput = (o: Partial<CreateRunInput> = {}): CreateRunInput => ({
  runId: 'run-1',
  workspaceRoot: '/tmp/fake-ws-recovery',
  ownerSessionId: 'sess-1',
  ownerPid: 1001,
  leaseMs: 1_000,
  tier: 2,
  originalObjective: 'obj',
  baseCommitSha: 'abcdef0123456789',
  ...o,
});

function openPair() {
  const dir = mkdtempSync(join(tmpdir(), 'berry-recovery-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  let clock = 10_000;
  let deadPid = -1;
  const opts = { dbPath, now: () => clock, isPidAlive: (pid: number) => pid !== deadPid };
  const a = SqliteStateStore.open(opts);
  stores.push(a);
  a.createRun(runInput());
  // V2-R3 S1: a reopened store requires every non-IDLE run to carry a matching transition event.
  a.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
  clock = 2_000_000; // lease expired (the transition append above renewed it to 10_000 + 1_800_000)
  return { dbPath, a, opts, setClock: (v: number) => (clock = v), killPid: (pid: number) => (deadPid = pid) };
}

function lastRecovery(dbPath: string): Record<string, unknown> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT payload_json FROM events WHERE kind='recovery' ORDER BY seq DESC LIMIT 1").get() as { payload_json: string };
    return JSON.parse(row.payload_json) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

describe('V2-R08 recovery sentinel', () => {
  it.each([
    ['newOwnerSessionId', (p: RecoveryPayload) => ({ ...p, newOwnerSessionId: 'sess-other' })],
    ['newOwnerPid', (p: RecoveryPayload) => ({ ...p, newOwnerPid: 9999 })],
    ['newLeaseExpiresAt', (p: RecoveryPayload) => ({ ...p, newLeaseExpiresAt: p.newLeaseExpiresAt + 1 })],
  ])('refuses a takeover whose newest recovery event mismatches the runs row on %s alone', (_field, forge) => {
    const { dbPath, a, opts } = openPair();
    const b = SqliteStateStore.open(opts);
    stores.push(b);
    b.takeoverRunLease('run-1', 'sess-2', 2002, 30_000);
    expect(lastRecovery(dbPath)).toEqual({
      prevOwnerSessionId: 'sess-1',
      prevOwnerPid: 1001,
      prevLeaseExpiresAt: expect.any(Number),
      newOwnerSessionId: 'sess-2',
      newOwnerPid: 2002,
      newLeaseExpiresAt: expect.any(Number),
    });
    takeoverThenForge(dbPath, forge);
    expect(a.assertIntegritySentinel().ok).toBe(false);
  });

  it('refuses a row rolled back to an older recovery owner: a stale matching recovery event does not rescue it', () => {
    const { dbPath, a, opts, killPid } = openPair();
    const b = SqliteStateStore.open(opts);
    stores.push(b);
    const takenByB = b.takeoverRunLease('run-1', 'sess-2', 2002, 30_000);
    killPid(2002);
    const c = SqliteStateStore.open(opts);
    stores.push(c);
    c.takeoverRunLease('run-1', 'sess-3', 3003, 30_000);
    expect(lastRecovery(dbPath)).toMatchObject({ prevOwnerSessionId: 'sess-2', newOwnerSessionId: 'sess-3' });
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE runs SET owner_session_id='sess-2',owner_pid=2002,lease_expires_at=? WHERE run_id='run-1'").run(takenByB.leaseExpiresAt);
    } finally {
      db.close();
    }
    expect(a.assertIntegritySentinel().ok).toBe(false);
  });

  it('takeover writes a recovery event with (session, pid, lease) and the old owner accepts it', () => {
    const { dbPath, a, opts } = openPair();
    const b = SqliteStateStore.open(opts);
    stores.push(b);
    const taken = b.takeoverRunLease('run-1', 'sess-2', 2002, 30_000);
    const rec = lastRecovery(dbPath);
    expect(rec).toMatchObject({ newOwnerSessionId: 'sess-2', newOwnerPid: 2002, newLeaseExpiresAt: taken.leaseExpiresAt });
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('flags a forged recovery event whose pid / lease do not match the runs row', () => {
    const { dbPath, a } = openPair();
    const db = new DatabaseSync(dbPath);
    try {
      const prev = db.prepare("SELECT event_hash FROM events WHERE run_id='run-1' ORDER BY seq DESC LIMIT 1").get() as
        | { event_hash: string }
        | undefined;
      const payload = JSON.stringify({ prevOwnerSessionId: 'sess-1', newOwnerSessionId: 'evil', newOwnerPid: 1 });
      const hash = computeEventHash(prev?.event_hash ?? GENESIS_HASH, 'recovery', payload);
      db.prepare("INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES ('run-1',NULL,'recovery',?,?,20000)").run(
        hash,
        payload,
      );
      db.prepare("UPDATE runs SET owner_session_id='evil',owner_pid=7777,lease_expires_at=999999 WHERE run_id='run-1'").run();
    } finally {
      db.close();
    }
    expect(a.assertIntegritySentinel().ok).toBe(false);
  });

  it('F-06: PAUSED takeover records pausedTakeover: true and lets a live owner prune cleanly without false tamper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-recovery-paused-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const opts = { dbPath, now: () => 10_000, isPidAlive: () => true };
    const a = SqliteStateStore.open(opts);
    stores.push(a);
    a.createRun(runInput({ state: 'PAUSED', leaseMs: 1_800_000 }));
    a.runInShortTx((tx) => {
      tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'pause_scoping', from: 'SCOPING', to: 'PAUSED', reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' }));
      a.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' });
    });

    const b = SqliteStateStore.open(opts);
    stores.push(b);
    const taken = b.takeoverRunLease('run-1', 'sess-2', 2002, 30_000, () => false);
    expect(lastRecovery(dbPath)).toMatchObject({
      newOwnerSessionId: 'sess-2',
      newOwnerPid: 2002,
      newLeaseExpiresAt: taken.leaseExpiresAt,
      pausedTakeover: true,
    });
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });

    // Forged recovery without pausedTakeover while original lease is live & PID alive must still fail
    takeoverThenForge(dbPath, (p) => {
      const rest = { ...p } as Record<string, unknown>;
      delete rest.pausedTakeover;
      return rest as unknown as RecoveryPayload;
    });
    // Wait: a already pruned run-1 above; verify on a fresh pair that omitting pausedTakeover fails
    const dir2 = mkdtempSync(join(tmpdir(), 'berry-recovery-live-'));
    temps.push(dir2);
    const db2 = join(dir2, 'state.db');
    const opts2 = { dbPath: db2, now: () => 10_000, isPidAlive: () => true };
    const a2 = SqliteStateStore.open(opts2);
    stores.push(a2);
    a2.createRun(runInput({ leaseMs: 1_800_000 }));
    a2.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
    const b2 = SqliteStateStore.open(opts2);
    stores.push(b2);
    b2.takeoverRunLease('run-1', 'sess-2', 2002, 30_000, () => false);
    expect(a2.assertIntegritySentinel().ok).toBe(false);
  });
});
