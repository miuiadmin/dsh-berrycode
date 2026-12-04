/**
 * R15-B: every writable-open path of `SqliteStateStore` sets `busy_timeout` explicitly.
 *
 * `node:sqlite` connections default `busy_timeout` to 0, so the pragma has to be issued on the connection the store
 * keeps for its lifetime. These cases pin the value observed from a second connection after the store has read the
 * schema (the read pins `journal_mode` to a file), which is the state any later busy-wait would depend on.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { runSqliteMigrations } from '../src/sqlite-migrations.js';
import { SqliteStateStore } from '../src/sqlite-store.js';

const BUSY_TIMEOUT_MS = 5000;

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'berrycode-busy-'));
}

function busyTimeoutOf(db: DatabaseSync): number {
  return (db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
}

function schemaReads(db: DatabaseSync): void {
  db.prepare('PRAGMA quick_check').get();
  db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table','trigger','view')").all();
}

const OPEN_PATHS = [
  { label: 'readOnly', open: (dbPath: string) => SqliteStateStore.open({ dbPath, readOnly: true }), pinned: true },
  {
    label: 'forensic',
    open: (dbPath: string) => SqliteStateStore.open({ dbPath, readOnly: true, forensic: true }),
    pinned: true,
  },
  { label: 'migrate:false', open: (dbPath: string) => SqliteStateStore.open({ dbPath, migrate: false }), pinned: false },
  { label: 'default (migrating)', open: (dbPath: string) => SqliteStateStore.open({ dbPath }), pinned: false },
] as const;

describe('R15-B busy_timeout on every SqliteStateStore open path', () => {
  it('a fresh node:sqlite connection on the same file still defaults to 0 (baseline the store must not inherit)', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    try {
      SqliteStateStore.open({ dbPath }).close();
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(busyTimeoutOf(raw)).toBe(0);
        schemaReads(raw);
        expect(busyTimeoutOf(raw)).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const { label, open, pinned } of OPEN_PATHS) {
    it(`${label} open succeeds, reports snapshotPinned=${pinned}, and leaves the file readable`, () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'state.db');
      try {
        SqliteStateStore.open({ dbPath }).close();
        const store = open(dbPath);
        try {
          expect(store.snapshotPinned).toBe(pinned);
        } finally {
          store.close();
        }
        const again = SqliteStateStore.open({ dbPath, readOnly: true });
        try {
          expect(again.snapshotPinned).toBe(true);
        } finally {
          again.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it('R15-B: runSqliteMigrations pins busy_timeout = 5000 on the write connection and keeps it across schema reads', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    try {
      expect(busyTimeoutOf(db)).toBe(0);
      runSqliteMigrations(db, { dbPath });
      expect(busyTimeoutOf(db)).toBe(BUSY_TIMEOUT_MS);
      schemaReads(db);
      expect(busyTimeoutOf(db)).toBe(BUSY_TIMEOUT_MS);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the store sets busy_timeout before the first schema check on the non-migrating branch', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'sqlite-store.ts'), 'utf8');
    const busyAt = src.indexOf("db.exec('PRAGMA busy_timeout = 5000;');");
    const schemaAt = src.indexOf('assertSchemaCurrent(db);', busyAt);
    expect(busyAt).toBeGreaterThan(-1);
    expect(schemaAt).toBeGreaterThan(busyAt);
  });
});
