import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODE_SCHEMA_VERSION,
  runSqliteMigrations,
  SCHEMA_V1_SQL,
  SchemaVersionTooNewError,
  type SchemaMigration,
} from '../src/sqlite-migrations.js';

const tempDirs: string[] = [];

function createTempDbPath(name = 'state.db'): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berrycode-migrations-'));
  tempDirs.push(dir);
  return { dir, dbPath: join(dir, name) };
}

function insertSampleRun(
  db: DatabaseSync,
  overrides: Partial<{
    runId: string;
    tier: number;
    state: string;
    outcome: string | null;
    lastAssessVerdict: string | null;
  }> = {},
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO runs (
      run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at,
      tier, state, outcome, original_objective, current_objective,
      base_commit_sha, last_assess_verdict, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    overrides.runId ?? 'run-1',
    '/tmp/repo',
    'sess-1',
    process.pid,
    now + 60_000,
    overrides.tier ?? 3,
    overrides.state ?? 'SCOPING',
    overrides.outcome ?? null,
    'Ship migration engine',
    'Ship migration engine',
    '0123456789abcdef',
    overrides.lastAssessVerdict ?? null,
    now,
    now,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('sqlite-migrations', () => {
  it('initializes a fresh DB to v2 with all 6+1 tables, indexes, FTS5 sync triggers, PRAGMAs, and CHECK constraints', () => {
    const { dir, dbPath } = createTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      const report = runSqliteMigrations(db, { dbPath });
      expect(report).toEqual({
        fromVersion: 0,
        toVersion: CODE_SCHEMA_VERSION,
        appliedVersions: [1, 2],
        backupPath: null,
      });

      const userVersion = db.prepare('PRAGMA user_version').get() as { user_version: number };
      const journalMode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      const foreignKeys = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      const busyTimeout = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
      expect(userVersion.user_version).toBe(CODE_SCHEMA_VERSION);
      expect(journalMode.journal_mode.toLowerCase()).toBe('wal');
      expect(foreignKeys.foreign_keys).toBe(1);
      expect(busyTimeout.timeout).toBe(5000);

      const objects = db
        .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { type: string; name: string }[];
      const tables = new Set(objects.filter((o) => o.type === 'table').map((o) => o.name));
      const triggers = new Set(objects.filter((o) => o.type === 'trigger').map((o) => o.name));
      const indexes = new Set(objects.filter((o) => o.type === 'index').map((o) => o.name));

      for (const tbl of ['runs', 'requirements', 'work_units', 'oracles', 'dep_index', 'events', 'ledger_notes', 'ledger_notes_fts']) {
        expect(tables.has(tbl)).toBe(true);
      }
      for (const trg of ['ledger_notes_ai', 'ledger_notes_ad', 'ledger_notes_au']) {
        expect(triggers.has(trg)).toBe(true);
      }
      for (const idx of [
        'idx_runs_workspace_state',
        'idx_req_run_status',
        'idx_units_run_status',
        'idx_oracles_run_status',
        'idx_dep_index_lookup',
        'idx_events_run_seq',
      ]) {
        expect(indexes.has(idx)).toBe(true);
      }

      // FTS5 INSERT / UPDATE / DELETE trigger sync
      const now = Date.now();
      db.prepare(
        `INSERT INTO ledger_notes (note_id, workspace_root, kind, scope_path, title, summary, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('note-1', '/tmp/repo', 'decision', 'packages/engines', 'WAL strategy', 'Use short sync transactions', 'active', now);

      const afterInsert = db.prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'transactions'").all();
      expect(afterInsert).toHaveLength(1);

      db.prepare("UPDATE ledger_notes SET summary = ? WHERE note_id = 'note-1'").run('Prefer incremental checkpoints');
      expect(db.prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'transactions'").all()).toHaveLength(0);
      expect(db.prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'checkpoints'").all()).toHaveLength(1);

      db.prepare("DELETE FROM ledger_notes WHERE note_id = 'note-1'").run();
      expect(db.prepare("SELECT title FROM ledger_notes_fts WHERE ledger_notes_fts MATCH 'checkpoints'").all()).toHaveLength(0);

      // Valid baseline run succeeds
      insertSampleRun(db, { runId: 'run-valid', tier: 2, state: 'IDLE', outcome: 'completed', lastAssessVerdict: 'CONTINUE' });

      // CHECK constraints reject invalid values
      expect(() => insertSampleRun(db, { runId: 'bad-outcome', outcome: 'failed' })).toThrow(/CHECK constraint failed/);
      expect(() => insertSampleRun(db, { runId: 'bad-verdict', lastAssessVerdict: 'SHIP_IT' })).toThrow(/CHECK constraint failed/);
      expect(() => insertSampleRun(db, { runId: 'bad-tier', tier: 1 })).toThrow(/CHECK constraint failed/);
      expect(() => insertSampleRun(db, { runId: 'bad-state', state: 'RUNNING' })).toThrow(/CHECK constraint failed/);

      // ledger_notes.summary > 400 chars rejected, exactly 400 accepted
      const insertNote = db.prepare(
        `INSERT INTO ledger_notes (note_id, workspace_root, kind, scope_path, title, summary, status, updated_at)
         VALUES (?, ?, 'debt', 'src/', 'len test', ?, 'active', ?)`,
      );
      expect(() => insertNote.run('note-401', '/tmp/repo', 'x'.repeat(401), now)).toThrow(/CHECK constraint failed/);
      insertNote.run('note-400', '/tmp/repo', 'x'.repeat(400), now);

      // Fresh init creates no backup files
      expect(readdirSync(dir).filter((f) => f.endsWith('.bak'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('is idempotent when re-run at current version and creates no backup', () => {
    const { dir, dbPath } = createTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(db, { dbPath });
      insertSampleRun(db, { runId: 'run-keep' });

      const second = runSqliteMigrations(db, { dbPath });
      expect(second).toEqual({
        fromVersion: CODE_SCHEMA_VERSION,
        toVersion: CODE_SCHEMA_VERSION,
        appliedVersions: [],
        backupPath: null,
      });
      expect(readdirSync(dir).filter((f) => f.endsWith('.bak'))).toEqual([]);
      const row = db.prepare("SELECT run_id FROM runs WHERE run_id = 'run-keep'").get() as { run_id: string };
      expect(row.run_id).toBe('run-keep');
    } finally {
      db.close();
    }
  });

  it('performs lossless v1->v2 table-rebuild upgrade, creates 0600 backups, and prunes to maxBackups=3', () => {
    const { dir, dbPath } = createTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(db, { dbPath, targetVersion: 1 });
      const now = Date.now();
      insertSampleRun(db, { runId: 'run-migrate', tier: 3, state: 'EXECUTING' });
      db.prepare(
        `INSERT INTO requirements (req_id, run_id, kind, statement, revision_introduced, status, created_at)
         VALUES ('REQ-1', 'run-migrate', 'REQ', 'Must survive rebuild', 1, 'active', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO events (run_id, kind, event_hash, payload_json, created_at)
         VALUES ('run-migrate', 'transition', 'hash-1', '{"to":"EXECUTING"}', ?)`,
      ).run(now);

      // SQLite 12-step table-rebuild migration on parent table `runs` referenced by FK children
      const v2RebuildRuns: SchemaMigration = {
        toVersion: 2,
        description: 'Rebuild runs table to add migration_tag column',
        up: (conn) => {
          conn.exec(`
            CREATE TABLE runs_v2 (
              run_id TEXT PRIMARY KEY,
              workspace_root TEXT NOT NULL, owner_session_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
              lease_expires_at INTEGER NOT NULL, active_unit_id TEXT,
              tier INTEGER NOT NULL CHECK (tier IN (2, 3)),
              state TEXT NOT NULL CHECK (state IN ('IDLE','SCOPING','EXECUTING','VERIFYING','PAUSED')),
              outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','cancelled','aborted')),
              original_objective TEXT NOT NULL, current_objective TEXT NOT NULL,
              objective_revision INTEGER NOT NULL DEFAULT 1, base_commit_sha TEXT NOT NULL,
              active_checkpoint_ref TEXT, pending_integration_tree_sha TEXT,
              workspace_tree_epoch INTEGER NOT NULL DEFAULT 0, ultracode_clarified INTEGER NOT NULL DEFAULT 0,
              units_done_since_assess INTEGER NOT NULL DEFAULT 0, remediation_rounds INTEGER NOT NULL DEFAULT 0,
              last_assess_workflow_id TEXT, last_assess_epoch INTEGER NOT NULL DEFAULT 0,
              last_assess_verdict TEXT CHECK (last_assess_verdict IS NULL OR last_assess_verdict IN ('CONTINUE','REFINE_NEXT_SLICE','REMEDIATION_REQUIRED','READY_FOR_100PCT_CLOSEOUT','PAUSE_FOR_HUMAN')),
              max_budget_usd REAL, spent_usd REAL NOT NULL DEFAULT 0, spent_tokens INTEGER NOT NULL DEFAULT 0,
              max_hours REAL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
              migration_tag TEXT NOT NULL DEFAULT 'v2-migrated'
            );
            INSERT INTO runs_v2 (
              run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at, active_unit_id,
              tier, state, outcome, original_objective, current_objective, objective_revision, base_commit_sha,
              active_checkpoint_ref, pending_integration_tree_sha, workspace_tree_epoch, ultracode_clarified,
              units_done_since_assess, remediation_rounds, last_assess_workflow_id, last_assess_epoch,
              last_assess_verdict, max_budget_usd, spent_usd, spent_tokens, max_hours, started_at, updated_at
            ) SELECT
              run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at, active_unit_id,
              tier, state, outcome, original_objective, current_objective, objective_revision, base_commit_sha,
              active_checkpoint_ref, pending_integration_tree_sha, workspace_tree_epoch, ultracode_clarified,
              units_done_since_assess, remediation_rounds, last_assess_workflow_id, last_assess_epoch,
              last_assess_verdict, max_budget_usd, spent_usd, spent_tokens, max_hours, started_at, updated_at
            FROM runs;
            DROP TABLE runs;
            ALTER TABLE runs_v2 RENAME TO runs;
            CREATE INDEX idx_runs_workspace_state ON runs(workspace_root, state);
          `);
        },
      };

      const r2 = runSqliteMigrations(db, { dbPath, targetVersion: 2, migrations: [v2RebuildRuns] });
      expect(r2.fromVersion).toBe(1);
      expect(r2.toVersion).toBe(2);
      expect(r2.appliedVersions).toEqual([2]);
      expect(r2.backupPath).not.toBeNull();
      expect(statSync(r2.backupPath!).mode & 0o777).toBe(0o600);

      // Backup snapshot is readable, checkpointed, and at v1 with original data
      const bakDb = new DatabaseSync(r2.backupPath!, { readOnly: true });
      try {
        const bakVer = bakDb.prepare('PRAGMA user_version').get() as { user_version: number };
        const bakRun = bakDb.prepare("SELECT run_id FROM runs WHERE run_id = 'run-migrate'").get() as { run_id: string };
        expect(bakVer.user_version).toBe(1);
        expect(bakRun.run_id).toBe('run-migrate');
      } finally {
        bakDb.close();
      }

      // Upgraded DB preserved parent & child rows and re-enabled FK checks
      const upgradedRun = db
        .prepare("SELECT run_id, migration_tag FROM runs WHERE run_id = 'run-migrate'")
        .get() as { run_id: string; migration_tag: string };
      expect(upgradedRun).toEqual({ run_id: 'run-migrate', migration_tag: 'v2-migrated' });
      const childReq = db.prepare("SELECT req_id, statement FROM requirements WHERE req_id = 'REQ-1'").get() as {
        req_id: string;
        statement: string;
      };
      expect(childReq).toEqual({ req_id: 'REQ-1', statement: 'Must survive rebuild' });
      expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);

      // Run 3 more upgrades (v2->v3, v3->v4, v4->v5) => total 4 backups created, pruned to latest 3
      const extraMigrations: SchemaMigration[] = [
        v2RebuildRuns,
        { toVersion: 3, description: 'Add v3_col', up: (c) => c.exec("ALTER TABLE runs ADD COLUMN v3_col TEXT DEFAULT 'ok';") },
        { toVersion: 4, description: 'Add v4_col', up: (c) => c.exec("ALTER TABLE runs ADD COLUMN v4_col TEXT DEFAULT 'ok';") },
        { toVersion: 5, description: 'Add v5_col', up: (c) => c.exec("ALTER TABLE runs ADD COLUMN v5_col TEXT DEFAULT 'ok';") },
      ];
      const r3 = runSqliteMigrations(db, { dbPath, targetVersion: 3, migrations: extraMigrations });
      const r4 = runSqliteMigrations(db, { dbPath, targetVersion: 4, migrations: extraMigrations });
      const r5 = runSqliteMigrations(db, { dbPath, targetVersion: 5, migrations: extraMigrations });

      const remainingBackups = readdirSync(dir).filter((f) => f.endsWith('.bak')).sort();
      expect(remainingBackups).toHaveLength(3);
      expect(remainingBackups.map((f) => join(dir, f))).toEqual([r3.backupPath, r4.backupPath, r5.backupPath]);
      for (const f of remainingBackups) {
        expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      }
    } finally {
      db.close();
    }
  });

  it('refuses to write and throws SchemaVersionTooNewError when disk user_version > targetVersion', () => {
    const { dir, dbPath } = createTempDbPath();
    const seed = new DatabaseSync(dbPath);
    seed.exec('CREATE TABLE future_state (id INTEGER PRIMARY KEY); INSERT INTO future_state VALUES (42); PRAGMA user_version = 99;');
    seed.close();

    const bytesBefore = readFileSync(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      let caught: unknown;
      try {
        runSqliteMigrations(db, { dbPath });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(SchemaVersionTooNewError);
      const err = caught as SchemaVersionTooNewError;
      expect(err.code).toBe('SCHEMA_VERSION_TOO_NEW');
      expect(err.diskVersion).toBe(99);
      expect(err.codeVersion).toBe(CODE_SCHEMA_VERSION);
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(99);
    } finally {
      db.close();
    }

    // DB bytes untouched, no WAL/backup sidecars created
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith('.bak') || f.endsWith('-wal'))).toEqual([]);
  });

  it('detects foreign key violations after a broken migration and rolls back cleanly', () => {
    const db = new DatabaseSync(':memory:');
    try {
      runSqliteMigrations(db, { targetVersion: 1 });
      insertSampleRun(db, { runId: 'run-ok' });
      const now = Date.now();
      db.prepare(
        `INSERT INTO requirements (req_id, run_id, kind, statement, revision_introduced, status, created_at)
         VALUES ('REQ-OK', 'run-ok', 'REQ', 'Intact requirement', 1, 'active', ?)`,
      ).run(now);

      const brokenMigration: SchemaMigration = {
        toVersion: 2,
        description: 'Broken migration introducing orphan foreign key',
        up: (conn) => {
          conn.exec(
            `INSERT INTO requirements (req_id, run_id, kind, statement, revision_introduced, status, created_at)
             VALUES ('REQ-ORPHAN', 'run-does-not-exist', 'REQ', 'Orphaned', 1, 'active', 1000);`,
          );
        },
      };

      expect(() => runSqliteMigrations(db, { targetVersion: 2, migrations: [brokenMigration] })).toThrow(
        /PRAGMA foreign_key_check failed/,
      );

      // Rolled back cleanly: still at v1, orphan row absent, foreign_keys restored to ON
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1);
      expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
      expect(db.prepare('SELECT req_id FROM requirements ORDER BY req_id').all()).toEqual([{ req_id: 'REQ-OK' }]);
    } finally {
      db.close();
    }
  });

  it('re-reads user_version inside BEGIN IMMEDIATE to skip concurrently applied steps and reject too-new versions', () => {
    // Case A: concurrent process applies v2 after our pre-flight check but before our BEGIN IMMEDIATE
    const { dbPath } = createTempDbPath('race-skip.db');
    const db = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(db, { dbPath, targetVersion: 1 });
      let v2Calls = 0;
      let v3Calls = 0;
      const v2: SchemaMigration = {
        toVersion: 2,
        description: 'Add race_v2 column',
        up: (c) => { v2Calls++; c.exec("ALTER TABLE runs ADD COLUMN race_v2 TEXT DEFAULT 'ok';"); },
      };
      const v3: SchemaMigration = {
        toVersion: 3,
        description: 'Add race_v3 column',
        up: (c) => { v3Calls++; c.exec("ALTER TABLE runs ADD COLUMN race_v3 TEXT DEFAULT 'ok';"); },
      };

      let raced = false;
      const origExec = db.exec.bind(db);
      db.exec = ((sql: string) => {
        if (!raced && sql.trim() === 'BEGIN IMMEDIATE;') {
          raced = true;
          const other = new DatabaseSync(dbPath);
          try { runSqliteMigrations(other, { dbPath, targetVersion: 2, migrations: [v2] }); } finally { other.close(); }
        }
        return origExec(sql);
      }) as typeof db.exec;

      const report = runSqliteMigrations(db, { dbPath, targetVersion: 3, migrations: [v2, v3] });
      expect(raced).toBe(true);
      expect(v2Calls).toBe(1);
      expect(v3Calls).toBe(1);
      expect(report.appliedVersions).toEqual([3]);
      expect(report.toVersion).toBe(3);
      expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      db.close();
    }

    // Case B: concurrent newer binary upgrades DB beyond targetVersion before our BEGIN IMMEDIATE
    const { dbPath: dbPath2 } = createTempDbPath('race-toonew.db');
    const db2 = new DatabaseSync(dbPath2);
    try {
      runSqliteMigrations(db2, { dbPath: dbPath2, targetVersion: 1 });
      let v2Calls = 0;
      const v2: SchemaMigration = {
        toVersion: 2,
        description: 'Should never run',
        up: (c) => { v2Calls++; c.exec("ALTER TABLE runs ADD COLUMN never_added TEXT;"); },
      };

      let bumped = false;
      const origExec2 = db2.exec.bind(db2);
      db2.exec = ((sql: string) => {
        if (!bumped && sql.trim() === 'BEGIN IMMEDIATE;') {
          bumped = true;
          const other = new DatabaseSync(dbPath2);
          try { other.exec('PRAGMA user_version = 99;'); } finally { other.close(); }
        }
        return origExec2(sql);
      }) as typeof db2.exec;

      let caught: unknown;
      try {
        runSqliteMigrations(db2, { dbPath: dbPath2, targetVersion: 2, migrations: [v2] });
      } catch (err) {
        caught = err;
      }
      expect(bumped).toBe(true);
      expect(v2Calls).toBe(0);
      expect(caught).toBeInstanceOf(SchemaVersionTooNewError);
      expect((caught as SchemaVersionTooNewError).diskVersion).toBe(99);
      expect((caught as SchemaVersionTooNewError).codeVersion).toBe(2);
      expect((db2.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
    } finally {
      db2.close();
    }
  });

  it('W74-5: atomically backfills legacy v1 oracles.cwd under BEGIN IMMEDIATE, handles v1->v2 upgrade, and skips when oracles table is absent', () => {
    const legacyV1Sql = SCHEMA_V1_SQL.replace('red_receipt_sha TEXT, cwd TEXT,', 'red_receipt_sha TEXT,');

    // Case 1: Concurrent opens of legacy v1 DB serialize via BEGIN IMMEDIATE without duplicate column error
    const { dbPath: racePath } = createTempDbPath('w74-5-race.db');
    const seed1 = new DatabaseSync(racePath);
    seed1.exec(`${legacyV1Sql} PRAGMA user_version = 1;`);
    seed1.close();

    const db1 = new DatabaseSync(racePath);
    try {
      let raced = false;
      const origExec = db1.exec.bind(db1);
      db1.exec = ((sql: string) => {
        if (!raced && sql.trim() === 'BEGIN IMMEDIATE;') {
          raced = true;
          const other = new DatabaseSync(racePath);
          try { runSqliteMigrations(other, { dbPath: racePath }); } finally { other.close(); }
        }
        return origExec(sql);
      }) as typeof db1.exec;

      const rep = runSqliteMigrations(db1, { dbPath: racePath });
      expect(raced).toBe(true);
      expect(rep.toVersion).toBe(CODE_SCHEMA_VERSION);
      const cols = db1.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
      expect(cols.some((c) => c.name === 'cwd')).toBe(true);
    } finally {
      db1.close();
    }

    // Case 2: Direct upgrade of legacy v1 DB (missing oracles.cwd) to targetVersion=2 backfills cwd before v2
    const { dbPath: upgPath } = createTempDbPath('w74-5-upgrade.db');
    const seed2 = new DatabaseSync(upgPath);
    seed2.exec(`${legacyV1Sql} PRAGMA user_version = 1;`);
    seed2.close();

    const db2 = new DatabaseSync(upgPath);
    try {
      let sawCwdInV2 = false;
      const v2: SchemaMigration = {
        toVersion: 2,
        description: 'Verify oracles.cwd exists before v2 runs',
        up: (c) => {
          const cols = c.prepare('PRAGMA table_info(oracles)').all() as { name: string }[];
          sawCwdInV2 = cols.some((col) => col.name === 'cwd');
          c.exec('SELECT cwd FROM oracles LIMIT 1;');
        },
      };
      const rep = runSqliteMigrations(db2, { dbPath: upgPath, targetVersion: 2, migrations: [v2] });
      expect(sawCwdInV2).toBe(true);
      expect(rep.toVersion).toBe(2);
    } finally {
      db2.close();
    }

    // Case 3: Synthetic v1 DB without oracles table does not throw no such table: oracles
    const db3 = new DatabaseSync(':memory:');
    try {
      db3.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY); PRAGMA user_version = 1;');
      const rep = runSqliteMigrations(db3);
      expect(rep.toVersion).toBe(CODE_SCHEMA_VERSION);
    } finally {
      db3.close();
    }
  });
});
