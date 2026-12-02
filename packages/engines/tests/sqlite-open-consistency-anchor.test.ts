/**
 * V2-R3 S1: open-time run/event consistency + rollback/truncation anchor (state.db.anchor).
 *
 * Red-team defects pinned here: on open the store used to verify only the kind/payload hash chain of
 * non-IDLE runs + the newest run, so offline edits of `runs` / `events.created_at` / tail deletion /
 * whole-file rollback were accepted with `sentinel=OK`.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneTamperedError, SqliteStateStore, type CreateRunInput } from '../src/sqlite-store.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const runInput = (runId: string, ws: string): CreateRunInput => ({
  runId,
  workspaceRoot: ws,
  ownerSessionId: 'sess-1',
  ownerPid: 1001,
  leaseMs: 60_000,
  tier: 2,
  originalObjective: 'obj',
  baseCommitSha: 'a'.repeat(40),
});

const tr = (event: string, from: string, to: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ event, from, to, ...extra });

interface Fixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly anchorPath: string;
}

/** SCOPING -> EXECUTING -> PAUSED(HUMAN_PAUSE) run `run-1` plus a terminal IDLE run `run-2`, both fully consistent. */
function seed(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'berry-open-consistency-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  const ws = join(dir, 'ws');
  // Fixed epoch-1s clock: every seeded lease is already expired for any real-clock reopen, so tests may take over.
  const s = SqliteStateStore.open({ dbPath, now: () => 1_000 });
  s.createRun(runInput('run-1', ws));
  s.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', tr('start_run', 'IDLE', 'SCOPING')));
  s.runInShortTx((tx) => {
    tx.updateRunState('run-1', 'EXECUTING', null);
    tx.appendEvent('run-1', 'transition', tr('plan_locked', 'SCOPING', 'EXECUTING'));
  });
  s.runInShortTx((tx) => {
    tx.updateRunState('run-1', 'PAUSED', null);
    tx.appendEvent('run-1', 'transition', tr('pause_or_stop', 'EXECUTING', 'PAUSED', { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' }));
    s.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' });
  });
  s.createRun(runInput('run-2', `${ws}-2`));
  s.runInShortTx((tx) => {
    tx.updateRunState('run-2', 'IDLE', 'aborted');
    tx.appendEvent('run-2', 'transition', tr('abort', 'SCOPING', 'IDLE', { outcome: 'aborted' }));
  });
  s.close();
  return { dir, dbPath, anchorPath: `${dbPath}.anchor` };
}

function raw(dbPath: string, fn: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function reopen(dbPath: string): void {
  SqliteStateStore.open({ dbPath }).close();
}

/** Reopen and take over both (expired-lease) runs so the test may append events through the store API. */
function reopenWritable(dbPath: string): SqliteStateStore {
  const s = SqliteStateStore.open({ dbPath });
  s.takeoverRunLease('run-1', 'sess-t', process.pid, 60_000);
  return s;
}

describe('V2-R3 S1 (a): open-time run <-> last-transition consistency for EVERY run', () => {
  it('accepts a consistent DB (writable, read-only) and writes a 0600 anchor next to state.db', () => {
    const f = seed();
    expect(() => reopen(f.dbPath)).not.toThrow();
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close()).not.toThrow();
    expect(existsSync(f.anchorPath)).toBe(true);
    expect(statSync(f.anchorPath).mode & 0o777).toBe(0o600);
    expect(statSync(f.dbPath).mode & 0o777).toBe(0o600);
  });

  it('refuses runs.state PAUSED->EXECUTING while the last transition still says paused (pause_reason cleared)', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE runs SET state='EXECUTING',pause_reason=NULL WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(ControlPlaneTamperedError);
    expect(() => reopen(f.dbPath)).toThrow(/run-1/);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close()).toThrow(ControlPlaneTamperedError);
  });

  it('refuses a cleared pause_reason on a PAUSED run whose pause transition names HUMAN_PAUSE', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE runs SET pause_reason=NULL WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(/pause_reason/);
  });

  it('refuses a swapped pause_reason on a PAUSED run (event says HUMAN_PAUSE, row says C5_DEADLOCK)', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE runs SET pause_reason='C5_DEADLOCK' WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(/pause_reason/);
  });

  it('refuses outcome=completed on a PAUSED run and a cleared outcome on an IDLE run (older, not-newest run included)', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE runs SET outcome='completed' WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(/outcome/);
    const g = seed();
    raw(g.dbPath, (db) => db.prepare("UPDATE runs SET outcome=NULL WHERE run_id='run-2'").run());
    expect(() => reopen(g.dbPath)).toThrow(/outcome/);
  });

  it('refuses a non-IDLE run whose events were all deleted', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("DELETE FROM events WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(ControlPlaneTamperedError);
  });

  it('still verifies the hash chain for IDLE / older runs, not only the newest non-IDLE run', () => {
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE events SET payload_json='{\"event\":\"abort\",\"to\":\"IDLE\"}' WHERE run_id='run-2'").run());
    expect(() => reopen(f.dbPath)).toThrow(/hash chain/);
  });

  it('legacy crash window (PAUSED, pause_reason NULL, pause transition says HUMAN_PAUSE) still opens as tamper', () => {
    // Produced only by the pre-V2-R3 two-transaction writers (transition, then updateRunFields(pauseReason) in a separate
    // tx). No current writer can produce it any more (commands.ts / step-handlers.ts / workflow-assess-gate.ts / service.ts
    // all write both in one tx), so this fail-closed verdict is a legacy-DB migration signal, not a live crash risk.
    const f = seed();
    raw(f.dbPath, (db) => db.prepare("UPDATE runs SET pause_reason=NULL WHERE run_id='run-1'").run());
    expect(() => reopen(f.dbPath)).toThrow(/pause_reason/);
    // Migration backfill aside, an operator can inspect it read-only / forensically.
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true }).close()).not.toThrow();
  });

  it('keeps the fail-closed direct PAUSED(CONTROL_PLANE_TAMPERED) fallback openable (resume is refused elsewhere)', () => {
    const f = seed();
    raw(f.dbPath, (db) =>
      db.prepare("UPDATE runs SET state='PAUSED',outcome=NULL,pause_reason='CONTROL_PLANE_TAMPERED' WHERE run_id='run-2'").run(),
    );
    expect(() => reopen(f.dbPath)).not.toThrow();
  });
});

