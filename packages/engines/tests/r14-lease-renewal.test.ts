/**
 * R14 P1 — lease renewal + owner identity after restart (sqlite-store). Written red first.
 *
 *  (A) `#touchLease` used `lease_expires_at > now`: once a long step outlived the lease the OWNER could never write
 *      again (permanent self-lock, no renewal path at all in production). Renewal is now owner-identity based
 *      (+ the R5 anti-tamper bound `lease_expires_at <= now + MAX_LEASE_MS`), so the owner keeps renewing while
 *      every other session still fails closed. Staleness beyond the bound is still refused (W101 F-01); the explicit
 *      owner heartbeat `renewRunLease` is the escape hatch for a step longer than the bound.
 *  (A2) `renewRunLease` is the explicit owner heartbeat and refuses anybody who is not the current owner.
 *  (B) `ownerSessionOf` only read the in-memory `#owners` map, which `close()` clears → after a restart the store
 *      answered `null` for runs it owns.
 *  (B2) FENCING: a store that legitimately LOST ownership must never answer with the new owner's session; a late
 *      forced pause from a stale host has to keep failing (W101 F-03 / F-04, evals/wave101-sqlite-fencing.test.ts).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunLockedError, SqliteStateStore, MAX_LEASE_MS, type CreateRunInput } from '../src/index.js';

const temps: string[] = [];
const stores: SqliteStateStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const T0 = 1_700_000_000_000;
const OWNER_PID = 424_242;
const OTHER_PID = 777_777;
const WS = '/tmp/fake-ws-r14-lease';

const runInput = (o: Partial<CreateRunInput> = {}): CreateRunInput => ({
  runId: 'run-1',
  workspaceRoot: WS,
  ownerSessionId: 'sess-owner',
  ownerPid: OWNER_PID,
  leaseMs: MAX_LEASE_MS,
  tier: 2,
  state: 'EXECUTING',
  originalObjective: 'r14 lease renewal',
  baseCommitSha: 'abcdef0123456789',
  ...o,
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r14-lease-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  let clock = T0;
  const open = (pidAlive: (pid: number) => boolean = () => true) => {
    const s = SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: pidAlive });
    stores.push(s);
    return s;
  };
  return {
    dbPath,
    open,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const rowOf = (s: SqliteStateStore, runId = 'run-1') => s.runInShortTx((tx) => tx.getRun(runId))!;

describe('R14-A: the owner renews its own lease — a long step no longer self-locks', () => {
  it('RED→GREEN: a write on an owner-expired lease (20 minutes past expiry) succeeds and renews lease_expires_at', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 10 * 60_000 }));
    // Expiry 25 minutes ago: the owner's own 10-minute lease has expired, and by less than MAX_LEASE_MS — a step that
    // runs longer than its lease without renewing outlives the old predicate (before R14 this write threw RunLockedError).
    f.advance(35 * 60_000);
    expect(rowOf(owner).leaseExpiresAt).toBeLessThanOrEqual(f.now());
    expect(() => owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).not.toThrow();
    expect(rowOf(owner).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    // …and the run is still protected from everybody else.
    const other = f.open();
    expect(() => other.takeoverRunLease('run-1', 'sess-other', OTHER_PID, MAX_LEASE_MS)).toThrow(/locked by session sess-owner/);
  });

  it('PIN (W101 F-01, evolved): a far-future lease is clamped on renewal, a long-stale row is still refused', () => {
    const f = fixture();
    const owner = f.open();
    // (a) a lease far beyond the window (clock set back / tampered row) is clamped, never extended.
    owner.createRun(runInput({ leaseMs: 6 * 3_600_000 }));
    expect(rowOf(owner).leaseExpiresAt).toBeGreaterThan(f.now() + MAX_LEASE_MS);
    owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 });
    expect(rowOf(owner).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    // (b) a row whose expiry lies before `now - MAX_LEASE_MS` cannot be revived by an incidental write.
    const g = fixture();
    const stale = g.open();
    stale.createRun(runInput({ runId: 'run-old', leaseMs: 1_000 }));
    g.advance(2 * MAX_LEASE_MS);
    expect(() => stale.updateRunFields('run-old', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('RED→GREEN: a 45-minute step (the reproduction) self-heals through the owner heartbeat and keeps running', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: MAX_LEASE_MS }));
    f.advance(45 * 60_000);
    // Before R14 the dead end was permanent: no renewal API existed and the write predicate needed an unexpired lease.
    owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, MAX_LEASE_MS);
    expect(() => owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).not.toThrow();
    expect(rowOf(owner).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    const other = f.open();
    expect(() => other.takeoverRunLease('run-1', 'sess-other', OTHER_PID, MAX_LEASE_MS)).toThrow(/locked by session sess-owner/);
  });

  it('RED→GREEN: a store that lost the run cannot renew it (fails closed with RunLockedError)', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 1_000 }));
    f.advance(1_000);
    const taker = f.open();
    taker.takeoverRunLease('run-1', 'sess-other', OTHER_PID, MAX_LEASE_MS);
    expect(() => owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('RED→GREEN: an unchanged, still-valid lease keeps being renewed (leaseValid invariant is preserved)', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 1_000 }));
    f.advance(500);
    owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 });
    expect(rowOf(owner).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
  });
});

describe('R14-A2: renewRunLease — explicit owner heartbeat', () => {
  it('RED→GREEN: the owner heartbeats its own lease and extends it to now + leaseMs', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 60_000 }));
    f.advance(30_000);
    const renewed = owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 60_000);
    expect(renewed.leaseExpiresAt).toBe(f.now() + 60_000);
    expect(renewed.updatedAt).toBe(f.now());
    expect(rowOf(owner).leaseExpiresAt).toBe(f.now() + 60_000);
  });

  it('RED→GREEN: renewal works after the lease already expired (the owner is never self-locked)', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 1_000 }));
    f.advance(45 * 60_000);
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 60_000).leaseExpiresAt).toBe(f.now() + 60_000);
  });

  it('RED→GREEN: leaseMs is clamped into [1, MAX_LEASE_MS] and defaults to MAX_LEASE_MS', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput());
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 10 * MAX_LEASE_MS).leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 0).leaseExpiresAt).toBe(f.now() + 1);
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, -5).leaseExpiresAt).toBe(f.now() + 1);
    expect(owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 250_000).leaseExpiresAt).toBe(f.now() + 250_000);
  });

  it('RED→GREEN: a non-owner session, a foreign pid, an unknown store and a take-over run are all refused', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ leaseMs: 60_000 }));
    // Wrong session / wrong pid on the rightful owner's own store.
    expect(() => owner.renewRunLease('run-1', 'sess-other', OWNER_PID, 60_000)).toThrow(RunLockedError);
    expect(() => owner.renewRunLease('run-1', 'sess-owner', OTHER_PID, 60_000)).toThrow(RunLockedError);
    // A store that never held the run (value-only, no capability).
    const stranger = f.open();
    expect(() => stranger.renewRunLease('run-1', 'sess-owner', OWNER_PID, 60_000)).toThrow(RunLockedError);
    // After a legitimate take-over the original owner can no longer heartbeat.
    f.advance(60_000);
    const taker = f.open();
    taker.takeoverRunLease('run-1', 'sess-other', OTHER_PID, MAX_LEASE_MS);
    expect(() => owner.renewRunLease('run-1', 'sess-owner', OWNER_PID, 60_000)).toThrow(RunLockedError);
    expect(taker.renewRunLease('run-1', 'sess-other', OTHER_PID, 60_000).leaseExpiresAt).toBe(f.now() + 60_000);
  });
});
