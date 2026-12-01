/**
 * Wave 101 — SQLite trust layer: read-only open must never migrate/mutate, read-only re-key must refuse with an
 * actionable error, and the integrity sentinel must cover events.created_at + sqlite_sequence (PK wedging).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODE_SCHEMA_VERSION,
  SchemaNeedsMigrationError,
  SqliteStateStore,
  canonWs,
  type CreateRunInput,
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
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function runInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    runId: 'run-wave101',
    workspaceRoot: '/tmp/wave101-workspace',
    ownerSessionId: 'sess-wave101',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 2,
    state: 'EXECUTING',
    originalObjective: 'Wave 101 SQLite trust regression',
    baseCommitSha: 'a'.repeat(40),
    ...overrides,
  };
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

describe('wave101 read-only store trust boundary', () => {
  it('read-only open of an un-migrated DB throws SchemaNeedsMigrationError and leaves bytes + mtime untouched', () => {
    const dir = temp('wave101-ro-v0-');
    const dbPath = join(dir, 'legacy.db');
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('CREATE TABLE legacy_evidence (id INTEGER PRIMARY KEY, body TEXT);');
    } finally {
      raw.close();
    }
    const beforeBytes = readFileSync(dbPath), beforeMtime = statSync(dbPath).mtimeMs;

    let caught: unknown;
    try {
      SqliteStateStore.open({ dbPath, readOnly: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SchemaNeedsMigrationError);
    expect((caught as SchemaNeedsMigrationError).code).toBe('SCHEMA_NEEDS_MIGRATION');
    expect((caught as SchemaNeedsMigrationError).diskVersion).toBe(0);
    expect((caught as SchemaNeedsMigrationError).codeVersion).toBe(CODE_SCHEMA_VERSION);
    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(beforeMtime);
    expect(existsSync(join(dir, 'legacy.db.bak'))).toBe(false);
  });

  it('read-only open of a migrated DB does not checkpoint, chmod, ALTER, or write a .bak', () => {
    const dir = temp('wave101-ro-current-');
    const dbPath = join(dir, 'state.db');
    const writer = track(SqliteStateStore.open({ dbPath }));
    writer.createRun(runInput({ workspaceRoot: join(dir, 'ws') }));
    writer.close();
    openStores.splice(openStores.indexOf(writer), 1);
    const beforeBytes = readFileSync(dbPath), beforeMtime = statSync(dbPath).mtimeMs;

    const reader = track(SqliteStateStore.open({ dbPath, readOnly: true }));
    expect(reader.snapshotPinned).toBe(true);
    expect(reader.assertIntegritySentinel()).toEqual({ ok: true });
    reader.close();
    openStores.splice(openStores.indexOf(reader), 1);

    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
    expect(statSync(dbPath).mtimeMs).toBe(beforeMtime);
    expect(existsSync(join(dir, 'state.db.bak'))).toBe(false);
  });

  it('read-only re-key of a moved worktree refuses with READ_ONLY_STORE_WRITE instead of opening a hidden write store', async () => {
    const base = temp('wave101-rekey-');
    const main = join(base, 'main'), wtOld = join(base, 'wt-old'), wtNew = join(base, 'wt-moved'), dbPath = join(base, 'state.db');
    mkdirSync(main, { recursive: true });
    git(main, ['init', '-b', 'main']);
    git(main, ['config', 'user.name', 'Wave 101']);
    git(main, ['config', 'user.email', 'wave101@berrycode.local']);
    writeFileSync(join(main, 'app.ts'), 'export const v = 1;\n');
    git(main, ['add', '-A']);
    git(main, ['commit', '-m', 'seed']);
    const head = git(main, ['rev-parse', 'HEAD']);
    git(main, ['worktree', 'add', '-b', 'feat', wtOld]);

    const writer = track(SqliteStateStore.open({ dbPath }));
    writer.createRun(runInput({ runId: 'run-moved', workspaceRoot: wtOld, baseCommitSha: head }));
    writer.close();
    openStores.splice(openStores.indexOf(writer), 1);
    git(main, ['worktree', 'move', wtOld, wtNew]);
    expect(existsSync(wtOld)).toBe(false);

    const reader = track(SqliteStateStore.open({ dbPath, readOnly: true }));
    await expect(reader.bridgeMovedWorktreeRun(wtNew)).rejects.toMatchObject({ code: 'READ_ONLY_STORE_WRITE' });
    reader.close();
    openStores.splice(openStores.indexOf(reader), 1);

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check.prepare("SELECT workspace_root FROM runs WHERE run_id='run-moved'").get() as { workspace_root: string };
      expect(row.workspace_root).toBe(canonWs(wtOld));
    } finally {
      check.close();
    }
  });
});

describe('wave101 sentinel projection', () => {
  function seedSentinelFixture(prefix: string): { readonly store: SqliteStateStore; readonly dbPath: string } {
    const dir = temp(prefix), dbPath = join(dir, 'state.db');
    const store = track(SqliteStateStore.open({ dbPath }));
    store.createRun(runInput({ workspaceRoot: join(dir, 'ws') }));
    store.runInShortTx((tx) => {
      tx.appendEvent('run-wave101', 'transition', JSON.stringify({ step: 1 }));
    });
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    return { store, dbPath };
  }

  it('detects an events.created_at rewrite (silent timestamp evidence tampering)', () => {
    const { store, dbPath } = seedSentinelFixture('wave101-sentinel-ts-');
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('UPDATE events SET created_at = created_at + 1;');
    } finally {
      raw.close();
    }
    expect(store.assertIntegritySentinel()).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
  });

  it('detects a sqlite_sequence regression used to wedge or reuse event primary keys', () => {
    const { store, dbPath } = seedSentinelFixture('wave101-sentinel-seq-');
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("UPDATE sqlite_sequence SET seq = seq - 1 WHERE name = 'events';");
    } finally {
      raw.close();
    }
    expect(store.assertIntegritySentinel()).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
  });

  it('keeps write-mode sentinel=OK on an untouched DB and after a legitimate append', () => {
    const { store } = seedSentinelFixture('wave101-sentinel-ok-');
    store.runInShortTx((tx) => {
      tx.appendEvent('run-wave101', 'checkpoint', JSON.stringify({ step: 2 }));
    });
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });
});
