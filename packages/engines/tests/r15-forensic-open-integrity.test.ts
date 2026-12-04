/**
 * R15: a forensic read-only open skips open-time verification on purpose (a tampered DB must stay exportable), but
 * "skipped" was reported as "passed": the sentinel only diffed the in-memory snapshot taken *after* the skipped check,
 * so `assertIntegritySentinel()` answered `{ ok: true }` for every forensic handle. It must never do that.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneTamperedError, SqliteStateStore, type CreateRunInput } from '../src/sqlite-store.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const tr = (event: string, from: string, to: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ event, from, to, ...extra });

const runInput = (runId: string, ws: string): CreateRunInput => ({
  runId,
  workspaceRoot: ws,
  ownerSessionId: 'sess-r15',
  ownerPid: 1001,
  leaseMs: 60_000,
  tier: 2,
  originalObjective: 'r15 forensic',
  baseCommitSha: 'a'.repeat(40),
});

interface Fixture {
  readonly dbPath: string;
  readonly anchorPath: string;
}

/** One consistent run (createRun -> start_run -> plan_locked) plus a trailing non-transition event. */
function seed(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r15-forensic-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  const s = SqliteStateStore.open({ dbPath, now: () => 1_000 });
  s.createRun(runInput('run-1', join(dir, 'ws')));
  s.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', tr('start_run', 'IDLE', 'SCOPING')));
  s.runInShortTx((tx) => {
    tx.updateRunState('run-1', 'EXECUTING', null);
    tx.appendEvent('run-1', 'transition', tr('plan_locked', 'SCOPING', 'EXECUTING'));
  });
  s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"tail":true}'));
  s.close();
  return { dbPath, anchorPath: `${dbPath}.anchor` };
}

/** Offline tamper the anchor alone can see: delete the tail event (the chain prefix still verifies). */
function deleteTail(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM events WHERE run_id='run-1' AND seq=(SELECT MAX(seq) FROM events WHERE run_id='run-1')").run();
  } finally {
    db.close();
  }
}

describe('R15 forensic open: "skipped" is never reported as "passed"', () => {
  it('labels a forensic handle skipped-forensic and answers FORENSIC_UNVERIFIED instead of { ok: true }', () => {
    const f = seed();
    const store = SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true });
    try {
      expect(store.openIntegrity).toBe('skipped-forensic');
      expect(store.openIntegrityState.skippedChecks.length).toBeGreaterThan(0);
      const sentinel = store.assertIntegritySentinel();
      expect(sentinel.ok).toBe(false);
      expect(sentinel.ok === false && sentinel.code).toBe('FORENSIC_UNVERIFIED');
    } finally {
      store.close();
    }
  });

  it('still reports an observed tamper on a forensic handle (anomaly outranks unverified)', () => {
    const f = seed();
    deleteTail(f.dbPath);
    const store = SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true });
    try {
      const sentinel = store.assertIntegritySentinel();
      expect(sentinel.ok).toBe(false);
      expect(sentinel.ok === false && sentinel.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(sentinel.ok === false && sentinel.detail).toMatch(/rollback|truncat/i);
    } finally {
      store.close();
    }
  });

  it('keeps exporting a tampered DB through the forensic handle (the reason forensic opens exist)', () => {
    const f = seed();
    deleteTail(f.dbPath);
    const store = SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true });
    try {
      expect(store.listRuns().map((r) => r.runId)).toEqual(['run-1']);
      expect(store.openIntegrity).toBe('skipped-forensic');
    } finally {
      store.close();
    }
  });

  it('does not weaken verified opens: plain read-only / writable / forensic-writable still report PINNED / OK', () => {
    const f = seed();
    const ro = SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true });
    try {
      expect(ro.openIntegrity).toBe('verified');
      expect(ro.openIntegrityState.skippedChecks).toEqual([]);
      expect(ro.assertIntegritySentinel()).toEqual({ ok: true });
    } finally {
      ro.close();
    }
    const rw = SqliteStateStore.open({ dbPath: f.dbPath });
    try {
      expect(rw.openIntegrity).toBe('verified');
      expect(rw.assertIntegritySentinel()).toEqual({ ok: true });
    } finally {
      rw.close();
    }
  });

  it('does not weaken verified opens: an anchor-visible rollback still fails closed on read-only and writable opens', () => {
    const f = seed();
    deleteTail(f.dbPath);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close()).toThrow(ControlPlaneTamperedError);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath }).close()).toThrow(/rollback|truncat/i);
  });
});