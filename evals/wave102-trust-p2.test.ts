/**
 * Wave 102 — remaining confirmed P2 SQLite trust gaps (probe audit F-05/F-06/F-11/F-12):
 * open-time schema inventory (hostile trigger), FTS5 index/row-count reconciliation
 * (`delete-all` hides ledger evidence), workspace-authorised ledger writes, and a
 * writable worktree re-key that refuses to move a run held by a live foreign lease.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ControlPlaneTamperedError,
  SqliteStateStore,
  canonWs,
  type CreateRunInput,
  type LedgerNote,
} from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
function track(store: SqliteStateStore): SqliteStateStore {
  openStores.push(store);
  return store;
}
function untrack(store: SqliteStateStore): void {
  const index = openStores.indexOf(store);
  if (index >= 0) openStores.splice(index, 1);
}
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function runInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    runId: 'run-w102',
    workspaceRoot: '/tmp/w102-workspace',
    ownerSessionId: 'sess-w102',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 2,
    state: 'EXECUTING',
    originalObjective: 'Wave 102 SQLite P2 trust regression',
    baseCommitSha: 'a'.repeat(40),
    ...overrides,
  };
}
function note(noteId: string, summary = 'Hidden debt evidence'): LedgerNote {
  return { noteId, kind: 'debt', scopePath: 'src/app.ts', title: 'Debt', summary, status: 'active' };
}

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('W102 F-05 schema/trigger inventory at open', () => {
  it('rejects a hostile trigger at open in both writable and read-only modes, yet a pristine reopen is accepted', () => {
    const dir = temp('w102-f05-'), dbPath = join(dir, 'state.db');
    const seed = track(SqliteStateStore.open({ dbPath }));
    seed.close();
    untrack(seed);

    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.exec('CREATE TRIGGER hide_ev AFTER INSERT ON events BEGIN DELETE FROM events WHERE seq=NEW.seq; END;');
    } finally {
      attacker.close();
    }

    for (const readOnly of [false, true]) {
      let caught: unknown;
      try {
        track(SqliteStateStore.open({ dbPath, readOnly }));
      } catch (err) {
        caught = err;
      }
      expect(caught, `readOnly=${readOnly}`).toBeInstanceOf(ControlPlaneTamperedError);
      expect((caught as ControlPlaneTamperedError).code).toBe('CONTROL_PLANE_TAMPERED');
      expect((caught as Error).message).toContain('trigger:hide_ev');
    }

    const cleanPath = join(dir, 'clean.db');
    const clean = track(SqliteStateStore.open({ dbPath: cleanPath }));
    expect(clean.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('detects a trigger created after open through the sentinel trigger/view projection', () => {
    const dir = temp('w102-f05-live-'), dbPath = join(dir, 'state.db');
    const store = track(SqliteStateStore.open({ dbPath }));
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.exec('CREATE TRIGGER wedge_ev BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, \'wedged\'); END;');
    } finally {
      attacker.close();
    }
    const check = store.assertIntegritySentinel();
    expect(check).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
    expect((check as { detail: string }).detail).toContain('schema trigger/view projection mismatch');
  });
});

describe('W102 F-06 FTS5 evidence reconciliation', () => {
  it('detects delete-all (note still on disk, FTS empty), fails closed, and rejects reopening the wiped DB', () => {
    const dir = temp('w102-f06-'), dbPath = join(dir, 'state.db'), ws = join(dir, 'ws');
    const store = track(SqliteStateStore.open({ dbPath }));
    store.upsertLedgerNote(ws, note('debt-hidden', 'Hidden ruling debt evidence'));
    expect(store.searchLedgerNotes('hidden').map((n) => n.noteId)).toEqual(['debt-hidden']);

    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.exec("INSERT INTO ledger_notes_fts(ledger_notes_fts) VALUES('delete-all');");
      // The gap in one line: the source row survives while MATCH evidence disappears.
      expect(attacker.prepare('SELECT COUNT(*) AS c FROM ledger_notes').get()).toEqual({ c: 1 });
      expect(attacker.prepare("SELECT COUNT(*) AS c FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'hidden'").get()).toEqual({ c: 0 });
    } finally {
      attacker.close();
    }

    const check = store.assertIntegritySentinel();
    expect(check).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
    expect((check as { detail: string }).detail).toContain('FTS5');
    expect(() => store.searchLedgerNotes('hidden')).toThrow(ControlPlaneTamperedError);
    expect(() => store.listLedgerNotes(ws)).toThrow(ControlPlaneTamperedError);

    store.close();
    untrack(store);
    expect(() => SqliteStateStore.open({ dbPath })).toThrow(ControlPlaneTamperedError);
    expect(() => SqliteStateStore.open({ dbPath, readOnly: true })).toThrow(ControlPlaneTamperedError);
  });
});

describe('W102 F-11 workspace-authorised ledger writes', () => {
  it('a foreign workspace cannot delete or move another workspace debt/ruling note', () => {
    const dir = temp('w102-f11-'), dbPath = join(dir, 'state.db'), wsA = join(dir, 'ws-a'), wsB = join(dir, 'ws-b');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.upsertLedgerNote(wsA, note('debt-a', 'Original debt evidence'));
    a.upsertLedgerNote(wsA, note('debt-a', 'Authorised same-workspace update'));
    expect(a.listLedgerNotes(wsA).find((n) => n.noteId === 'debt-a')?.summary).toBe('Authorised same-workspace update');

    const b = track(SqliteStateStore.open({ dbPath, workspaceRoot: wsB }));
    expect(b.deleteLedgerNote('debt-a')).toBe(false);
    expect(() => b.upsertLedgerNote(wsB, note('debt-a', 'Hijacked into ws-b'))).toThrow(/belongs to another workspace/);

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(raw.prepare('SELECT workspace_root, summary FROM ledger_notes WHERE note_id=?').get('debt-a')).toEqual({
        workspace_root: canonWs(wsA),
        summary: 'Authorised same-workspace update',
      });
    } finally {
      raw.close();
    }
    expect(a.listLedgerNotes(wsA).map((n) => n.noteId)).toEqual(['debt-a']);
  });
});

interface MoveFixture {
  readonly main: string;
  readonly wtOld: string;
  readonly wtNew: string;
  readonly dbPath: string;
  readonly head: string;
}
function makeMoveFixture(): MoveFixture {
  const base = temp('w102-f12-'), main = join(base, 'main'), wtOld = join(base, 'wt-old'), wtNew = join(base, 'wt-moved');
  mkdirSync(main, { recursive: true });
  git(main, ['init', '-b', 'main']);
  git(main, ['config', 'user.name', 'Wave 102']);
  git(main, ['config', 'user.email', 'wave102@berrycode.local']);
  writeFileSync(join(main, 'app.ts'), 'export const v = 1;\n');
  git(main, ['add', '-A']);
  git(main, ['commit', '-m', 'seed']);
  const head = git(main, ['rev-parse', 'HEAD']);
  git(main, ['worktree', 'add', '-b', 'feat', wtOld]);
  return { main, wtOld, wtNew, dbPath: join(base, 'state.db'), head };
}

describe('W102 F-12 rekey refuses live foreign leases', () => {
  it('skips and reports a run held by a live foreign session, then rekeys once that owner is gone', async () => {
    const fixture = makeMoveFixture();
    const now = (): number => 1_700_000_000_000;
    const owner = track(SqliteStateStore.open({ dbPath: fixture.dbPath, now, isPidAlive: () => true }));
    owner.createRun(runInput({ runId: 'run-foreign', workspaceRoot: fixture.wtOld, ownerSessionId: 'sess-foreign', ownerPid: process.pid, baseCommitSha: fixture.head }));
    owner.upsertLedgerNote(fixture.wtOld, note('debt-foreign', 'Foreign live-lease debt'));

    const rekeyer = track(SqliteStateStore.open({ dbPath: fixture.dbPath, now, isPidAlive: () => true }));
    git(fixture.main, ['worktree', 'move', fixture.wtOld, fixture.wtNew]);
    expect(existsSync(fixture.wtOld)).toBe(false);

    expect(await rekeyer.bridgeMovedWorktreeRun(fixture.wtNew)).toBeNull();
    expect(rekeyer.lastRekeyReport?.rekeyed).toEqual([]);
    expect(rekeyer.lastRekeyReport?.refused).toEqual([{ runId: 'run-foreign', ownerSessionId: 'sess-foreign', ownerPid: process.pid }]);

    const refusedDb = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      expect(refusedDb.prepare('SELECT workspace_root FROM runs WHERE run_id=?').get('run-foreign')).toEqual({ workspace_root: canonWs(fixture.wtOld) });
      expect(refusedDb.prepare('SELECT workspace_root FROM ledger_notes WHERE note_id=?').get('debt-foreign')).toEqual({ workspace_root: canonWs(fixture.wtOld) });
    } finally {
      refusedDb.close();
    }

    // The live foreign session ends: its lease is no longer held by an open store and the
    // same-process pid is not evidence of a foreign owner, so the re-key may proceed.
    owner.close();
    untrack(owner);
    const moved = await rekeyer.bridgeMovedWorktreeRun(fixture.wtNew);
    expect(moved?.runId).toBe('run-foreign');
    expect(moved?.workspaceRoot).toBe(canonWs(fixture.wtNew));
    expect(rekeyer.lastRekeyReport).toEqual({ rekeyed: ['run-foreign'], refused: [] });
    expect(rekeyer.listLedgerNotes(fixture.wtNew, 'debt').map((n) => n.noteId)).toContain('debt-foreign');
    expect(rekeyer.assertIntegritySentinel()).toEqual({ ok: true });
  }, 30_000);

  it('refuses a foreign lease owned by a live different process even when the owner store is closed', async () => {
    const fixture = makeMoveFixture();
    const owner = track(SqliteStateStore.open({ dbPath: fixture.dbPath, isPidAlive: () => true }));
    owner.createRun(runInput({ runId: 'run-other-proc', workspaceRoot: fixture.wtOld, ownerSessionId: 'sess-other-proc', ownerPid: 42_001, baseCommitSha: fixture.head }));
    owner.close();
    untrack(owner);

    const rekeyer = track(SqliteStateStore.open({ dbPath: fixture.dbPath, isPidAlive: () => true }));
    git(fixture.main, ['worktree', 'move', fixture.wtOld, fixture.wtNew]);
    expect(await rekeyer.bridgeMovedWorktreeRun(fixture.wtNew)).toBeNull();
    expect(rekeyer.lastRekeyReport?.refused).toEqual([{ runId: 'run-other-proc', ownerSessionId: 'sess-other-proc', ownerPid: 42_001 }]);
  }, 30_000);
});
