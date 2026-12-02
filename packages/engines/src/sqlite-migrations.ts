/** @berrycode/engines 在线 SQLite 迁移器（Layer 1）：基于 Node 22+ 原生 node:sqlite。契约权威见 docs/ARCHITECTURE.md §5.1 与 .agents/plans/engines/design.md §1。 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { BerryErrorCode } from '@berrycode/core';

export const CODE_SCHEMA_VERSION = 2;

// v1 schema inventory (FTS5 shadow tables included); open rejects anything else.
export const SCHEMA_V1_OBJECTS: ReadonlySet<string> = new Set([
  'table:runs',
  'table:requirements',
  'table:work_units',
  'table:oracles',
  'table:dep_index',
  'table:events',
  'table:ledger_notes',
  'table:sqlite_sequence',
  ...['', '_data', '_idx', '_content', '_docsize', '_config'].map((s) => `table:ledger_notes_fts${s}`),
  'trigger:ledger_notes_ai',
  'trigger:ledger_notes_ad',
  'trigger:ledger_notes_au',
]);

export const SCHEMA_V1_SQL = `
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  active_unit_id TEXT,
  tier INTEGER NOT NULL CHECK (tier IN (2, 3)),
  state TEXT NOT NULL CHECK (state IN ('IDLE','SCOPING','EXECUTING','VERIFYING','PAUSED')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','cancelled','aborted')),
  original_objective TEXT NOT NULL,
  current_objective TEXT NOT NULL,
  objective_revision INTEGER NOT NULL DEFAULT 1,
  base_commit_sha TEXT NOT NULL,
  active_checkpoint_ref TEXT,
  pending_integration_tree_sha TEXT,
  workspace_tree_epoch INTEGER NOT NULL DEFAULT 0,
  ultracode_clarified INTEGER NOT NULL DEFAULT 0,
  units_done_since_assess INTEGER NOT NULL DEFAULT 0,
  remediation_rounds INTEGER NOT NULL DEFAULT 0,
  last_assess_workflow_id TEXT,
  last_assess_epoch INTEGER NOT NULL DEFAULT 0,
  last_assess_verdict TEXT CHECK (
    last_assess_verdict IS NULL OR last_assess_verdict IN (
      'CONTINUE','REFINE_NEXT_SLICE','REMEDIATION_REQUIRED','READY_FOR_100PCT_CLOSEOUT','PAUSE_FOR_HUMAN'
    )
  ),
  max_budget_usd REAL,
  spent_usd REAL NOT NULL DEFAULT 0,
  spent_tokens INTEGER NOT NULL DEFAULT 0,
  max_hours REAL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_runs_workspace_state ON runs(workspace_root, state);
CREATE TABLE requirements (
  req_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('REQ','EDGE','NG','AMD','CLAR')),
  statement TEXT NOT NULL,
  revision_introduced INTEGER NOT NULL,
  forbidden_globs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('active','superseded','waived')),
  superseded_by TEXT REFERENCES requirements(req_id),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_req_run_status ON requirements(run_id, status);
CREATE TABLE work_units (
  unit_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES work_units(unit_id),
  kind TEXT NOT NULL CHECK (kind IN ('slice','task')),
  seq INTEGER NOT NULL,
  wave INTEGER NOT NULL DEFAULT 1,
  is_sketch INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  scope_summary TEXT NOT NULL,
  req_ids_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  allowed_write_globs_json TEXT NOT NULL DEFAULT '[]',
  revision_bound INTEGER NOT NULL,
  retry_rung INTEGER NOT NULL DEFAULT 0 CHECK (retry_rung BETWEEN 0 AND 3),
  last_failure_sig TEXT,
  last_blocking_count INTEGER,
  status TEXT NOT NULL CHECK (
    status IN ('sketch','pending','in_progress','verifying','done','blocked_by_upstream','retired')
  ),
  commit_sha TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_units_run_status ON work_units(run_id, status, wave, seq);
CREATE TABLE oracles (
  oracle_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  req_ids_json TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unit','integration','static','nongoal_guard','cross_exam')),
  argv_json TEXT NOT NULL,
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]',
  locked_closure_hashes_json TEXT NOT NULL DEFAULT '{}',
  timeout_tier TEXT NOT NULL CHECK (timeout_tier IN ('fast_30s','integration_300s','heavy_600s')),
  red_receipt_sha TEXT, cwd TEXT,
  proof_status TEXT NOT NULL CHECK (proof_status IN ('unverified','proven','stale_by_ripple','failed','retired')),
  v8_diff_coverage REAL,
  dirty_epoch INTEGER NOT NULL DEFAULT 0,
  proven_epoch INTEGER,
  last_exit_code INTEGER,
  last_summary TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_oracles_run_status ON oracles(run_id, proof_status);
CREATE TABLE dep_index (
  source_kind TEXT NOT NULL CHECK (source_kind IN ('oracle','spec')),
  source_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id, repo_path)
);
CREATE INDEX idx_dep_index_lookup ON dep_index(run_id, repo_path);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  unit_id TEXT,
  kind TEXT NOT NULL CHECK (
    kind IN ('transition','amendment','checkpoint','firewall_block','verification','assessment','ruling','cost','recovery')
  ),
  event_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_run_seq ON events(run_id, seq);
CREATE TABLE ledger_notes (
  note_id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('decision','debt','ruling_precedent','shared_primitive')),
  scope_path TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (length(summary) <= 400),
  ceiling TEXT,
  due_at INTEGER,
  max_file_loc INTEGER,
  upgrade_plan TEXT,
  status TEXT NOT NULL CHECK (status IN ('active','upgrade_due','retired')),
  updated_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE ledger_notes_fts USING fts5(
  title, scope_path, summary, content='ledger_notes', content_rowid='rowid'
);
CREATE TRIGGER ledger_notes_ai AFTER INSERT ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(rowid, title, scope_path, summary)
  VALUES (new.rowid, new.title, new.scope_path, new.summary);
END;
CREATE TRIGGER ledger_notes_ad AFTER DELETE ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(ledger_notes_fts, rowid, title, scope_path, summary)
  VALUES ('delete', old.rowid, old.title, old.scope_path, old.summary);
END;
CREATE TRIGGER ledger_notes_au AFTER UPDATE ON ledger_notes BEGIN
  INSERT INTO ledger_notes_fts(ledger_notes_fts, rowid, title, scope_path, summary)
  VALUES ('delete', old.rowid, old.title, old.scope_path, old.summary);
  INSERT INTO ledger_notes_fts(rowid, title, scope_path, summary)
  VALUES (new.rowid, new.title, new.scope_path, new.summary);
END;
`;

export interface SchemaMigration {
  readonly toVersion: number;
  readonly description: string;
  readonly up: (db: DatabaseSync) => void;
}

export interface RunSqliteMigrationsOptions {
  readonly dbPath?: string;
  readonly migrations?: readonly SchemaMigration[];
  readonly targetVersion?: number;
  readonly maxBackups?: number;
}

export interface MigrationReport {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly appliedVersions: readonly number[];
  readonly backupPath: string | null;
}

export class SchemaVersionTooNewError extends Error {
  readonly code: Extract<BerryErrorCode, 'SCHEMA_VERSION_TOO_NEW'> = 'SCHEMA_VERSION_TOO_NEW';
  override readonly name = 'SchemaVersionTooNewError';
  readonly diskVersion: number;
  readonly codeVersion: number;

  constructor(diskVersion: number, codeVersion: number) {
    super(`SQLite schema version ${diskVersion} is newer than supported version ${codeVersion}`);
    this.diskVersion = diskVersion;
    this.codeVersion = codeVersion;
  }
}

export class SchemaNeedsMigrationError extends Error {
  readonly code: Extract<BerryErrorCode, 'SCHEMA_NEEDS_MIGRATION'> = 'SCHEMA_NEEDS_MIGRATION';
  override readonly name = 'SchemaNeedsMigrationError';
  readonly diskVersion: number;
  readonly codeVersion: number;

  constructor(diskVersion: number, codeVersion: number) {
    super(
      `SQLite schema version ${diskVersion} needs migration to ${codeVersion}; ` +
        'open writable or run `berrycode migrate`',
    );
    this.diskVersion = diskVersion;
    this.codeVersion = codeVersion;
  }
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row !== undefined;
}

function inferPauseReasonFromEvents(evs: readonly { payload_json: string }[]): string {
  for (const ev of evs) {
    try {
      const p = JSON.parse(ev.payload_json) as { to?: unknown; pauseReason?: unknown; reason?: unknown };
      if (p.to === 'PAUSED') {
        // Only the newest PAUSED transition describes the current pause; older pauses are history.
        if (typeof p.pauseReason === 'string' && p.pauseReason.length > 0) return p.pauseReason;
        if (typeof p.reason === 'string' && p.reason.length > 0) return p.reason;
        return 'HUMAN_PAUSE';
      }
    } catch {
      // ignore malformed historical payload
    }
  }
  return 'HUMAN_PAUSE';
}

function migrateV1ToV2(db: DatabaseSync): void {
  addColumnIfMissing(db, 'runs', 'pause_reason', 'pause_reason TEXT');
  addColumnIfMissing(db, 'work_units', 'sketch_req_ids_json', "sketch_req_ids_json TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(db, 'oracles', 'baseline_failure_sig', 'baseline_failure_sig TEXT');
  if (tableExists(db, 'work_units')) {
    db.exec(
      "UPDATE work_units SET sketch_req_ids_json = req_ids_json WHERE is_sketch = 1 AND sketch_req_ids_json = '[]';",
    );
  }
  if (!tableExists(db, 'runs') || !tableExists(db, 'events')) return;
  const pausedRuns = db
    .prepare("SELECT run_id FROM runs WHERE state = 'PAUSED' AND pause_reason IS NULL")
    .all() as { run_id: string }[];
  for (const row of pausedRuns) {
    const evs = db
      .prepare("SELECT payload_json FROM events WHERE run_id = ? AND kind = 'transition' ORDER BY seq DESC LIMIT 20")
      .all(row.run_id) as { payload_json: string }[];
    const inferred = inferPauseReasonFromEvents(evs);
    db.prepare('UPDATE runs SET pause_reason = ? WHERE run_id = ?').run(inferred, row.run_id);
  }
}

export const BUILTIN_MIGRATIONS: readonly SchemaMigration[] = [
  {
    toVersion: 1,
    description: 'Initial v1.2.0 schema (6 core tables + ledger_notes FTS5)',
    up: (db) => db.exec(SCHEMA_V1_SQL),
  },
  {
    toVersion: 2,
    description: 'BerryCode 2.0 additive columns (pause_reason, sketch_req_ids_json, baseline_failure_sig + backfill)',
    up: migrateV1ToV2,
  },
];

let backupCounter = 0;

export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
  return typeof row?.user_version === 'number' ? row.user_version : Number(row?.user_version ?? 0);
}

function assertForeignKeysClean(db: DatabaseSync, version: number): void {
  const v = db.prepare('PRAGMA foreign_key_check').all() as readonly Record<string, unknown>[];
  if (v.length > 0) {
    const summary = v.map((r) => `${String(r.table)}#${String(r.rowid)}->${String(r.parent)}`).join(', ');
    throw new Error(`PRAGMA foreign_key_check failed at schema v${version}: ${summary}`);
  }
}

/** Creates `dest` with mode 0o600 from the first byte (no copy-then-chmod window) and streams `src` into it. */
function copyIntoPrivateFile(src: string, dest: string): void {
  const out = openSync(dest, 'wx', 0o600);
  const inp = openSync(src, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = readSync(inp, buf, 0, buf.length, null); n > 0; n = readSync(inp, buf, 0, buf.length, null)) {
      writeSync(out, buf, 0, n);
    }
    fsyncSync(out);
  } finally {
    closeSync(inp);
    closeSync(out);
  }
}

