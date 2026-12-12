/** Publication journal schema versions and their migrations (R3: the journal is
 * the only amplification authorization record). SQLite cannot ALTER a CHECK
 * constraint, so the schema-changing migrations rebuild the table here instead
 * of hiding the rebuild inside the journal query layer. */
import { DatabaseSync } from 'node:sqlite';
import {
  AMPLIFIED_T3_MODE,
  LEGACY_AMPLIFIED_T3_MODE,
  LEGACY_PLAIN_T3_MODE,
  LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION,
} from './context-amplification-publication.js';

/** The mode table is the only amplification authorization record; a journal
 * without it (or with an unreadable one) can still serve publication history
 * but can never pin, reserve or prove amplification. Read from the schema only:
 * no statement here may create or repair anything as a side effect. */
function hasAmplificationRunModes(db: DatabaseSync): boolean {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'amplification_run_modes'").get());
  } catch { return false; }
}

function inPublicationTransaction(db: DatabaseSync, work: () => void): void {
  db.exec('BEGIN IMMEDIATE;');
  try {
    work();
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch { /* original failure is authoritative */ }
    throw error;
  }
}

export function readLocalAmplificationPublicationSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const value = Number(row?.user_version ?? 0);
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

/** Only the CHECK constraint can tell the two vocabularies apart (pins store
 * plain strings either way), so the rebuild is chosen by the DDL itself. */
function isModeTableMigrated(db: DatabaseSync): boolean {
  try {
    const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'amplification_run_modes'").get()?.sql ?? '');
    return ddl.includes(`'${AMPLIFIED_T3_MODE}'`);
  } catch { return false; }
}

/** Schema objects bound to the mode table: its explicit indexes, plus any
 * trigger or view anywhere in this journal whose body names it. `sqlite_schema`
 * is plain SQLite; the journal never enables `trusted_schema = OFF`, which is
 * what would make this metadata read fail. Captured before any DDL runs,
 * because `tbl_name` follows a table across a rename in one statement batch. */
function dependentsOf(db: DatabaseSync, table: string, type: SchemaObjectType) {
  return db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = ? AND sql IS NOT NULL AND (tbl_name = ? OR sql LIKE ?) ORDER BY name")
    .all(type, table, `%${table}%`) as { name: string; sql: string }[];
}
type SchemaObjectType = 'index' | 'trigger' | 'view';
/** `sqlite_autoindex_*` rows carry no DDL and cannot be re-created directly. */
const captureDependents = (db: DatabaseSync, table: string) =>
  (['index', 'trigger', 'view'] as const).flatMap(type => dependentsOf(db, table, type).map(o => ({ ...o, type })));

/** SQLite cannot alter a CHECK constraint, so the mode table is rebuilt: copy
 * into a staging table, drop the old one, rename the staging table into place.
 * Dropping first is deliberate: renaming over a still-existing table fails
 * outright, while `ALTER ... RENAME` re-points other triggers/views at the
 * staging name (and fails if the dropped table is still referenced), so every
 * dependent object is captured up front and re-created from that DDL once the
 * table has its final name. There are no inbound foreign keys to repair. */
function rebuildModeTable(db: DatabaseSync): void {
  const table = 'amplification_run_modes';
  const saved = captureDependents(db, table);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(`${table}_rename_swap`)) {
    throw new Error('amplification-run-mode-rebuild-incomplete');
  }
  db.exec(`
    CREATE TABLE amplification_run_modes_rename_swap (
      run_id TEXT NOT NULL PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('ultracode', 'superctx')),
      token_cap INTEGER CHECK (token_cap > 0),
      route_revision TEXT,
      route_budget_digest TEXT,
      charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0 AND (token_cap IS NULL OR charged <= token_cap))
    );
    INSERT INTO amplification_run_modes_rename_swap(run_id, workspace_root, mode, token_cap, route_revision, route_budget_digest, charged)
      SELECT run_id, workspace_root, CASE mode
        WHEN '${LEGACY_PLAIN_T3_MODE}' THEN 'ultracode'
        WHEN '${LEGACY_AMPLIFIED_T3_MODE}' THEN '${AMPLIFIED_T3_MODE}'
        WHEN 'ultracode' THEN 'ultracode'
        WHEN 'superctx' THEN 'superctx'
        ELSE NULL END,
        token_cap, route_revision, route_budget_digest, charged
      FROM amplification_run_modes;
    DROP TABLE amplification_run_modes;
    ALTER TABLE amplification_run_modes_rename_swap RENAME TO amplification_run_modes;`);
  // Drop whatever the rename re-pointed at the staging name (triggers and views
  // still name it after the swap), then restore every captured object in
  // dependency order: indexes first, triggers and views last.
  for (const object of captureDependents(db, `${table}_rename_swap`)) {
    db.exec(`DROP ${object.type.toUpperCase()} ${object.name};`);
  }
  for (const object of saved) db.exec(object.sql);
}

/** Applies every pending journal migration. Idempotent: a journal already on
 * the new vocabulary is left untouched, and the version marker is written in
 * the same transaction as the rebuild. A read-only caller never rewrites.
 * The version marker alone is not trusted: an earlier build could stamp the
 * current version against the legacy vocabulary, so the table itself decides. */
export function migratePublicationJournal(db: DatabaseSync, readOnly: boolean): void {
  if (!hasAmplificationRunModes(db)) return;
  const version = readLocalAmplificationPublicationSchemaVersion(db);
  if (version > LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION) throw new Error('publication-journal-schema-too-new');
  if (version === LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION && isModeTableMigrated(db)) return;
  // Read-only opens never rewrite: a lagging journal is refused rather than
  // read with a vocabulary the caller no longer understands.
  if (readOnly) throw new Error('publication-journal-migration-required');
  inPublicationTransaction(db, () => {
    // Re-read under the write lock: a concurrent migrator may have won already.
    const current = readLocalAmplificationPublicationSchemaVersion(db);
    if (current > LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION) throw new Error('publication-journal-schema-too-new');
    if (!isModeTableMigrated(db)) rebuildModeTable(db);
    db.exec(`PRAGMA user_version = ${LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION};`);
  });
  if (!isModeTableMigrated(db)) throw new Error('publication-journal-migration-incomplete');
}

/** Explicit provisioning only (a new file); recovery never initializes an empty
 * journal. An unversioned file that already carries the schema is migrated
 * instead of being re-created, and a failed creation never leaves a version
 * marker behind: the marker describes a schema, so it is written last. */
export function initializeLocalAmplificationPublicationJournalSchema(path: string, createSchema: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path);
  try {
    const version = readLocalAmplificationPublicationSchemaVersion(db);
    if (version > LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION) throw new Error('publication-journal-schema-too-new');
    if (hasAmplificationRunModes(db)) {
      // Re-initializing an already provisioned journal is always refused, whether
      // or not it still needs a migration: this entry point only provisions new
      // files. Migration of an existing journal goes through the open path.
      throw new Error('publication-journal-already-initialized');
    }
    // Re-initializing an existing journal must fail without touching the version
    // marker: a header write is not rolled back with a failed CREATE, so a marker
    // written first could claim a schema that never landed.
    if (version === LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION) throw new Error('publication-journal-already-initialized');
    createSchema(db);
    db.exec(`PRAGMA user_version = ${LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION};`);
  } finally { db.close(); }
}