describe('V2-R3 S1 (c): rollback / truncation anchor', () => {
  /** Seeds a consistent DB whose run-1 tail is a non-transition event, so deleting it is only visible through the anchor. */
  function seedWithTailEvent(): Fixture {
    const f = seed();
    const s = reopenWritable(f.dbPath);
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"tail":true}'));
    s.close();
    return f;
  }

  const deleteTail = (f: Fixture) =>
    raw(f.dbPath, (db) =>
      db.prepare("DELETE FROM events WHERE run_id='run-1' AND seq=(SELECT MAX(seq) FROM events WHERE run_id='run-1')").run(),
    );

  it('refuses a deleted tail event (consistent prefix, so only the anchor sees it)', () => {
    const f = seedWithTailEvent();
    deleteTail(f);
    expect(() => reopen(f.dbPath)).toThrow(/rollback|truncat/i);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close()).toThrow(/rollback|truncat/i);
  });

  it('refuses edited events.created_at / unit_id at the same seq (hash chain still valid)', () => {
    const g = seedWithTailEvent();
    raw(g.dbPath, (db) => db.prepare("UPDATE events SET created_at=created_at+1 WHERE run_id='run-1'").run());
    expect(() => reopen(g.dbPath)).toThrow(/anchor/i);
    const h = seedWithTailEvent();
    raw(h.dbPath, (db) => db.prepare("UPDATE events SET unit_id='U-9' WHERE run_id='run-1' AND seq=1").run());
    expect(() => reopen(h.dbPath)).toThrow(/anchor/i);
    // A created_at edit on an IDLE run (not the newest, not active) is caught as well.
    const k = seedWithTailEvent();
    raw(k.dbPath, (db) => db.prepare("UPDATE events SET created_at=created_at+1 WHERE run_id='run-2'").run());
    expect(() => reopen(k.dbPath)).toThrow(/anchor/i);
  });

  it('refuses a whole-file rollback to an older copy even though that copy is internally consistent', () => {
    const f = seed();
    const older = join(f.dir, 'older.db');
    copyFileSync(f.dbPath, older);
    const s = reopenWritable(f.dbPath);
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"after":"older-copy"}'));
    s.close();
    expect(() => reopen(f.dbPath)).not.toThrow();
    copyFileSync(older, f.dbPath);
    expect(() => reopen(f.dbPath)).toThrow(/rollback|truncat/i);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close()).toThrow(/rollback|truncat/i);
  });

  it('never writes the anchor for read-only or forensic opens; forensic open skips anchor verification', () => {
    const f = seedWithTailEvent();
    rmSync(f.anchorPath, { force: true });
    SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }).close();
    expect(existsSync(f.anchorPath)).toBe(false);
    SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true }).close();
    expect(existsSync(f.anchorPath)).toBe(false);
    SqliteStateStore.open({ dbPath: f.dbPath }).close();
    expect(existsSync(f.anchorPath)).toBe(true);
    deleteTail(f);
    expect(() => SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true, forensic: true }).close()).not.toThrow();
  });

  it('first upgrade: a missing anchor with an existing DB is allowed and the anchor is created (documented residual)', () => {
    const f = seedWithTailEvent();
    rmSync(f.anchorPath, { force: true });
    deleteTail(f);
    expect(() => reopen(f.dbPath)).not.toThrow();
    expect(existsSync(f.anchorPath)).toBe(true);
    // Once the anchor exists the same rollback is refused.
    deleteTail(f);
    expect(() => reopen(f.dbPath)).toThrow(/rollback|truncat/i);
  });

  it('a corrupt/unparseable anchor fails closed', () => {
    const f = seed();
    SqliteStateStore.open({ dbPath: f.dbPath }).close();
    writeFileSync(f.anchorPath, '{not json');
    expect(() => reopen(f.dbPath)).toThrow(ControlPlaneTamperedError);
  });

  it('two hosts on one DB keep the anchor monotonic (takeover + lease writes) and reopen cleanly', () => {
    const f = seed();
    let clock = 10_000;
    const opts = { dbPath: f.dbPath, now: () => clock, isPidAlive: () => false };
    const a = SqliteStateStore.open(opts);
    a.takeoverRunLease('run-1', 'sess-a', process.pid, 5_000);
    clock = 10_000_000;
    const b = SqliteStateStore.open(opts);
    b.takeoverRunLease('run-1', 'sess-2', 2002, 30_000);
    a.close();
    b.close();
    expect(() => reopen(f.dbPath)).not.toThrow();
    const anchor = JSON.parse(readFileSync(f.anchorPath, 'utf8')) as { runs: Record<string, { s: number }> };
    expect(anchor.runs['run-1']!.s).toBe(6);
    expect(anchor.runs['run-2']!.s).toBe(4);
  });
});