const walIsEmpty = (dbPath: string): boolean => !existsSync(`${dbPath}-wal`) || statSync(`${dbPath}-wal`).size === 0;

/**
 * V2-R08 envelope: WAL truncate, then hold the write lock (`BEGIN IMMEDIATE`) while copying the main file.
 * node:sqlite refuses `wal_checkpoint` inside an open write transaction, so the checkpoint runs first and the
 * copy only proceeds once the WAL is confirmed empty under the lock (bounded retry if a writer slipped in).
 */
function backupUnderWriteLock(db: DatabaseSync, dbPath: string, fromVersion: number, maxBackups: number): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (walIsEmpty(dbPath) || attempt === 4) return createAndPruneBackup(dbPath, fromVersion, maxBackups);
    } finally {
      safeRollback(db);
    }
  }
  throw new Error('unreachable: backup retry loop exhausted');
}

function createAndPruneBackup(dbPath: string, fromVersion: number, maxBackups: number): string {
  const dir = dirname(dbPath);
  const base = basename(dbPath);
  const stamp = `${String(Date.now()).padStart(15, '0')}-${String(++backupCounter).padStart(4, '0')}`;
  const backupPath = join(dir, `${base}.${stamp}.v${fromVersion}.bak`);
  copyIntoPrivateFile(dbPath, backupPath);
  const prefix = `${base}.`;
  const backups = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.bak'))
    .sort();
  const pruneCount = Math.max(0, backups.length - Math.max(0, maxBackups));
  for (const oldFile of backups.slice(0, pruneCount)) {
    unlinkSync(join(dir, oldFile));
  }
  return backupPath;
}

