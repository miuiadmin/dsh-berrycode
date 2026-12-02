/** @berrycode/engines 仓外防篡改 SQLite 状态存储（Layer 1，零 DSH 依赖）；契约见 docs/ARCHITECTURE.md §3.3、§5.1。 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { computeEventHash, GENESIS_HASH, type AmendmentReconcileInput, type AmendmentReconcileResult, type AssessVerdict, type BerryErrorCode, type IntegritySentinelResult, type LedgerNote, type LedgerNoteKind, type OracleKind, type OracleProofStatus, type OracleRecord, type ReqKind, type ReqStatus, type RequirementRecord, type RunOutcome, type RunRecord, type RunState, type RunTier, type StateStorePort, type StateTx, type TimeoutTier, type UnitKind, type UnitStatus, type WorkUnitRecord } from '@berrycode/core';
import { isPidAlive } from './internal.js';
import { CODE_SCHEMA_VERSION, readUserVersion, runSqliteMigrations, SCHEMA_V1_OBJECTS, SchemaNeedsMigrationError, SchemaVersionTooNewError } from './sqlite-migrations.js';
export interface ExternalDbPath { readonly dir: string; readonly dbPath: string; readonly repoHash: string; }
export interface DepIndexEntry { readonly repoPath: string; readonly fileSha256: string; }
export interface SqliteStateStoreOptions { readonly dbPath?: string; readonly gitCommonDir?: string; readonly dshHome?: string; readonly workspaceRoot?: string; readonly readOnly?: boolean; readonly migrate?: boolean; readonly isPidAlive?: (pid: number) => boolean; readonly now?: () => number; }
export interface CreateRunInput { readonly runId: string; readonly workspaceRoot: string; readonly ownerSessionId: string; readonly ownerPid: number; readonly leaseMs: number; readonly tier: 2 | 3; readonly state?: Exclude<RunState, 'IDLE'>; readonly originalObjective: string; readonly currentObjective?: string; readonly baseCommitSha: string; readonly maxBudgetUsd?: number | null; readonly maxHours?: number | null; readonly isPidAlive?: (pid: number) => boolean; }
export interface UpsertRequirementInput extends RequirementRecord { readonly supersededBy?: string | null; }
export interface UpsertUnitInput extends WorkUnitRecord { readonly scopeSummary?: string; readonly revisionBound?: number; readonly lastFailureSig?: string | null; readonly lastBlockingCount?: number | null; }
export interface UpsertOracleInput extends OracleRecord { readonly lockedTestPaths?: readonly string[]; readonly lockedClosureHashes?: Readonly<Record<string, string>>; readonly timeoutTier?: TimeoutTier; readonly redReceiptSha?: string | null; readonly cwd?: string | null; readonly v8DiffCoverage?: number | null; readonly lastSummary?: string | null; }
export interface StoredOracleMeta { readonly lockedTestPaths: readonly string[]; readonly lockedClosureHashes: Readonly<Record<string, string>>; readonly timeoutTier: TimeoutTier; readonly redReceiptSha: string | null; readonly cwd?: string; }
export interface StoredEventRecord { readonly seq: number; readonly runId: string; readonly unitId: string | null; readonly kind: string; readonly eventHash: string; readonly payloadJson: string; readonly createdAt: number; }
export type RunFieldPatch = Partial<Pick<RunRecord, 'activeUnitId' | 'state' | 'outcome' | 'currentObjective' | 'objectiveRevision' | 'activeCheckpointRef' | 'pendingIntegrationTreeSha' | 'workspaceTreeEpoch' | 'ultracodeClarified' | 'unitsDoneSinceAssess' | 'remediationRounds' | 'lastAssessWorkflowId' | 'lastAssessEpoch' | 'lastAssessVerdict' | 'maxBudgetUsd' | 'spentUsd' | 'spentTokens' | 'maxHours' | 'leaseExpiresAt'>>;
export class ControlPlaneTamperedError extends Error {
  readonly code: Extract<BerryErrorCode, 'CONTROL_PLANE_TAMPERED'> = 'CONTROL_PLANE_TAMPERED'; override readonly name = 'ControlPlaneTamperedError'; constructor(detail: string) { super(detail); } }
export class RunLockedError extends Error {
  readonly code: Extract<BerryErrorCode, 'RUN_LOCKED_BY_OTHER_SESSION'> = 'RUN_LOCKED_BY_OTHER_SESSION'; override readonly name = 'RunLockedError'; readonly activeRunId: string; readonly ownerSessionId: string; readonly ownerPid: number; readonly leaseExpiresAt: number;
  constructor(run: RunRecord) { super(`Workspace locked by session ${run.ownerSessionId} (pid=${run.ownerPid}, run=${run.runId})`); this.activeRunId = run.runId; this.ownerSessionId = run.ownerSessionId; this.ownerPid = run.ownerPid; this.leaseExpiresAt = run.leaseExpiresAt; } }
export class ReadOnlyStoreWriteError extends Error {
  readonly code: Extract<BerryErrorCode, 'READ_ONLY_STORE_WRITE'> = 'READ_ONLY_STORE_WRITE'; override readonly name = 'ReadOnlyStoreWriteError'; constructor(detail: string) { super(`Read-only state store cannot write (${detail}; readonly); run from the host or run \`berry migrate\``); }
}
interface SentinelTriple { readonly ino: number; readonly dataVersion: number; readonly criticalTableSha256: string; readonly byOwner: boolean; readonly runHashes: Readonly<Record<string, string>>; readonly ledgerHashes: Readonly<Record<string, string>>; readonly sqliteSequence: number; readonly eventSeqSkew: number; readonly auxSha256: string; }
export interface RekeyResult { readonly rekeyed: readonly string[]; readonly refused: readonly { readonly runId: string; readonly ownerSessionId: string; readonly ownerPid: number }[]; }
const liveRunOwners = new Map<string, Set<string>>();
type Row = Record<string, unknown>;
const sha256of = (value: unknown): string => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const assertSchemaCurrent = (db: DatabaseSync): void => { const uv = readUserVersion(db); if (uv > CODE_SCHEMA_VERSION) throw new SchemaVersionTooNewError(uv, CODE_SCHEMA_VERSION); if (uv < CODE_SCHEMA_VERSION) throw new SchemaNeedsMigrationError(uv, CODE_SCHEMA_VERSION); };
const PATCH_KEYS = new Set<string>(['activeUnitId', 'state', 'outcome', 'currentObjective', 'objectiveRevision', 'activeCheckpointRef', 'pendingIntegrationTreeSha', 'workspaceTreeEpoch', 'ultracodeClarified', 'unitsDoneSinceAssess', 'remediationRounds', 'lastAssessWorkflowId', 'lastAssessEpoch', 'lastAssessVerdict', 'maxBudgetUsd', 'spentUsd', 'spentTokens', 'maxHours', 'leaseExpiresAt']);
const REQ_COLS = ['req_id', 'run_id', 'kind', 'statement', 'revision_introduced', 'forbidden_globs_json', 'status', 'superseded_by', 'created_at'] as const;
const UNIT_COLS = ['unit_id', 'run_id', 'parent_id', 'kind', 'seq', 'wave', 'is_sketch', 'title', 'scope_summary', 'req_ids_json', 'depends_on_json', 'allowed_write_globs_json', 'revision_bound', 'retry_rung', 'last_failure_sig', 'last_blocking_count', 'status', 'commit_sha', 'updated_at'] as const;
const ORACLE_COLS = ['oracle_id', 'run_id', 'req_ids_json', 'kind', 'argv_json', 'locked_test_paths_json', 'locked_closure_hashes_json', 'timeout_tier', 'red_receipt_sha', 'cwd', 'proof_status', 'v8_diff_coverage', 'dirty_epoch', 'proven_epoch', 'last_exit_code', 'last_summary', 'updated_at'] as const;
const NOTE_COLS = ['note_id', 'workspace_root', 'kind', 'scope_path', 'title', 'summary', 'ceiling', 'due_at', 'max_file_loc', 'upgrade_plan', 'status', 'updated_at'] as const;
const buildUpsertSql = (table: string, pk: string, cols: readonly string[], skip: readonly string[] = [], where = ''): string => { const skipSet = new Set([pk, ...skip]); return `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT(${pk}) DO UPDATE SET ${cols.filter((c) => !skipSet.has(c)).map((c) => `${c}=excluded.${c}`).join(',')}${where ? ` WHERE ${where}` : ''}`; };
export function resolveExternalDbPath(gitCommonDir: string, dshHome?: string): ExternalDbPath { const repoHash = createHash('sha256').update(realpathSync(gitCommonDir)).digest('hex').slice(0, 16); const dir = join(dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'berrycode', 'repos', repoHash); return { dir, dbPath: join(dir, 'state.db'), repoHash }; }
const isThenable = (v: unknown): v is PromiseLike<unknown> => (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';
const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const parseArr = (raw: unknown): readonly string[] => { const p: unknown = JSON.parse(String(raw ?? '[]')); return Array.isArray(p) ? p.map(String) : []; };
const toSnake = (key: string): string => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const sanitizeFtsQuery = (query: string): string | null => { const toks = [...new Set(query.slice(0, 4096).replace(/[\x00-\x1f"'`]/g, ' ').split(/\s+/).map((t) => t.slice(0, 64)).filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t)))].slice(0, 32); return toks.length === 0 ? null : toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '); };
const matchesScopePrefix = (noteScope: string, scopePath: string): boolean => { const norm = scopePath.replace(/\/+$/, ''); return norm === '' || (scopePath.endsWith('/') ? noteScope.startsWith(scopePath) : noteScope === norm || noteScope.startsWith(`${norm}/`)); };
export const canonWs = (ws: string): string => {
  if (!ws) return ws;
  try { return realpathSync(ws); } catch { for (let cur = resolve(ws), tail: string[] = [], p = dirname(cur); p !== cur; cur = p, p = dirname(cur)) { tail.unshift(basename(cur)); try { return join(realpathSync(p), ...tail); } catch { /* keep walking */ } } return ws; }
};
const wsMatch = (ws: string): readonly string[] => { const c = canonWs(ws); return c === ws ? [ws] : [c, ws]; };
const mapRunRow = (r: Row): RunRecord => ({ runId: String(r.run_id), workspaceRoot: String(r.workspace_root), ownerSessionId: String(r.owner_session_id), ownerPid: Number(r.owner_pid), leaseExpiresAt: Number(r.lease_expires_at), activeUnitId: optStr(r.active_unit_id), tier: Number(r.tier) as RunTier, state: String(r.state) as RunState, outcome: optStr(r.outcome) as RunOutcome, originalObjective: String(r.original_objective), currentObjective: String(r.current_objective), objectiveRevision: Number(r.objective_revision), baseCommitSha: String(r.base_commit_sha), activeCheckpointRef: optStr(r.active_checkpoint_ref), pendingIntegrationTreeSha: optStr(r.pending_integration_tree_sha), workspaceTreeEpoch: Number(r.workspace_tree_epoch), ultracodeClarified: Number(r.ultracode_clarified) !== 0, unitsDoneSinceAssess: Number(r.units_done_since_assess), remediationRounds: Number(r.remediation_rounds), lastAssessWorkflowId: optStr(r.last_assess_workflow_id), lastAssessEpoch: Number(r.last_assess_epoch), lastAssessVerdict: optStr(r.last_assess_verdict) as AssessVerdict | null, maxBudgetUsd: optNum(r.max_budget_usd), spentUsd: Number(r.spent_usd), spentTokens: Number(r.spent_tokens), maxHours: optNum(r.max_hours), startedAt: Number(r.started_at), updatedAt: Number(r.updated_at) });
const mapReqRow = (r: Row): RequirementRecord => ({ reqId: String(r.req_id), kind: String(r.kind) as ReqKind, status: String(r.status) as ReqStatus, statement: String(r.statement), revisionIntroduced: Number(r.revision_introduced), forbiddenGlobs: parseArr(r.forbidden_globs_json) });
const mapUnitRow = (r: Row): WorkUnitRecord => ({ unitId: String(r.unit_id), parentId: optStr(r.parent_id), kind: String(r.kind) as UnitKind, seq: Number(r.seq), wave: Number(r.wave), isSketch: Number(r.is_sketch) !== 0, title: String(r.title), reqIds: parseArr(r.req_ids_json), dependsOn: parseArr(r.depends_on_json), allowedWriteGlobs: parseArr(r.allowed_write_globs_json), retryRung: Number(r.retry_rung), status: String(r.status) as UnitStatus, commitSha: optStr(r.commit_sha), lastFailureSig: optStr(r.last_failure_sig) });
const mapOracleRow = (r: Row): OracleRecord => ({ oracleId: String(r.oracle_id), reqIds: parseArr(r.req_ids_json), kind: String(r.kind) as OracleKind, argv: parseArr(r.argv_json), proofStatus: String(r.proof_status) as OracleProofStatus, dirtyEpoch: Number(r.dirty_epoch), provenEpoch: optNum(r.proven_epoch), lastExitCode: optNum(r.last_exit_code) });
const mapNoteRow = (r: Row): LedgerNote => ({ noteId: String(r.note_id), kind: String(r.kind) as LedgerNoteKind, scopePath: String(r.scope_path), title: String(r.title), summary: String(r.summary), ceiling: optStr(r.ceiling), dueAt: optNum(r.due_at), maxFileLoc: optNum(r.max_file_loc), upgradePlan: optStr(r.upgrade_plan), status: String(r.status) as LedgerNote['status'] });
export class SqliteStateStore implements StateStorePort {
  readonly dbPath: string; readonly #db: DatabaseSync; readonly #isPidAlive: (pid: number) => boolean; readonly #now: () => number; readonly #readOnly: boolean; readonly #workspaces: Set<string>; readonly #owners = new Map<string, string>(); #byOwner = false; #sentinel: SentinelTriple; #inTx = false; #lastRekey: RekeyResult | null = null;
  private constructor(db: DatabaseSync, dbPath: string, isPidAlive: (pid: number) => boolean, now: () => number, readOnly = false, workspaceRoot?: string) {
    this.#db = db; this.dbPath = dbPath; this.#isPidAlive = isPidAlive; this.#now = now; this.#readOnly = readOnly;
    this.#workspaces = new Set(workspaceRoot ? this.#expandWs(workspaceRoot) : []); this.#assertSchemaInventory(); this.#sentinel = this.#captureSentinel();
  }
  static open(options: SqliteStateStoreOptions): SqliteStateStore {
    let dbPath = options.dbPath, dir: string | null = null;
    if (!dbPath) {
      if (!options.gitCommonDir) throw new Error('SqliteStateStore.open requires dbPath or gitCommonDir');
      ({ dbPath, dir } = resolveExternalDbPath(options.gitCommonDir, options.dshHome));
    } else if (dbPath !== ':memory:') dir = dirname(dbPath);
    const file = dbPath, pidAlive = options.isPidAlive ?? isPidAlive, clock = options.now ?? (() => Date.now());
    const launch = (db: DatabaseSync, readOnly: boolean, setup: () => void): SqliteStateStore => { try { setup(); return new SqliteStateStore(db, file, pidAlive, clock, readOnly, options.workspaceRoot); } catch (err) { db.close(); throw err; } };
    if (options.readOnly) {
      const db = new DatabaseSync(file, { readOnly: true });
      return launch(db, true, () => { db.exec('PRAGMA busy_timeout = 5000;'); assertSchemaCurrent(db); db.exec('BEGIN;'); });
    }
    if (dir !== null) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
    const db = new DatabaseSync(file);
    if (options.migrate === false) return launch(db, false, () => { db.exec('PRAGMA busy_timeout = 5000;'); assertSchemaCurrent(db); });
    return launch(db, false, () => { runSqliteMigrations(db, { dbPath: file }); if (dir !== null) { chmodSync(dir, 0o700); chmodSync(file, 0o600); } });
  }
  #expandWsSet(seeds: Iterable<string>): string[] { const ks = new Set(seeds), cs = new Set([...ks].map(canonWs)); if (ks.size > 0) for (const r of this.#db.prepare('SELECT DISTINCT workspace_root FROM runs UNION SELECT DISTINCT workspace_root FROM ledger_notes').all() as { workspace_root?: unknown }[]) { const rw = String(r.workspace_root ?? ''); if (rw && cs.has(canonWs(rw))) ks.add(rw); } return [...ks].sort(); }
  #expandWs(ws: string): string[] { return this.#expandWsSet(wsMatch(ws)); }
  #trackWs(ws: string): void { if (!ws) return; for (const k of wsMatch(ws)) if (!this.#workspaces.has(k)) this.#workspaces.add(k); }
  #markOwner(runId: string, sessionId: string): void { this.#owners.set(runId, sessionId); const s = liveRunOwners.get(runId) ?? new Set<string>(); s.add(sessionId); liveRunOwners.set(runId, s); }
  #clearOwner(runId: string): void { const s = this.#owners.get(runId); if (s !== undefined) liveRunOwners.get(runId)?.delete(s); if ((liveRunOwners.get(runId)?.size ?? 0) === 0) liveRunOwners.delete(runId); this.#owners.delete(runId); }
  #assertSchemaInventory(): void { const bad = (this.#db.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('table','trigger','view')").all() as { type: string; name: string }[]).filter((o) => !SCHEMA_V1_OBJECTS.has(`${o.type}:${o.name}`)); if (bad.length > 0) throw new ControlPlaneTamperedError(`SQLite schema inventory mismatch (unexpected ${bad.map((o) => `${o.type}:${o.name}`).join(', ')})`); }
  close(): void { if (this.#readOnly) { try { this.#db.exec('ROLLBACK;'); } catch { /* ignore */ } } for (const id of [...this.#owners.keys()]) this.#clearOwner(id); try { this.#db.close(); } catch { /* already closed */ } }
  addWorkspaceScope(workspaceRoot: string): void { if (!workspaceRoot) return; const ks = wsMatch(workspaceRoot).filter((k) => !this.#workspaces.has(k)); if (ks.length === 0) return; this.verifyBeforeWrite(); for (const k of ks) this.#workspaces.add(k); this.#sentinel = this.#captureSentinel(); }
  /** 显式放弃 Run 所有权（Run 关闭/会话清除）：从哨兵投影中移除，不再把该 Run 的后续变化当作篡改。 */
  releaseRun(runId: string): void { if (this.#owners.has(runId)) { this.#clearOwner(runId); this.#sentinel = this.#captureSentinel(); } }
  get lastRekeyReport(): RekeyResult | null { return this.#lastRekey; }
  /** 该 store 持有的 (runId -> owner session) 能力；未持有返回 null（写者必须失败关闭）。 */
  ownerSessionOf(runId: string): string | null { return this.#owners.get(runId) ?? null; }
  #touchLease(runId: string): void {
    if (this.#readOnly) throw new ReadOnlyStoreWriteError(`run-scoped write to ${runId}`);
    const owner = this.#owners.get(runId), now = this.#now(); if (owner === undefined || Number(this.#db.prepare('UPDATE runs SET lease_expires_at=?,updated_at=? WHERE run_id=? AND owner_session_id=? AND lease_expires_at>?').run(now + 1_800_000, now, runId, owner, now).changes) === 0) { const r = this.#db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId) as Row | undefined; if (!r) throw new Error(`Run not found: ${runId}`); throw new RunLockedError(mapRunRow(r)); }
  }
  #runScopeHash(runId: string): string { const db = this.#db, by = (table: string, order: string): unknown[] => db.prepare(`SELECT * FROM ${table} WHERE run_id=? ORDER BY ${order}`).all(runId); return sha256of({ run: db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId) ?? null, requirements: by('requirements', 'req_id'), work_units: by('work_units', 'unit_id'), oracles: by('oracles', 'oracle_id'), dep_index: by('dep_index', 'source_kind,source_id,repo_path'), events: db.prepare('SELECT seq,run_id,unit_id,kind,event_hash,payload_json,created_at FROM events WHERE run_id=? ORDER BY seq').all(runId) }); }
  #ledgerScopeHash(workspaceRoot: string): string { return sha256of(this.#db.prepare('SELECT * FROM ledger_notes WHERE workspace_root=? ORDER BY note_id').all(workspaceRoot)); }
  #captureSentinel(): SentinelTriple {
    const owned = [...this.#owners.keys()], byOwner = this.#byOwner || owned.length > 0, runHashes: Record<string, string> = {}, ledgerHashes: Record<string, string> = {};
    // 已覆盖：关键表全行、events.created_at、sqlite_sequence+MAX(seq)、ledger_notes_fts 行数对账、trigger/view 名称。未覆盖（刻意）：schema DDL 原文。
    const seqRow = this.#db.prepare("SELECT (SELECT seq FROM sqlite_sequence WHERE name='events') AS seq, (SELECT MAX(seq) FROM events) AS m").get() as { seq?: unknown; m?: unknown } | undefined, sqliteSequence = Number(seqRow?.seq ?? 0), eventSeqSkew = sqliteSequence - Number(seqRow?.m ?? 0);
    const ftsRow = this.#db.prepare("SELECT (SELECT COUNT(*) FROM ledger_notes_fts_docsize) AS f,(SELECT COUNT(*) FROM ledger_notes) AS n").get() as { f?: unknown; n?: unknown } | undefined, ftsSkew = Number(ftsRow?.f ?? 0) - Number(ftsRow?.n ?? 0), auxSha256 = sha256of(this.#db.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('trigger','view') ORDER BY type,name").all()); if (ftsSkew !== 0) throw new ControlPlaneTamperedError(`FTS5 ledger index/row-count skew ${ftsSkew}`);
    let critical: unknown;
    if (byOwner) {
      for (const runId of owned) runHashes[runId] = this.#runScopeHash(runId);
      // 账本作用域只取「本 store 持有 Run 的 workspace」：addWorkspaceScope 不再把兄弟工作树的合法 record_debt 拉进投影。
      const scopeWs = owned.length > 0 ? (this.#db.prepare(`SELECT DISTINCT workspace_root FROM runs WHERE run_id IN (${owned.map(() => '?').join(',')}) ORDER BY workspace_root`).all(...owned) as { workspace_root?: unknown }[]).map((r) => String(r.workspace_root ?? '')).filter((w) => w.length > 0) : [...this.#workspaces].sort();
      for (const workspaceRoot of scopeWs) ledgerHashes[workspaceRoot] = this.#ledgerScopeHash(workspaceRoot);
      critical = { runHashes, ledgerHashes, eventSeqSkew, auxSha256 };
    } else {
      const ws = this.#expandWsSet(this.#workspaces), sc = ws.length > 0, ph = ws.map(() => '?').join(','), rs = `WHERE run_id IN (SELECT run_id FROM runs WHERE workspace_root IN (${ph}))`, q = (sql: string): unknown[] => (sc ? this.#db.prepare(sql).all(...ws) : this.#db.prepare(sql).all());
      critical = { runs: q(`SELECT * FROM runs${sc ? ` WHERE workspace_root IN (${ph})` : ''} ORDER BY run_id`), requirements: q(`SELECT * FROM requirements${sc ? ` ${rs}` : ''} ORDER BY req_id`), work_units: q(`SELECT * FROM work_units${sc ? ` ${rs}` : ''} ORDER BY unit_id`), oracles: q(`SELECT * FROM oracles${sc ? ` ${rs}` : ''} ORDER BY oracle_id`), dep_index: q(`SELECT * FROM dep_index${sc ? ` ${rs}` : ''} ORDER BY source_kind,source_id,repo_path`), ledger_notes: q(`SELECT * FROM ledger_notes${sc ? ` WHERE workspace_root IN (${ph})` : ''} ORDER BY note_id`), events: q(sc ? `SELECT seq,run_id,unit_id,kind,event_hash,payload_json,created_at FROM events ${rs} ORDER BY seq` : 'SELECT e.run_id,e.seq,e.event_hash,e.created_at FROM events e INNER JOIN (SELECT run_id,MAX(seq) AS max_seq FROM events GROUP BY run_id) m ON e.run_id=m.run_id AND e.seq=m.max_seq ORDER BY e.run_id'), eventSeqSkew, auxSha256 };
    }
    const ino = this.dbPath === ':memory:' ? 0 : statSync(this.dbPath).ino, dv = this.#db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined;
    return { ino, dataVersion: Number(dv?.data_version ?? 0), criticalTableSha256: sha256of(critical), byOwner, runHashes, ledgerHashes, sqliteSequence, eventSeqSkew, auxSha256 };
  }
  #evalSentinel(): { readonly ok: true; readonly cur: SentinelTriple } | { readonly ok: false; readonly code: 'CONTROL_PLANE_TAMPERED'; readonly detail: string } {
    const fail = (err: unknown) => ({ ok: false as const, code: 'CONTROL_PLANE_TAMPERED' as const, detail: `Unable to inspect state DB: ${err instanceof Error ? err.message : String(err)}` });
    let cur: SentinelTriple; try { cur = this.#captureSentinel(); } catch (err) { return fail(err); }
    // 所有权对账：Run 被别的会话合法接管（租约过期/进程死亡）后不再属于本 store，逐 Run 丢弃其哈希而不是把接管误报为篡改。
    let pruned = false;
    for (const [runId, sessionId] of [...this.#owners]) { const row = this.#db.prepare('SELECT owner_session_id FROM runs WHERE run_id=?').get(runId) as { owner_session_id?: unknown } | undefined; if (row && String(row.owner_session_id) !== sessionId) { this.#clearOwner(runId); pruned = true; } }
    if (pruned) { try { cur = this.#captureSentinel(); } catch (err) { return fail(err); } }
    const ownsProjection = cur.byOwner || this.#sentinel.byOwner, runChanged = Object.entries(cur.runHashes).some(([id, h]) => this.#sentinel.runHashes[id] !== undefined && this.#sentinel.runHashes[id] !== h), ledgerChanged = Object.entries(cur.ledgerHashes).some(([ws, h]) => this.#sentinel.ledgerHashes[ws] !== undefined && this.#sentinel.ledgerHashes[ws] !== h), auxChanged = cur.auxSha256 !== this.#sentinel.auxSha256, shaChanged = (ownsProjection ? runChanged || ledgerChanged || auxChanged || cur.eventSeqSkew !== this.#sentinel.eventSeqSkew : cur.criticalTableSha256 !== this.#sentinel.criticalTableSha256), scopeEmpty = ownsProjection ? Object.keys(cur.ledgerHashes).length === 0 : this.#workspaces.size === 0;
    const diffs: string[] = []; if (cur.ino !== this.#sentinel.ino) diffs.push(`ino ${this.#sentinel.ino}->${cur.ino}`); if (cur.dataVersion !== this.#sentinel.dataVersion && (scopeEmpty || shaChanged)) diffs.push(`data_version ${this.#sentinel.dataVersion}->${cur.dataVersion}`); if (auxChanged) diffs.push('schema trigger/view projection mismatch'); if (shaChanged) diffs.push('criticalTableSha256 mismatch');
    if (diffs.length > 0) return { ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: `Control-plane tamper detected: ${diffs.join(', ')}` };
    if (pruned) this.#sentinel = cur; return { ok: true, cur };
  }
  assertIntegritySentinel(): IntegritySentinelResult { const r = this.#evalSentinel(); return r.ok ? { ok: true } : r; }
  get snapshotPinned(): boolean { return this.#readOnly; }
  verifyBeforeWrite(): void { const r = this.#evalSentinel(); if (!r.ok) throw new ControlPlaneTamperedError(r.detail); }

  #createTx(): StateTx {
    const db = this.#db; const now = this.#now;
    return {
      getRun: (id) => { const r = db.prepare('SELECT * FROM runs WHERE run_id=?').get(id) as Row | undefined; return r ? mapRunRow(r) : null; },
      updateRunState: (id, st, out) => { this.#touchLease(id); db.prepare('UPDATE runs SET state=?,outcome=?,updated_at=? WHERE run_id=?').run(st, out, now(), id); },
      bumpWorkspaceEpoch: (id) => { this.#touchLease(id); if (Number(db.prepare('UPDATE runs SET workspace_tree_epoch=workspace_tree_epoch+1,updated_at=? WHERE run_id=?').run(now(), id).changes) === 0) throw new Error(`Run not found: ${id}`); return Number((db.prepare('SELECT workspace_tree_epoch FROM runs WHERE run_id=?').get(id) as { workspace_tree_epoch: number }).workspace_tree_epoch); },
      listRequirements: (id) => (db.prepare('SELECT * FROM requirements WHERE run_id=? ORDER BY req_id').all(id) as Row[]).map(mapReqRow),
      listUnits: (id) => (db.prepare('SELECT * FROM work_units WHERE run_id=? ORDER BY wave ASC,seq ASC,unit_id ASC').all(id) as Row[]).map(mapUnitRow),
      listOracles: (id) => (db.prepare('SELECT * FROM oracles WHERE run_id=? ORDER BY oracle_id').all(id) as Row[]).map(mapOracleRow),
      appendEvent: (runId, kind, payloadJson, unitId = null) => {
        this.#touchLease(runId);
        const prev = db.prepare('SELECT event_hash FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId) as { event_hash?: string } | undefined, hash = computeEventHash(prev?.event_hash ?? GENESIS_HASH, kind, payloadJson);
        db.prepare('INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES (?,?,?,?,?,?)').run(runId, unitId, kind, hash, payloadJson, now());
        return hash;
      },
    };
  }
  runInShortTx<T>(fn: (tx: StateTx) => T): T {
    if (this.#inTx) throw new Error('Nested runInShortTx is not permitted');
    if (this.#readOnly) {
      this.verifyBeforeWrite(); this.#inTx = true;
      try { const res = fn(this.#createTx()); if (isThenable(res)) { Promise.resolve(res).then(undefined, () => undefined); throw new Error('runInShortTx callback must be synchronous; Promises/thenables are forbidden'); } return res; } finally { this.#inTx = false; }
    }
    this.#db.exec('BEGIN IMMEDIATE;');
    this.#inTx = true;
    try {
      const pre = this.#evalSentinel(); if (!pre.ok) throw new ControlPlaneTamperedError(pre.detail);
      const result = fn(this.#createTx());
      if (isThenable(result)) { Promise.resolve(result).then(undefined, () => undefined); throw new Error('runInShortTx callback must be synchronous; Promises/thenables are forbidden'); }
      const nextSentinel = this.#captureSentinel();
      if (nextSentinel.ino !== pre.cur.ino || nextSentinel.dataVersion !== pre.cur.dataVersion) throw new ControlPlaneTamperedError('Control-plane changed during transaction');
      this.#db.exec('COMMIT;'); this.#sentinel = nextSentinel;
      return result;
    } catch (err) {
      try { this.#db.exec('ROLLBACK;'); } catch { /* already rolled back */ }
      throw err;
    } finally { this.#inTx = false; }
  }
  getActiveRun(workspaceRoot: string): RunRecord | null {
    if (!this.#inTx) this.verifyBeforeWrite();
    const ks = this.#expandWs(workspaceRoot), row = this.#db.prepare(`SELECT * FROM runs WHERE workspace_root IN (${ks.map(() => '?').join(',')}) AND state!='IDLE' ORDER BY updated_at DESC LIMIT 1`).get(...ks) as Row | undefined; return row ? mapRunRow(row) : null;
  }
  /** Demo #64：`git worktree move` 后旧 workspace_root 消失——仅当旧根 (a) 磁盘不存在 (b) 不在 worktree list (c) 经保留 admin 目录+gitdir 回指解析到同一 git common-dir 时重键到当前规范路径；绝不合并存活兄弟工作树；git 出错失败安全回退精确/canonWs 匹配。 */
  async bridgeMovedWorktreeRun(workspaceRoot: string): Promise<RunRecord | null> {
    const direct = this.getActiveRun(workspaceRoot); if (direct) return direct;
    const gone = (this.#db.prepare("SELECT DISTINCT workspace_root FROM runs WHERE state!='IDLE'").all() as { workspace_root?: unknown }[]).map((r) => String(r.workspace_root ?? '')).filter((w) => w && !existsSync(w)).slice(0, 32);
    const ws = canonWs(workspaceRoot); if (gone.length === 0) return null;
    try {
      const { execHardenedGit } = await import('./git-workspace.js');
      const [wl, cd] = await Promise.all([execHardenedGit(ws, ['worktree', 'list', '--porcelain'], { timeoutMs: 3_000 }), execHardenedGit(ws, ['rev-parse', '--git-common-dir'], { timeoutMs: 3_000 })]);
      if (wl.exitCode !== 0 || cd.exitCode !== 0) return null;
      const live = new Set(wl.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => canonWs(l.slice(9)))), common = canonWs(resolve(ws, cd.stdout.trim()));
      for (const old of gone) {
        if (live.has(canonWs(old))) continue;
        const admin = join(common, 'worktrees', basename(old)); let back = ''; try { back = readFileSync(join(admin, 'gitdir'), 'utf8').trim(); } catch { continue; }
        if (canonWs(dirname(back)) !== ws) continue;
        const ac = await execHardenedGit(ws, ['--git-dir', admin, 'rev-parse', '--git-common-dir'], { timeoutMs: 3_000 });
        if (ac.exitCode !== 0 || canonWs(resolve(ws, ac.stdout.trim())) !== common) continue;
        if (this.#readOnly) throw new ReadOnlyStoreWriteError(`rekey moved worktree ${old} -> ${ws}`);
        this.#lastRekey = this.#rekeyWs(old, ws); this.addWorkspaceScope(ws);
        return this.getActiveRun(ws);
      }
    } catch (err) { if (err instanceof ReadOnlyStoreWriteError) throw err; /* fail-safe: keep existing exact/canonWs matching */ }
    return null;
  }
  #rekeyWs(fromWs: string, toWs: string): RekeyResult { return this.runInShortTx(() => { const now = this.#now(), rows = this.#db.prepare('SELECT run_id,owner_session_id,owner_pid,lease_expires_at FROM runs WHERE workspace_root=?').all(fromWs) as Row[], refused = rows.filter((r) => this.#owners.get(String(r.run_id)) !== String(r.owner_session_id) && Number(r.lease_expires_at) > now && ((liveRunOwners.get(String(r.run_id))?.has(String(r.owner_session_id)) ?? false) || (Number(r.owner_pid) !== process.pid && this.#isPidAlive(Number(r.owner_pid))))).map((r) => ({ runId: String(r.run_id), ownerSessionId: String(r.owner_session_id), ownerPid: Number(r.owner_pid) })); if (refused.length > 0 || this.#db.prepare("SELECT 1 FROM runs WHERE workspace_root=? AND state!='IDLE' LIMIT 1").get(toWs)) return { rekeyed: [], refused }; this.#db.prepare('UPDATE runs SET workspace_root=? WHERE workspace_root=?').run(toWs, fromWs); this.#db.prepare('UPDATE ledger_notes SET workspace_root=? WHERE workspace_root=?').run(toWs, fromWs); return { rekeyed: rows.map((r) => String(r.run_id)), refused: [] }; }); }
  listRuns(activeOnly = false): readonly RunRecord[] { if (!this.#inTx) this.verifyBeforeWrite(); return (this.#db.prepare(`SELECT * FROM runs${activeOnly ? " WHERE state!='IDLE'" : ''} ORDER BY updated_at DESC`).all() as Row[]).map(mapRunRow); }
  #assertLeaseFree(run: RunRecord, sessionId: string, isPidAlive?: (pid: number) => boolean): void { if (run.state !== 'IDLE' && run.ownerSessionId !== sessionId && run.leaseExpiresAt > this.#now() && (isPidAlive ?? this.#isPidAlive)(run.ownerPid)) throw new RunLockedError(run); }
  #claimLease(runId: string, sessionId: string, pid: number, leaseMs: number, checkWs: boolean, requireActive: boolean, isPidAlive?: (pid: number) => boolean): RunRecord {
    const run = this.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      if (requireActive && run.state === 'IDLE') throw new Error(`Cannot takeover IDLE run: ${runId}`);
      if (checkWs) { const active = this.getActiveRun(run.workspaceRoot); if (active) this.#assertLeaseFree(active, sessionId, isPidAlive); }
      this.#assertLeaseFree(run, sessionId, isPidAlive);
      const now = this.#now();
      this.#db.prepare('UPDATE runs SET owner_session_id=?,owner_pid=?,lease_expires_at=?,updated_at=? WHERE run_id=?').run(sessionId, pid, now + leaseMs, now, runId);
      return tx.getRun(runId)!;
    });
    this.#markOwner(runId, sessionId); this.#byOwner = true; this.#sentinel = this.#captureSentinel();
    return run;
  }
  createRun(input: CreateRunInput): RunRecord {
    const run = this.runInShortTx((tx) => {
      const ws = canonWs(input.workspaceRoot), existing = this.getActiveRun(ws);
      if (existing) {
        this.#assertLeaseFree(existing, input.ownerSessionId, input.isPidAlive);
        throw new Error(`Active run ${existing.runId} (${existing.state}) already exists for ${input.workspaceRoot}; run /berry resume to take it over, or /berry abort to clear it`);
      }
      const now = this.#now();
      this.#db.prepare('INSERT INTO runs (run_id,workspace_root,owner_session_id,owner_pid,lease_expires_at,tier,state,outcome,original_objective,current_objective,base_commit_sha,max_budget_usd,max_hours,started_at,updated_at) VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?)')
        .run(input.runId, ws, input.ownerSessionId, input.ownerPid, now + input.leaseMs, input.tier, input.state ?? 'SCOPING', input.originalObjective, input.currentObjective ?? input.originalObjective, input.baseCommitSha, input.maxBudgetUsd ?? null, input.maxHours ?? null, now, now);
      this.#trackWs(ws);
      return tx.getRun(input.runId)!;
    });
    this.#markOwner(input.runId, input.ownerSessionId); this.#byOwner = true; this.#sentinel = this.#captureSentinel();
    return run;
  }
  acquireRunLease(runId: string, sessionId: string, pid: number, leaseMs: number, isPidAlive?: (pid: number) => boolean): RunRecord { return this.#claimLease(runId, sessionId, pid, leaseMs, true, false, isPidAlive); }
  takeoverRunLease(runId: string, sessionId: string, pid: number, leaseMs: number, isPidAlive?: (pid: number) => boolean): RunRecord { return this.#claimLease(runId, sessionId, pid, leaseMs, false, true, isPidAlive); }
  reconcileAmendment(input: AmendmentReconcileInput): AmendmentReconcileResult {
    return this.runInShortTx((tx) => {
      this.#touchLease(input.runId);
      const run = tx.getRun(input.runId);
      if (!run) throw new Error(`Run not found: ${input.runId}`);
      const now = this.#now();
      const objectiveRevision = run.objectiveRevision + 1;
      this.#db.prepare('UPDATE runs SET objective_revision=?,current_objective=?,remediation_rounds=0,updated_at=? WHERE run_id=?').run(objectiveRevision, input.newObjective, now, input.runId);
      const retiredReqIds: string[] = [], supStmt = this.#db.prepare("UPDATE requirements SET status='superseded' WHERE run_id=? AND req_id=? AND status!='superseded'");
      for (const reqId of input.supersededReqIds) if (Number(supStmt.run(input.runId, reqId).changes) > 0) retiredReqIds.push(reqId);
      const addStmt = this.#db.prepare("INSERT INTO requirements (req_id,run_id,kind,statement,revision_introduced,forbidden_globs_json,status,superseded_by,created_at) VALUES (?,?,?,?,?,?,'active',NULL,?)");
      for (const req of input.addedReqs) addStmt.run(req.reqId, input.runId, req.kind, req.statement, objectiveRevision, JSON.stringify(req.forbiddenGlobs ?? []), now);
      const retiredUnitIds: string[] = [], unitStmt = this.#db.prepare("UPDATE work_units SET status='retired',updated_at=? WHERE run_id=? AND unit_id=? AND status!='retired'");
      for (const unitId of input.impactedUnitIds) if (Number(unitStmt.run(now, input.runId, unitId).changes) > 0) retiredUnitIds.push(unitId);
      // W103：活跃单元被修订退役后必须清空 active_unit_id，防止后续 submit 复用已退役单元。
      if (run.activeUnitId !== null && retiredUnitIds.includes(run.activeUnitId)) this.#db.prepare('UPDATE runs SET active_unit_id=NULL WHERE run_id=?').run(input.runId);
      const activeReqIds = new Set(tx.listRequirements(input.runId).filter((r) => r.status === 'active').map((r) => r.reqId));
      const retiredOracleIds: string[] = []; let deletedDepIndexCount = 0;
      const oracleStmt = this.#db.prepare("UPDATE oracles SET proof_status='retired',updated_at=? WHERE run_id=? AND oracle_id=?");
      const depStmt = this.#db.prepare("DELETE FROM dep_index WHERE run_id=? AND source_kind='oracle' AND source_id=?");
      for (const o of tx.listOracles(input.runId)) {
        if (o.proofStatus === 'retired' || o.reqIds.length === 0 || !o.reqIds.every((id) => !activeReqIds.has(id))) continue;
        oracleStmt.run(now, input.runId, o.oracleId);
        retiredOracleIds.push(o.oracleId);
        deletedDepIndexCount += Number(depStmt.run(input.runId, o.oracleId).changes);
      }
      tx.appendEvent(input.runId, 'amendment', JSON.stringify({ objectiveRevision, newObjective: input.newObjective, retiredReqIds, addedReqIds: input.addedReqs.map((r) => r.reqId), retiredUnitIds, retiredOracleIds, deletedDepIndexCount }));
      return { objectiveRevision, retiredReqIds, retiredUnitIds, retiredOracleIds, deletedDepIndexCount };
    });
  }
  invalidateOraclesByPaths(runId: string, changedPaths: readonly string[]): readonly string[] {
    const uniquePaths = [...new Set(changedPaths.filter((p) => p.length > 0))];
    if (uniquePaths.length === 0) return [];
    return this.runInShortTx((tx) => {
      this.#touchLease(runId); const epoch = tx.bumpWorkspaceEpoch(runId), now = this.#now();
      const lookup = this.#db.prepare("SELECT DISTINCT d.source_id FROM dep_index d INNER JOIN oracles o ON o.oracle_id=d.source_id AND o.run_id=d.run_id WHERE d.run_id=? AND d.source_kind='oracle' AND o.proof_status!='retired' AND d.repo_path=?");
      const affected = new Set<string>();
      for (const p of uniquePaths) for (const row of lookup.all(runId, p) as { source_id: string }[]) affected.add(row.source_id);
      const ids = [...affected].sort(), upd = this.#db.prepare("UPDATE oracles SET dirty_epoch=?,proof_status='stale_by_ripple',updated_at=? WHERE run_id=? AND oracle_id=? AND proof_status!='retired'");
      for (const id of ids) upd.run(epoch, now, runId, id);
      return ids;
    });
  }
  searchLedgerNotes(query: string, scopePath?: string, limitBytes = 2048, workspaceRoot?: string): readonly LedgerNote[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    const safeQuery = limitBytes > 0 ? sanitizeFtsQuery(query) : null;
    if (!safeQuery) return [];
    const ks = workspaceRoot !== undefined ? this.#expandWs(workspaceRoot) : null;
    const sql = `SELECT n.* FROM ledger_notes_fts f INNER JOIN ledger_notes n ON n.rowid=f.rowid WHERE ledger_notes_fts MATCH ?${ks ? ` AND n.workspace_root IN (${ks.map(() => '?').join(',')})` : ''} ORDER BY bm25(ledger_notes_fts),n.updated_at DESC,n.note_id ASC`;
    const rows = (ks ? this.#db.prepare(sql).all(safeQuery, ...ks) : this.#db.prepare(sql).all(safeQuery)) as Row[];
    const out: LedgerNote[] = []; let used = 0;
    for (const row of rows) {
      const note = mapNoteRow(row);
      if (scopePath && !matchesScopePrefix(note.scopePath, scopePath)) continue;
      const size = Buffer.byteLength(JSON.stringify(note), 'utf8');
      if (used + size > limitBytes) break;
      out.push(note);
      used += size;
    }
    return out;
  }
  upsertRequirements(runId: string, reqs: readonly UpsertRequirementInput[]): void { this.runInShortTx(() => { this.#touchLease(runId); const now = this.#now(); const s = this.#db.prepare(buildUpsertSql('requirements', 'req_id', REQ_COLS, ['run_id', 'created_at'], 'requirements.run_id=excluded.run_id')); for (const r of reqs) if (Number(s.run(r.reqId, runId, r.kind, r.statement, r.revisionIntroduced, JSON.stringify(r.forbiddenGlobs ?? []), r.status, r.supersededBy ?? null, now).changes) === 0) throw new Error(`Requirement ${r.reqId} belongs to another run`); }); }
  upsertUnits(runId: string, units: readonly UpsertUnitInput[]): void { this.runInShortTx(() => { this.#touchLease(runId); const now = this.#now(); const s = this.#db.prepare(buildUpsertSql('work_units', 'unit_id', UNIT_COLS, ['run_id'], 'work_units.run_id=excluded.run_id')); for (const u of units) if (Number(s.run(u.unitId, runId, u.parentId, u.kind, u.seq, u.wave, u.isSketch ? 1 : 0, u.title, u.scopeSummary ?? '', JSON.stringify(u.reqIds), JSON.stringify(u.dependsOn), JSON.stringify(u.allowedWriteGlobs), u.revisionBound ?? 1, u.retryRung, u.lastFailureSig ?? null, u.lastBlockingCount ?? null, u.status, u.commitSha, now).changes) === 0) throw new Error(`Work unit ${u.unitId} belongs to another run`); }); }
  upsertOracles(runId: string, oracles: readonly UpsertOracleInput[]): void { this.runInShortTx(() => { this.#touchLease(runId); const now = this.#now(); const s = this.#db.prepare(buildUpsertSql('oracles', 'oracle_id', ORACLE_COLS, ['run_id'], 'oracles.run_id=excluded.run_id')); for (const o of oracles) if (Number(s.run(o.oracleId, runId, JSON.stringify(o.reqIds), o.kind, JSON.stringify(o.argv), JSON.stringify(o.lockedTestPaths ?? []), JSON.stringify(o.lockedClosureHashes ?? {}), o.timeoutTier ?? 'fast_30s', o.redReceiptSha ?? null, o.cwd ?? null, o.proofStatus, o.v8DiffCoverage ?? null, o.dirtyEpoch, o.provenEpoch, o.lastExitCode, o.lastSummary ?? null, now).changes) === 0) throw new Error(`Oracle ${o.oracleId} belongs to another run`); }); }
  getOracleMetaMap(runId: string): ReadonlyMap<string, StoredOracleMeta> {
    if (!this.#inTx) this.verifyBeforeWrite();
    const out = new Map<string, StoredOracleMeta>(); for (const r of this.#db.prepare('SELECT * FROM oracles WHERE run_id=?').all(runId) as Row[]) {
      const raw: unknown = JSON.parse(String(r.locked_closure_hashes_json ?? '{}'));
      const lockedClosureHashes: Record<string, string> = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) lockedClosureHashes[k] = String(v); const cwd = optStr(r.cwd);
      out.set(String(r.oracle_id), { lockedTestPaths: parseArr(r.locked_test_paths_json), lockedClosureHashes, timeoutTier: String(r.timeout_tier) as TimeoutTier, redReceiptSha: optStr(r.red_receipt_sha), ...(cwd ? { cwd } : {}) });
    }
    return out;
  }
  listLedgerNotes(workspaceRoot?: string, kind?: LedgerNoteKind): readonly LedgerNote[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    const ks = workspaceRoot !== undefined ? this.#expandWs(workspaceRoot) : null, conds = [...(ks ? [`workspace_root IN (${ks.map(() => '?').join(',')})`] : []), ...(kind ? ['kind=?'] : [])];
    return (this.#db.prepare(`SELECT * FROM ledger_notes${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} ORDER BY updated_at DESC,note_id ASC`).all(...(ks ?? []), ...(kind ? [kind] : [])) as Row[]).map(mapNoteRow);
  }
  replaceOracleDepIndex(runId: string, oracleId: string, entries: readonly DepIndexEntry[]): void {
    this.runInShortTx(() => {
      this.#touchLease(runId);
      this.#db.prepare("DELETE FROM dep_index WHERE run_id=? AND source_kind='oracle' AND source_id=?").run(runId, oracleId);
      // 依赖行只能挂到本 Run 自己的 oracle 上：跨 Run 的 source_id 不得借此把行楔入别人的 run 视图。
      const s = this.#db.prepare("INSERT OR REPLACE INTO dep_index (source_kind,source_id,run_id,repo_path,file_sha256) SELECT 'oracle',?,?,?,? WHERE EXISTS (SELECT 1 FROM oracles WHERE oracle_id=? AND run_id=?)");
      for (const e of entries) s.run(oracleId, runId, e.repoPath, e.fileSha256, oracleId, runId);
    });
  }
  upsertLedgerNote(workspaceRoot: string, note: LedgerNote): void { this.runInShortTx(() => { const ws = canonWs(workspaceRoot), s = this.#db.prepare(buildUpsertSql('ledger_notes', 'note_id', NOTE_COLS, [], 'ledger_notes.workspace_root=excluded.workspace_root')); if (Number(s.run(note.noteId, ws, note.kind, note.scopePath, note.title, note.summary, note.ceiling ?? null, note.dueAt ?? null, note.maxFileLoc ?? null, note.upgradePlan ?? null, note.status, this.#now()).changes) === 0) throw new Error(`Ledger note ${note.noteId} belongs to another workspace`); this.#trackWs(ws); }); }
  deleteLedgerNote(noteId: string): boolean { return this.runInShortTx(() => { const ks = [...this.#workspaces]; return ks.length > 0 && Number(this.#db.prepare(`DELETE FROM ledger_notes WHERE note_id=? AND workspace_root IN (${ks.map(() => '?').join(',')})`).run(noteId, ...ks).changes) > 0; }); }
  listEvents(runId: string): readonly StoredEventRecord[] { if (!this.#inTx) this.verifyBeforeWrite(); return (this.#db.prepare('SELECT * FROM events WHERE run_id=? ORDER BY seq ASC').all(runId) as Row[]).map((r) => ({ seq: Number(r.seq), runId: String(r.run_id), unitId: optStr(r.unit_id), kind: String(r.kind), eventHash: String(r.event_hash), payloadJson: String(r.payload_json), createdAt: Number(r.created_at) })); }
  updateRunFields(runId: string, patch: RunFieldPatch): void {
    const entries = Object.entries(patch).filter(([k, v]) => v !== undefined && PATCH_KEYS.has(k)); if (entries.length === 0) return;
    this.runInShortTx(() => {
      this.#touchLease(runId);
      const sets = entries.map(([k]) => `${toSnake(k)}=?`), vals: SQLInputValue[] = entries.map(([, v]) => (typeof v === 'boolean' ? (v ? 1 : 0) : (v as SQLInputValue)));
      sets.push('updated_at=?'); vals.push(this.#now(), runId);
      if (Number(this.#db.prepare(`UPDATE runs SET ${sets.join(',')} WHERE run_id=?`).run(...vals).changes) === 0) throw new Error(`Run not found: ${runId}`);
    });
  }
}
