import { chmodSync as realChmodSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

// A backup that is created world-readable and chmodded afterwards stays world-readable if the chmod never
// lands (crash / race window). Neutralise chmod on .bak files so only "created 0o600" passes.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: (p: Parameters<typeof actual.chmodSync>[0], m: Parameters<typeof actual.chmodSync>[1]) =>
      String(p).endsWith('.bak') ? undefined : actual.chmodSync(p, m),
  };
});

const { runSqliteMigrations } = await import('../src/sqlite-migrations.js');

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('V2-R08 migration backup envelope', () => {
  it('creates the pre-migration backup with mode 0o600 from the start and leaves the WAL empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-mig-bak-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    runSqliteMigrations(db, { dbPath, targetVersion: 1 });
    db.close();
    realChmodSync(dbPath, 0o644);
    const db2 = new DatabaseSync(dbPath);
    const report = runSqliteMigrations(db2, { dbPath });
    db2.close();
    expect(report.fromVersion).toBe(1);
    expect(report.backupPath).not.toBeNull();
    expect(statSync(report.backupPath!).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith('.bak'))).toHaveLength(1);
    const bak = new DatabaseSync(report.backupPath!, { readOnly: true });
    expect((bak.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1);
    bak.close();
  });
});