function resolvePending(
  diskVersion: number,
  targetVersion: number,
  custom?: readonly SchemaMigration[],
): readonly SchemaMigration[] {
  const byVersion = new Map<number, SchemaMigration>(BUILTIN_MIGRATIONS.map((m) => [m.toVersion, m]));
  const seen = new Set<number>();
  for (const m of custom ?? []) {
    if (!Number.isSafeInteger(m.toVersion) || m.toVersion < 1) {
      throw new Error(`Invalid migration toVersion: ${String(m.toVersion)}`);
    }
    if (seen.has(m.toVersion)) {
      throw new Error(`Duplicate migration for version ${m.toVersion}`);
    }
    seen.add(m.toVersion);
    byVersion.set(m.toVersion, m);
  }
  const pending = [...byVersion.values()]
    .filter((m) => m.toVersion > diskVersion && m.toVersion <= targetVersion)
    .sort((a, b) => a.toVersion - b.toVersion);
  if (pending.at(-1)?.toVersion !== targetVersion) {
    throw new Error(`No migration path from v${diskVersion} to v${targetVersion}`);
  }
  return pending;
}

function safeRollback(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK;');
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('no transaction is active')) {
      throw err;
    }
  }
}

/** 单事务信封：`BEGIN IMMEDIATE` + 成功 COMMIT / 失败回滚重抛（迁移路径共用，避免每处手抄一遍）。 */
function inTransaction(db: DatabaseSync, body: () => void): void {
  db.exec('BEGIN IMMEDIATE;');
  try {
    body();
    db.exec('COMMIT;');
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}

function isOraclesMissingCwd(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(oracles)').all() as { name?: string }[];
  return cols.length > 0 && !cols.some((c) => c.name === 'cwd');
}

export function runSqliteMigrations(db: DatabaseSync, options?: RunSqliteMigrationsOptions): MigrationReport {
  const targetVersion = options?.targetVersion ?? CODE_SCHEMA_VERSION;
  const maxBackups = options?.maxBackups ?? 3;
  const dbPath = options?.dbPath;
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const diskVersion = readUserVersion(db);
  if (diskVersion > targetVersion) {
    throw new SchemaVersionTooNewError(diskVersion, targetVersion);
  }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const needsCwd = diskVersion >= 1 && isOraclesMissingCwd(db);
  if (diskVersion === targetVersion && !needsCwd) {
    return { fromVersion: diskVersion, toVersion: diskVersion, appliedVersions: [], backupPath: null };
  }
  const pending = diskVersion < targetVersion ? resolvePending(diskVersion, targetVersion, options?.migrations) : [];
  let backupPath: string | null = null;
  if (diskVersion > 0 && dbPath && dbPath !== ':memory:' && existsSync(dbPath)) {
    backupPath = backupUnderWriteLock(db, dbPath, diskVersion, maxBackups);
  }
  if (needsCwd) {
    inTransaction(db, () => {
      const cur = readUserVersion(db);
      if (cur > targetVersion) throw new SchemaVersionTooNewError(cur, targetVersion);
      if (isOraclesMissingCwd(db)) db.exec('ALTER TABLE oracles ADD COLUMN cwd TEXT;');
    });
  }
  if (pending.length === 0) {
    return { fromVersion: diskVersion, toVersion: readUserVersion(db), appliedVersions: [], backupPath };
  }
  const appliedVersions: number[] = [];
  for (const migration of pending) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      let skipped = false;
      inTransaction(db, () => {
        const current = readUserVersion(db);
        if (current > targetVersion) throw new SchemaVersionTooNewError(current, targetVersion);
        if (current >= migration.toVersion) {
          skipped = true;
          return;
        }
        migration.up(db);
        assertForeignKeysClean(db, migration.toVersion);
        db.exec(`PRAGMA user_version = ${migration.toVersion};`);
      });
      if (!skipped) appliedVersions.push(migration.toVersion);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }
  assertForeignKeysClean(db, targetVersion);
  return { fromVersion: diskVersion, toVersion: readUserVersion(db), appliedVersions, backupPath };
}
