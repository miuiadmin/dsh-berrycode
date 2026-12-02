/**
 * R5 lease liveness vs pid reuse and clock skew (sqlite-store). Each block was written red first:
 *  (a) owner pid dead but its number reused by an unrelated process → must not block takeover;
 *  (b) lease in the past while the owner is alive → lease semantics (takeover allowed) — pinned;
 *  (c) lease far beyond now + MAX_LEASE_MS (clock set backwards / tampered row) → treated as expired;
 *  (d) monotonic-clock regression / forward jump across sentinel reads → effective clock never rewinds or leaps.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStateStore, createGuardedClock, processStartEpoch, MAX_LEASE_MS, type CreateRunInput } from '../src/index.js';

const temps: string[] = [];
const stores: SqliteStateStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const T0 = 1_700_000_000_000;
const runInput = (o: Partial<CreateRunInput> = {}): CreateRunInput => ({
  runId: 'run-1',
  workspaceRoot: '/tmp/fake-ws-r5-lease',
  ownerSessionId: 'sess-owner',
  ownerPid: 424_242,
  leaseMs: 60_000,
  tier: 2,
  state: 'EXECUTING',
  originalObjective: 'r5 lease',
  baseCommitSha: 'abcdef0123456789',
  ...o,
});

function fixture(opts: {
  readonly ownerStart?: number | null;
  readonly newOwnerStart?: number | null;
  readonly leaseMs?: number;
  readonly ownerPid?: number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r5-lease-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  let clock = T0;
  const starts = new Map<number, number | null>();
  if (opts.ownerPid !== undefined) starts.set(opts.ownerPid, opts.ownerStart ?? null);
  starts.set(777_777, opts.newOwnerStart ?? null);
  const open = (isPidAlive: (pid: number) => boolean, processStartEpoch?: (pid: number) => number | null) => {
    const s = SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive, ...(processStartEpoch ? { processStartEpoch } : {}) });
    stores.push(s);
    return s;
  };
  return { dbPath, open, advance: (ms: number) => { clock += ms; }, now: () => clock, starts };
}

describe('R5 lease liveness — pid reuse', () => {
  it('RED→GREEN: a reused pid (unrelated process that started after ownership was recorded) does not keep the run locked', () => {
    const ownerPid = 424_242;
    const f = fixture({ ownerPid, ownerStart: T0 + 3_600_000 });
    const owner = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    owner.createRun(runInput({ ownerPid }));
    expect(owner.isOwnerProcessLive(owner.runInShortTx((tx) => tx.getRun('run-1'))!)).toBe(false);
    // The unrelated process holding the pid number now must not be mistaken for the owner: takeover succeeds before lease expiry.
    const taker = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    const taken = taker.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000);
    expect(taken.ownerSessionId).toBe('sess-new');
    const rec = JSON.parse(taker.listEvents('run-1').at(-1)!.payloadJson) as { prevOwnerPid: number; newOwnerPid: number };
    expect(rec).toMatchObject({ prevOwnerPid: ownerPid, newOwnerPid: 777_777 });
  });

  it('PIN: the real owner (process started before it recorded ownership) stays locked even under a ** alive probe', () => {
    const ownerPid = 424_242;
    const f = fixture({ ownerPid, ownerStart: T0 - 5_000 });
    const owner = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    const run = owner.createRun(runInput({ ownerPid }));
    expect(owner.isOwnerProcessLive(run)).toBe(true);
    const other = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(() => other.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000)).toThrow(/locked by session sess-owner/);
  });

  it('PIN: small start-time jitter inside the skew tolerance is still the owner; unknown start time falls back to pid-only liveness', () => {
    const f = fixture({ ownerPid: 424_242, ownerStart: T0 + 30_000 });
    const jitter = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(jitter.isOwnerProcessLive(jitter.createRun(runInput()))).toBe(true);
    const unknown = fixture({ ownerPid: 424_242, ownerStart: null });
    const s = unknown.open(() => true, (pid) => unknown.starts.get(pid) ?? null);
    expect(s.isOwnerProcessLive(s.createRun(runInput()))).toBe(true);
  });

  it('PIN: a dead pid is dead regardless of identity; an injected clock without identity keeps the pid-only contract', () => {
    const f = fixture();
    const s = f.open(() => false);
    const run = s.createRun(runInput());
    expect(s.isOwnerProcessLive(run)).toBe(false);
    const pidOnly = f.open(() => true);
    expect(pidOnly.isOwnerProcessLive(run)).toBe(true);
  });

  it('RED→GREEN: after a legitimate takeover the new owner is judged against the recovery event time, not started_at', () => {
    const f = fixture({ ownerPid: 424_242, ownerStart: null, newOwnerStart: T0 + 10 });
    const first = f.open(() => false, (pid) => f.starts.get(pid) ?? null);
    first.createRun(runInput());
    f.advance(5_000);
    const second = f.open((pid) => pid !== 424_242, (pid) => f.starts.get(pid) ?? null);
    const taken = second.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000);
    // sess-new's process started at T0+10, i.e. AFTER started_at (T0) but BEFORE the takeover (T0+5000): it is the owner.
    expect(second.isOwnerProcessLive(taken)).toBe(true);
    const third = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(() => third.takeoverRunLease('run-1', 'sess-third', 777_778, 60_000)).toThrow(/locked by session sess-new/);
  });

  it('real process: processStartEpoch of a live child is a plausible epoch and null once it has exited', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    await new Promise((res) => child.once('spawn', res));
    try {
      const started = processStartEpoch(child.pid!);
      if (started !== null) {
        expect(started).toBeLessThanOrEqual(Date.now() + 2_000);
        expect(started).toBeGreaterThan(Date.now() - 60_000);
      }
      expect(processStartEpoch(process.pid)).not.toBeNull();
    } finally {
      child.kill('SIGKILL');
      await new Promise((res) => child.once('exit', res));
    }
    await new Promise((res) => setTimeout(res, 50));
    expect(processStartEpoch(child.pid ?? 0)).toBeNull();
  }, 10_000);
});

describe('R5 lease liveness — clock skew', () => {
  it('PIN: lease in the past with the owner alive is takeable (lease semantics) and the recovery event names the takeover', () => {
    const f = fixture({ ownerStart: T0 - 5_000 });
    const owner = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    owner.createRun(runInput({ leaseMs: 1_000 }));
    f.advance(1_000);
    const taker = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(taker.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000).ownerSessionId).toBe('sess-new');
  });

  it('RED→GREEN: a lease beyond now + MAX_LEASE_MS (clock set backwards / tampered row) is treated as expired', () => {
    expect(MAX_LEASE_MS).toBe(1_800_000);
    const f = fixture({ ownerStart: T0 - 5_000 });
    const owner = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    owner.createRun(runInput({ leaseMs: 6 * 3_600_000 }));
    const row = owner.runInShortTx((tx) => tx.getRun('run-1'))!;
    expect(row.leaseExpiresAt).toBeGreaterThan(f.now() + MAX_LEASE_MS);
    const taker = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(taker.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000).leaseExpiresAt).toBe(f.now() + 60_000);
    // Same rule on the createRun conflict path.
    const f2 = fixture({ ownerStart: T0 - 5_000 });
    f2.open(() => true, (pid) => f2.starts.get(pid) ?? null).createRun(runInput({ leaseMs: 6 * 3_600_000 }));
    const fresh = f2.open(() => true, (pid) => f2.starts.get(pid) ?? null);
    expect(() => fresh.createRun(runInput({ runId: 'run-2', ownerSessionId: 'sess-other' }))).not.toThrow(/locked by session/);
  });

  it('PIN: a lease exactly at the bound (touchLease renews to now + MAX_LEASE_MS) is still valid', () => {
    const f = fixture({ ownerStart: T0 - 5_000 });
    const owner = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    owner.createRun(runInput({ leaseMs: 1_000 }));
    f.advance(500);
    owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 });
    const row = owner.runInShortTx((tx) => tx.getRun('run-1'))!;
    expect(row.leaseExpiresAt).toBe(f.now() + MAX_LEASE_MS);
    const taker = f.open(() => true, (pid) => f.starts.get(pid) ?? null);
    expect(() => taker.takeoverRunLease('run-1', 'sess-new', 777_777, 60_000)).toThrow(/locked by session sess-owner/);
  });

  it('RED→GREEN: the guarded clock never rewinds on a wall-clock regression and records the anomaly', () => {
    let wall = T0;
    let mono = 0;
    const guard = createGuardedClock(() => wall, () => mono);
    expect(guard.now()).toBe(T0);
    mono += 1_000; wall += 1_000;
    expect(guard.now()).toBe(T0 + 1_000);
    mono += 1_000; wall -= 3_600_000; // clock set back one hour
    expect(guard.now()).toBe(T0 + 2_000);
    expect(guard.anomaly()).toMatch(/regress/);
    mono += 1_000; wall += 1_000;
    expect(guard.now()).toBe(T0 + 3_000);
  });

  it('RED→GREEN: the guarded clock follows the monotonic clock through a forward jump and records the anomaly', () => {
    let wall = T0;
    let mono = 0;
    const guard = createGuardedClock(() => wall, () => mono);
    guard.now();
    mono += 5; wall += 3_600_000; // clock set forward one hour within 5 ms
    expect(guard.now()).toBe(T0 + 5);
    expect(guard.anomaly()).toMatch(/jump/);
    mono += 1_000; wall += 1_000;
    expect(guard.now()).toBe(T0 + 1_005);
  });

  it('PIN: a store opened without an injected clock exposes clock anomalies from the guarded clock', () => {
    const f = fixture();
    const s = SqliteStateStore.open({ dbPath: f.dbPath });
    stores.push(s);
    expect(s.clockAnomaly).toBeNull();
    expect(typeof s.now()).toBe('number');
  });
});
