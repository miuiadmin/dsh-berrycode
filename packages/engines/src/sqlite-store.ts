/** @berrycode/engines 仓外防篡改 SQLite 状态存储（Layer 1，零 DSH 依赖）；契约见 docs/ARCHITECTURE.md §3.3、§5.1。 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  computeEventHash,
  GENESIS_HASH,
  type AmendmentReconcileInput,
  type AmendmentReconcileResult,
  type IntegritySentinelResult,
  type LedgerNote,
  type LedgerNoteKind,
  type RunRecord,
  type StateStorePort,
  type StateTx,
  type TimeoutTier,
} from '@berrycode/core';
import { isPidAlive, processStartEpoch } from './internal.js';
import {
  addLiveOwner,
  clampLeaseMs,
  createGuardedClock,
  heartbeat,
  isLiveOwner,
  removeLiveOwner,
  isOwnerProcessAlive,
  leaseValid,
  MAX_LEASE_MS,
  RENEW_LEASE_SQL,
  renewLeaseRow,
  type GuardedClock,
} from './sqlite-store-lease.js';
import { runSqliteMigrations, SCHEMA_V1_OBJECTS } from './sqlite-migrations.js';
import {
  adoptCredentialOnHost,
  makeCredentialHost,
  claimAndCredential,
  ownerSessionFrom,
  recoveryPayloadOf,
  rowSnapshotOf,
  releaseHolder,
  type CredentialHost,
} from './sqlite-store-owner-credential.js';
import { anchorPathFor, readStateAnchor, StateAnchorTracker, writeStateAnchor, type AnchorReadResult } from './sqlite-store-anchor.js';
import {
  applyRekey,
  rekeyCandidateRows,
  rekeyPlan,
  rekeyTargetOccupied,
  verifyRunsEventConsistency,
} from './sqlite-store-consistency.js';
export { anchorPathFor, readStateAnchor } from './sqlite-store-anchor.js';
export { observeHandle } from './sqlite-store-forensic-verify.js';
export type { OpenIntegrityAccessors };
export type { ForensicObservation, OpenIntegrityStatus, OpenIntegrityState } from './sqlite-store-forensic.js';
import { inspected, observeForensicIntegrity, type ForensicObservation, type OpenIntegrityAccessors } from './sqlite-store-forensic.js';
import { throwing, toSentinel as projectSentinel } from './sqlite-store-forensic-verify.js';
import { verifyOpenIntegrity } from './sqlite-store-forensic-verify.js';
export { verifyRunsEventConsistency } from './sqlite-store-consistency.js';
import {
  assertSchemaCurrent,
  buildUpsertSql,
  canonWs,
  ControlPlaneTamperedError,
  isThenable,
  mapNoteRow,
  mapOracleRow,
  mapReqRow,
  mapRunRow,
  mapUnitRow,
  matchesScopePrefix,
  NOTE_COLS,
  optStr,
  ORACLE_COLS,
  parseArr,
  PATCH_KEYS,
  ReadOnlyStoreWriteError,
  REQ_COLS,
  resolveExternalDbPath,
  RunLockedError,
  sanitizeFtsQuery,
  buildFtsOrQuery,
  sha256of,
  toSnake,
  UNIT_COLS,
  wsMatch,
  type CreateRunInput,
  type DbRow,
  type DepIndexEntry,
  type RekeyResult,
  type RunFieldPatch,
  type SqliteStateStoreOptions,
  type StoredEventRecord,
  type StoredOracleMeta,
  type UpsertOracleInput,
  type UpsertRequirementInput,
  type UpsertUnitInput,
} from './sqlite-store-codec.js';
import { sourcedNoteFromRow, stampLedgerNoteSource, type LedgerNoteInput, type SourcedLedgerNote } from './sqlite-store-note.js';

export { processStartEpoch } from './internal.js';
export { credentialPathFor, type OwnerCredential } from './sqlite-store-owner-credential.js';
export { createGuardedClock, isOwnerProcessAlive, leaseValid, MAX_LEASE_MS, OWNER_START_SKEW_MS, type GuardedClock } from './sqlite-store-lease.js';
export {
  buildFtsOrQuery,
  canonWs,
  ControlPlaneTamperedError,
  ReadOnlyStoreWriteError,
  resolveExternalDbPath,
  RunLockedError,
  type CreateRunInput,
  type DepIndexEntry,
  type ExternalDbPath,
  type RekeyResult,
  type RunFieldPatch,
  type SqliteStateStoreOptions,
  type StoredEventRecord,
  type StoredOracleMeta,
  type UpsertOracleInput,
  type UpsertRequirementInput,
  type UpsertUnitInput,
} from './sqlite-store-codec.js';

/** 哨兵失败结论（与 `IntegritySentinelResult` 的失败分支同形）。 */
type SentinelFailure = { readonly ok: false; readonly detail: string };

interface SentinelTriple {
  readonly ino: number;
  readonly dataVersion: number;
  readonly criticalTableSha256: string;
  readonly byOwner: boolean;
  readonly runHashes: Readonly<Record<string, string>>;
  readonly ledgerHashes: Readonly<Record<string, string>>;
  readonly sqliteSequence: number;
  readonly eventSeqSkew: number;
  readonly auxSha256: string;
}

export interface SqliteStateStore extends OpenIntegrityAccessors {}
export class SqliteStateStore implements StateStorePort {
  readonly dbPath: string;
  readonly #db: DatabaseSync;
  readonly #isPidAlive: (pid: number) => boolean;
  readonly #now: () => number;
  readonly #clockAnomaly: (() => string | null) | null;
  readonly #processStartEpoch: (pid: number) => number | null;
  /** R5：未注入 `now` 或显式注入身份探针时启用「pid 号被复用」判定；仅注入 `now` 的测试保持 pid-only 契约。 */
  readonly #identityChecks: boolean;
  readonly #readOnly: boolean;
  readonly #workspaces: Set<string>;
  readonly #owners = new Map<string, string>();
  readonly #ownerMeta = new Map<
    string,
    { readonly sessionId: string; readonly ownerPid: number; readonly leaseExpiresAt: number }
  >();
  #byOwner = false;
  /** R15：取证观察所需的开启期事实（锚点读取结果 + 锚点路径）；句柄私有状态不能越类访问。 */
  readonly forensicCtx: { anchorOnDisk: AnchorReadResult; anchorPath: string | null };

  /** R15：取证观察入口（只读，箭头方法自带 this）；外部模块拿到的方法引用可直接调用。 */
  readonly forensicObserve = (): ForensicObservation =>
    observeForensicIntegrity(this.#db, this.forensicCtx.anchorOnDisk, this.forensicCtx.anchorPath);
  /** R14-B：`<state.db>.owner` 凭据的 dbPath（`:memory:` / 只读打开为 null：不读不写）。 */
  readonly #credentialPath: string | null;
  /** R14-B：本 store 的持有者标识（同一进程内多个 store 之间的认领互斥）。 */
  readonly #holderId = `store-${Math.random().toString(36).slice(2)}`;
  #sentinel: SentinelTriple;
  #inTx = false;
  #lastRekey: RekeyResult | null = null;
  /** V2-R3 S1(c): null for `:memory:`; otherwise read before any DB access so it can never be ahead of the DB snapshot. */
  readonly #anchorPath: string | null;
  readonly #anchorOnDisk: AnchorReadResult;
  /** V2-R3 S1(c): per-run digest state; null for `:memory:` and forensic opens. */
  readonly #anchorTracker: StateAnchorTracker | null;

  private constructor(
    db: DatabaseSync,
    dbPath: string,
    pidAlive: (pid: number) => boolean,
    now: () => number,
    readOnly = false,
    workspaceRoot?: string,
    forensic = false,
    anchor: AnchorReadResult = { kind: 'missing' },
    identity: {
      readonly enabled: boolean;
      readonly processStartEpoch: (pid: number) => number | null;
      readonly clockAnomaly: () => string | null;
    } = { enabled: false, processStartEpoch: () => null, clockAnomaly: () => null },
  ) {
    this.#db = db;
    this.dbPath = dbPath;
    this.#isPidAlive = pidAlive;
    this.#now = now;
    this.#processStartEpoch = identity.processStartEpoch;
    this.#clockAnomaly = identity.clockAnomaly;
    this.#identityChecks = identity.enabled;
    this.#readOnly = readOnly;
    this.#workspaces = new Set(workspaceRoot ? this.#expandWs(workspaceRoot) : []);
    this.#anchorPath = dbPath === ':memory:' ? null : anchorPathFor(dbPath);
    this.#credentialPath = this.#anchorPath === null || readOnly ? null : dbPath;
    this.#anchorOnDisk = anchor;
    this.#assertSchemaInventory();
    this.#anchorTracker = this.#anchorPath === null || (readOnly && forensic) ? null : new StateAnchorTracker(this.#db);
    this.forensicCtx = { anchorOnDisk: anchor, anchorPath: this.#anchorPath };
    if (!(readOnly && forensic)) this.#assertOpenIntegrity();
    this.#sentinel = this.#captureSentinel();
    // R14-B：重启后的宿主只认回「本进程写下、未被他人接管、且没有别的 store 还持有」的 Run。
    if (this.#credentialPath !== null) adoptCredentialOnHost(this.#credentialHost());
    // First upgrade (existing DB, no anchor yet) and every writable open: materialise the anchor immediately.
    if (!readOnly) this.#writeAnchor();
    // R15 构造收尾：装 openIntegrity / openIntegrityState，并把取证句柄的哨兵分流成「永不说通过」的取证哨兵。
    verifyOpenIntegrity(this, readOnly && forensic);
  }

  static open(options: SqliteStateStoreOptions): SqliteStateStore {
    const { dbPath, gitCommonDir, dshHome } = options;
    if (!dbPath && !gitCommonDir) throw new Error('SqliteStateStore.open requires dbPath or gitCommonDir');
    const { dbPath: file, dir } = dbPath
      ? { dbPath, dir: dbPath === ':memory:' ? null : dirname(dbPath) }
      : resolveExternalDbPath(gitCommonDir!, dshHome);
    const pidAlive = options.isPidAlive ?? isPidAlive;
    const guarded: GuardedClock | null = options.now ? null : createGuardedClock();
    const clock = options.now ?? guarded!.now;
    // R5：真实时钟（未注入 now）或显式注入身份探针时才比较 owner 进程启动时刻。
    const optionsIdentityEnabled = options.now === undefined || options.processStartEpoch !== undefined;
    const startEpoch = options.processStartEpoch ?? processStartEpoch;
    // V2-R3 S1(c): read the anchor before touching the DB, so a concurrent host commit between the two reads can only
    // make the DB *ahead* of the anchor (allowed), never behind (false tamper).
    const anchor: AnchorReadResult = file !== ':memory:' && existsSync(file) ? readStateAnchor(anchorPathFor(file)) : { kind: 'missing' };
    const launch = (db: DatabaseSync, readOnly: boolean, setup: () => void): SqliteStateStore => {
      try {
        setup();
        return new SqliteStateStore(db, file, pidAlive, clock, readOnly, options.workspaceRoot, options.forensic === true, anchor, {
          enabled: optionsIdentityEnabled,
          processStartEpoch: startEpoch,
          clockAnomaly: guarded ? guarded.anomaly : () => null,
        });
      } catch (err) {
        db.close();
        throw err;
      }
    };
    const readOnly = options.readOnly === true;
    if (!readOnly && dir !== null) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    const db = new DatabaseSync(file, { readOnly });
    return launch(db, readOnly, () => {
      if (readOnly || options.migrate === false) {
        db.exec('PRAGMA busy_timeout = 5000;');
        assertSchemaCurrent(db);
        if (readOnly) db.exec('BEGIN;');
      } else {
        runSqliteMigrations(db, { dbPath: file });
        if (dir !== null) {
          chmodSync(dir, 0o700);
          chmodSync(file, 0o600);
        }
      }
    });
  }

  #expandWsSet(seeds: Iterable<string>): string[] {
    const ks = new Set(seeds);
    const cs = new Set([...ks].map(canonWs));
    if (ks.size > 0) {
      const rows = this.#db
        .prepare('SELECT DISTINCT workspace_root FROM runs UNION SELECT DISTINCT workspace_root FROM ledger_notes')
        .all() as { workspace_root?: unknown }[];
      for (const r of rows) {
        const rw = String(r.workspace_root ?? '');
        if (rw && cs.has(canonWs(rw))) ks.add(rw);
      }
    }
    return [...ks].sort();
  }

  #expandWs(ws: string): string[] {
    return this.#expandWsSet(wsMatch(ws));
  }

  #trackWs(ws: string): void {
    if (!ws) return;
    for (const k of wsMatch(ws)) this.#workspaces.add(k);
  }

  #markOwner(runId: string, sessionId: string, ownerPid = process.pid, leaseExpiresAt = this.#now() + 1_800_000): void {
    this.#owners.set(runId, sessionId);
    this.#ownerMeta.set(runId, { sessionId, ownerPid, leaseExpiresAt });
    addLiveOwner(runId, sessionId);
    if (this.#credentialPath !== null) {
      const at = this.#credentialPath;
      const id = this.#holderId;
      claimAndCredential({
        dbPath: at,
        holderId: id,
        runId,
        sessionId,
        ownerPid,
        leaseExpiresAt,
        startEpoch: (pid) => this.#processStartEpoch(pid),
      });
    }
  }

  #clearOwner(runId: string): void {
    if (this.#owners.get(runId) !== undefined) removeLiveOwner(runId, this.#owners.get(runId)!);
    if (this.#credentialPath !== null) releaseHolder(this.#credentialPath, this.#holderId, runId);
    this.#owners.delete(runId);
    this.#ownerMeta.delete(runId);
  }

  /**
   * V2-R08 / V2-R3 S1: verification only reads, so it runs for read-only opens (CLI status/export) as well.
   * (a)+(b) every run's hash chain and run <-> last-transition consistency; (c) rollback/truncation anchor.
   * Forensic (read-only) opens skip everything so a tampered DB can still be exported for inspection.
   */
  #assertOpenIntegrity(): void {
    const detail = verifyRunsEventConsistency(this.#db);
    if (detail !== null) throw new ControlPlaneTamperedError(detail);
    if (this.#anchorOnDisk.kind === 'corrupt') {
      throw new ControlPlaneTamperedError(`${this.#anchorOnDisk.detail} (${this.#anchorPath})`);
    }
    if (this.#anchorOnDisk.kind === 'ok' && this.#anchorTracker) {
      const anchorDetail = this.#anchorTracker.verify(this.#anchorOnDisk.anchor, this.#runIds());
      if (anchorDetail !== null) throw new ControlPlaneTamperedError(anchorDetail);
    }
  }

  #runIds(): string[] {
    return (this.#db.prepare('SELECT run_id FROM runs').all() as { run_id: string }[]).map((r) => String(r.run_id));
  }

  /** V2-R3 S1(c): folded forward from the DB after every committed write tx (and on close); never for read-only/:memory:. */
  #writeAnchor(): void {
    if (this.#readOnly || this.#anchorPath === null || !this.#anchorTracker) return;
    this.#anchorTracker.sync(this.#db, this.#runIds());
    writeStateAnchor(this.#anchorPath, this.#anchorTracker.toJSON());
  }

  #assertSchemaInventory(): void {
    const objs = this.#db
      .prepare("SELECT type,name FROM sqlite_master WHERE type IN ('table','trigger','view')")
      .all() as { type: string; name: string }[];
    const bad = objs.filter((o) => !SCHEMA_V1_OBJECTS.has(`${o.type}:${o.name}`));
    if (bad.length > 0) {
      const detail = bad.map((o) => `${o.type}:${o.name}`).join(', ');
      throw new ControlPlaneTamperedError(`SQLite schema inventory mismatch (unexpected ${detail})`);
    }
  }

  close(): void {
    if (this.#readOnly) {
      try {
        this.#db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
    } else {
      this.#writeAnchorOnClose();
    }
    for (const id of [...this.#owners.keys()]) this.#clearOwner(id);
    try {
      this.#db.close();
    } catch {
      // already closed
    }
  }

  /**
   * Only an untampered store may refresh the anchor on close: a host that already flagged CONTROL_PLANE_TAMPERED in
   * memory must not legitimise the tampered on-disk state by anchoring it. Never throws (close runs in finally blocks).
   */
  #writeAnchorOnClose(): void {
    try {
      this.#assertClean();
      this.#writeAnchor();
    } catch {
      // best effort: the previous anchor stays on disk and is a safe prefix of the DB
    }
  }

  addWorkspaceScope(workspaceRoot: string): void {
    if (!workspaceRoot) return;
    const ks = wsMatch(workspaceRoot).filter((k) => !this.#workspaces.has(k));
    if (ks.length === 0) return;
    this.verifyBeforeWrite();
    for (const k of ks) this.#workspaces.add(k);
    this.#sentinel = this.#captureSentinel();
  }

  /** 显式放弃 Run 所有权（Run 关闭/会话清除）：从哨兵投影中移除，不再把该 Run 的后续变化当作篡改。 */
  releaseRun(runId: string): void {
    if (this.#owners.has(runId)) {
      this.#clearOwner(runId);
      this.#sentinel = this.#captureSentinel();
    }
  }

  get lastRekeyReport(): RekeyResult | null {
    return this.#lastRekey;
  }

  /** 该 store 持有的 (runId -> owner session) 能力；未持有返回 null（写者必须失败关闭）。 */
  ownerSessionOf(runId: string): string | null {
    return this.#owners.get(runId) ?? ownerSessionFrom({
      rowOf: () => this.#credentialHost().rowOf(runId),
      recoveryPayloadOf: () => this.#credentialHost().recoveryPayloadOf(runId),
    });
  }

  /** R14-B：凭据宿主适配（逻辑全部在 `sqlite-store-owner-credential.ts`）。 */
  #credentialHost(): CredentialHost {
    const db = this.#db;
    return makeCredentialHost({
      dbPath: this.#credentialPath ?? this.dbPath,
      holderId: this.#holderId,
      startEpoch: this.#processStartEpoch(process.pid),
      now: () => this.#now(),
      rowOf: (id) => rowSnapshotOf(db, id),
      recoveryPayloadOf: (id) => recoveryPayloadOf(db, id),
      markOwner: (id, sid, pid, lease) => this.#markOwner(id, sid, pid, lease),
      markOwning: () => {
        this.#byOwner = true;
        this.#sentinel = this.#captureSentinel();
      },
    });
  }

  /**
   * R14-A：Run 级写入的续约。谓词是「所有者身份 + 未超出防篡改窗口下界」，而不是「租约尚未过期」——旧谓词
   * `lease_expires_at > now` 让超过租约的长步骤把所有者自己也永久锁死（且生产上原本没有任何续约路径）。失去所有权仍然失败关闭。
   * 刻意不用 `lease_expires_at <= now + MAX_LEASE_MS`：新租约到期时刻恒早于该上界，谓词恒真即退化成无条件覆盖，会让任何
   * 过期租约被静默复活（破坏 W101 F-01）。因此只拒绝「到期时刻早于 now - MAX」的陈旧行。
   */
  #touchLease(runId: string): void {
    if (this.#readOnly) throw new ReadOnlyStoreWriteError(`run-scoped write to ${runId}`);
    const owner = this.#owners.get(runId);
    const pid = this.#ownerMeta.get(runId)?.ownerPid ?? process.pid;
    if (owner !== undefined && renewLeaseRow(this.#db, runId, owner, pid, this.#now()) > 0) return;
    throw this.#lockedOrMissing(runId);
  }

  /** 续约未命中时失败关闭：行不存在报错，否则以当前行拒绝（`RunLockedError`）。 */
  #lockedOrMissing(runId: string): Error {
    const r = this.#db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId) as DbRow | undefined;
    return r ? new RunLockedError(mapRunRow(r)) : new Error(`Run not found: ${runId}`);
  }

  #runScopeHash(runId: string): string {
    const db = this.#db;
    const by = (table: string, order: string): unknown[] =>
      db.prepare(`SELECT * FROM ${table} WHERE run_id=? ORDER BY ${order}`).all(runId);
    return sha256of({
      run: db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId) ?? null,
      requirements: by('requirements', 'req_id'),
      work_units: by('work_units', 'unit_id'),
      oracles: by('oracles', 'oracle_id'),
      dep_index: by('dep_index', 'source_kind,source_id,repo_path'),
      events: db
        .prepare('SELECT seq,run_id,unit_id,kind,event_hash,payload_json,created_at FROM events WHERE run_id=? ORDER BY seq')
        .all(runId),
    });
  }

  #ledgerScopeHash(workspaceRoot: string): string {
    return sha256of(this.#db.prepare('SELECT * FROM ledger_notes WHERE workspace_root=? ORDER BY note_id').all(workspaceRoot));
  }

  #captureGlobalCritical(eventSeqSkew: number, auxSha256: string): unknown {
    const ws = this.#expandWsSet(this.#workspaces);
    const sc = ws.length > 0;
    const ph = ws.map(() => '?').join(',');
    const rs = `WHERE run_id IN (SELECT run_id FROM runs WHERE workspace_root IN (${ph}))`;
    const q = (sql: string): unknown[] => (sc ? this.#db.prepare(sql).all(...ws) : this.#db.prepare(sql).all());
    const eventsSql = sc
      ? `SELECT seq,run_id,unit_id,kind,event_hash,payload_json,created_at FROM events ${rs} ORDER BY seq`
      : 'SELECT e.run_id,e.seq,e.event_hash,e.created_at FROM events e ' +
        'INNER JOIN (SELECT run_id,MAX(seq) AS max_seq FROM events GROUP BY run_id) m ' +
        'ON e.run_id=m.run_id AND e.seq=m.max_seq ORDER BY e.run_id';
    return {
      runs: q(`SELECT * FROM runs${sc ? ` WHERE workspace_root IN (${ph})` : ''} ORDER BY run_id`),
      requirements: q(`SELECT * FROM requirements${sc ? ` ${rs}` : ''} ORDER BY req_id`),
      work_units: q(`SELECT * FROM work_units${sc ? ` ${rs}` : ''} ORDER BY unit_id`),
      oracles: q(`SELECT * FROM oracles${sc ? ` ${rs}` : ''} ORDER BY oracle_id`),
      dep_index: q(`SELECT * FROM dep_index${sc ? ` ${rs}` : ''} ORDER BY source_kind,source_id,repo_path`),
      ledger_notes: q(`SELECT * FROM ledger_notes${sc ? ` WHERE workspace_root IN (${ph})` : ''} ORDER BY note_id`),
      events: q(eventsSql),
      eventSeqSkew,
      auxSha256,
    };
  }

  #captureSentinel(): SentinelTriple {
    const owned = [...this.#owners.keys()];
    const byOwner = this.#byOwner || owned.length > 0;
    const runHashes: Record<string, string> = {};
    const ledgerHashes: Record<string, string> = {};
    // 已覆盖：关键表全行、events.created_at、sqlite_sequence+MAX(seq)、ledger_notes_fts 行数对账、trigger/view 名称。未覆盖（刻意）：schema DDL 原文。
    const seqRow = this.#db
      .prepare("SELECT (SELECT seq FROM sqlite_sequence WHERE name='events') AS seq, (SELECT MAX(seq) FROM events) AS m")
      .get() as { seq?: unknown; m?: unknown } | undefined;
    const sqliteSequence = Number(seqRow?.seq ?? 0);
    const eventSeqSkew = sqliteSequence - Number(seqRow?.m ?? 0);
    const ftsRow = this.#db
      .prepare('SELECT (SELECT COUNT(*) FROM ledger_notes_fts_docsize) AS f,(SELECT COUNT(*) FROM ledger_notes) AS n')
      .get() as { f?: unknown; n?: unknown } | undefined;
    const ftsSkew = Number(ftsRow?.f ?? 0) - Number(ftsRow?.n ?? 0);
    const auxSha256 = sha256of(
      this.#db.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','trigger','view') ORDER BY type,name").all(),
    );
    if (ftsSkew !== 0) {
      throw new ControlPlaneTamperedError(`FTS5 ledger index/row-count skew ${ftsSkew}`);
    }
    let critical: unknown;
    if (byOwner) {
      for (const runId of owned) runHashes[runId] = this.#runScopeHash(runId);
      // 账本作用域只取「本 store 持有 Run 的 workspace」：addWorkspaceScope 不再把兄弟工作树的合法 record_debt 拉进投影。
      const scopeWs =
        owned.length > 0
          ? (
              this.#db
                .prepare(
                  `SELECT DISTINCT workspace_root FROM runs WHERE run_id IN (${owned.map(() => '?').join(',')}) ORDER BY workspace_root`,
                )
                .all(...owned) as { workspace_root?: unknown }[]
            )
              .map((r) => String(r.workspace_root ?? ''))
              .filter((w) => w.length > 0)
          : [...this.#workspaces].sort();
      for (const workspaceRoot of scopeWs) ledgerHashes[workspaceRoot] = this.#ledgerScopeHash(workspaceRoot);
      critical = { runHashes, ledgerHashes, eventSeqSkew, auxSha256 };
    } else {
      critical = this.#captureGlobalCritical(eventSeqSkew, auxSha256);
    }
    const ino = this.dbPath === ':memory:' ? 0 : statSync(this.dbPath).ino;
    const dv = this.#db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined;
    return {
      ino,
      dataVersion: Number(dv?.data_version ?? 0),
      criticalTableSha256: sha256of(critical),
      byOwner,
      runHashes,
      ledgerHashes,
      sqliteSequence,
      eventSeqSkew,
      auxSha256,
    };
  }

  /**
   * V2-R08: the newest recovery event must name the exact (sessionId, ownerPid, leaseExpiresAt) now in `runs`.
   * Events written before `newLeaseExpiresAt` existed do not verify, so the sentinel fails closed for them.
   */
  #hasValidRecoveryEvent(
    runId: string,
    row: { readonly sessionId: string; readonly ownerPid: number; readonly leaseExpiresAt: number; readonly updatedAt: number },
  ): boolean | null {
    const lastRec = this.#db
      .prepare("SELECT payload_json FROM events WHERE run_id=? AND kind='recovery' ORDER BY seq DESC LIMIT 1")
      .get(runId) as { payload_json?: string } | undefined;
    if (!lastRec?.payload_json) return null;
    try {
      const parsed = JSON.parse(lastRec.payload_json) as {
        newOwnerSessionId?: unknown;
        newOwnerPid?: unknown;
        newLeaseExpiresAt?: unknown;
        pausedTakeover?: unknown;
      };
      return parsed.newOwnerSessionId === row.sessionId &&
        parsed.newOwnerPid === row.ownerPid &&
        typeof parsed.newLeaseExpiresAt === 'number' &&
        (row.leaseExpiresAt === parsed.newLeaseExpiresAt ||
          (row.leaseExpiresAt > parsed.newLeaseExpiresAt && row.leaseExpiresAt === row.updatedAt + 1_800_000))
        ? parsed.pausedTakeover === true
        : null;
    } catch {
      return null;
    }
  }

  /** V2-R08：仅当原租约已过期/原进程已死亡或 PAUSED 接管且有合法 recovery 事件时才 prune，防直接改写 owner_session_id 绕过哨兵。 */
  #pruneRecoveredOwners(): boolean {
    let pruned = false;
    for (const [runId, sessionId] of [...this.#owners]) {
      const row = this.#db
        .prepare('SELECT owner_session_id,owner_pid,lease_expires_at,updated_at FROM runs WHERE run_id=?')
        .get(runId) as { owner_session_id?: unknown; owner_pid?: unknown; lease_expires_at?: unknown; updated_at?: unknown } | undefined;
      if (!row || String(row.owner_session_id) === sessionId) continue;
      const prev = this.#ownerMeta.get(runId);
      const stale = prev ? prev.leaseExpiresAt <= this.#now() || !this.#isPidAlive(prev.ownerPid) : false;
      const rec = this.#hasValidRecoveryEvent(runId, {
        sessionId: String(row.owner_session_id),
        ownerPid: Number(row.owner_pid),
        leaseExpiresAt: Number(row.lease_expires_at),
        updatedAt: Number(row.updated_at),
      });
      if (rec !== null && (stale || rec)) {
        this.#clearOwner(runId);
        pruned = true;
      }
    }
    return pruned;
  }

  #collectSentinelDiffs(cur: SentinelTriple): string[] {
    const ownsProjection = cur.byOwner || this.#sentinel.byOwner;
    const runChanged = Object.entries(cur.runHashes).some(
      ([id, h]) => this.#sentinel.runHashes[id] !== undefined && this.#sentinel.runHashes[id] !== h,
    );
    const ledgerChanged = Object.entries(cur.ledgerHashes).some(
      ([ws, h]) => this.#sentinel.ledgerHashes[ws] !== undefined && this.#sentinel.ledgerHashes[ws] !== h,
    );
    const auxChanged = cur.auxSha256 !== this.#sentinel.auxSha256;
    const shaChanged = ownsProjection
      ? runChanged || ledgerChanged || auxChanged || cur.eventSeqSkew !== this.#sentinel.eventSeqSkew
      : cur.criticalTableSha256 !== this.#sentinel.criticalTableSha256;
    const scopeEmpty = ownsProjection ? Object.keys(cur.ledgerHashes).length === 0 : this.#workspaces.size === 0;
    const diffs: string[] = [];
    if (cur.ino !== this.#sentinel.ino) diffs.push(`ino ${this.#sentinel.ino}->${cur.ino}`);
    if (cur.dataVersion !== this.#sentinel.dataVersion && (scopeEmpty || shaChanged)) {
      diffs.push(`data_version ${this.#sentinel.dataVersion}->${cur.dataVersion}`);
    }
    if (auxChanged) diffs.push('schema trigger/view projection mismatch');
    if (shaChanged) diffs.push('criticalTableSha256 mismatch');
    return diffs;
  }
  /**
   * 哨兵结论：无篡改返回当前快照，有篡改（含无法检查）返回 `ok:false` 结论（由调用方决定抛错还是返回）。
   * 所有权轮转前后的快照差异若只在「恢复事件」上，由 `#collectSentinelDiffs` 按既有规则判定。
   */ #evalSentinel(): SentinelTriple | SentinelFailure {
    const pruned = this.#pruneRecoveredOwners();
    const cur = inspected(() => this.#captureSentinel());
    if ('ok' in cur) return cur;
    const diffs = this.#collectSentinelDiffs(cur);
    if (diffs.length > 0) return { ok: false, detail: `Control-plane tamper detected: ${diffs.join(', ')}` };
    if (pruned) this.#sentinel = cur;
    return cur;
  }

  /** 篡改（含无法检查）即抛 `ControlPlaneTamperedError`：写路径与关库重置点用这个入口失败关闭。 */
  #assertClean(): SentinelTriple {
    return throwing(() => this.#evalSentinel() as SentinelTriple);
  }

  /** R15：取证句柄已被 `verifyOpenIntegrity` 换成永不 `ok:true` 的取证哨兵；本方法只服务已核验句柄。 */
  assertIntegritySentinel = (): IntegritySentinelResult => projectSentinel(this.#evalSentinel());

  get snapshotPinned(): boolean {
    return this.#readOnly;
  }

  verifyBeforeWrite = (): void => void this.#assertClean();

  #createTx(): StateTx {
    const db = this.#db;
    const now = this.#now;
    return {
      getRun: (id) => {
        const r = db.prepare('SELECT * FROM runs WHERE run_id=?').get(id) as DbRow | undefined;
        return r ? mapRunRow(r) : null;
      },
      updateRunState: (id, st, out) => {
        this.#touchLease(id);
        db.prepare('UPDATE runs SET state=?,outcome=?,updated_at=? WHERE run_id=?').run(st, out, now(), id);
      },
      bumpWorkspaceEpoch: (id) => {
        this.#touchLease(id);
        const changes = Number(
          db.prepare('UPDATE runs SET workspace_tree_epoch=workspace_tree_epoch+1,updated_at=? WHERE run_id=?').run(now(), id)
            .changes,
        );
        if (changes === 0) throw new Error(`Run not found: ${id}`);
        const row = db.prepare('SELECT workspace_tree_epoch FROM runs WHERE run_id=?').get(id) as {
          workspace_tree_epoch: number;
        };
        return Number(row.workspace_tree_epoch);
      },
      listRequirements: (id) =>
        (db.prepare('SELECT * FROM requirements WHERE run_id=? ORDER BY req_id').all(id) as DbRow[]).map(mapReqRow),
      listUnits: (id) =>
        (db.prepare('SELECT * FROM work_units WHERE run_id=? ORDER BY wave ASC,seq ASC,unit_id ASC').all(id) as DbRow[]).map(
          mapUnitRow,
        ),
      listOracles: (id) =>
        (db.prepare('SELECT * FROM oracles WHERE run_id=? ORDER BY oracle_id').all(id) as DbRow[]).map(mapOracleRow),
      appendEvent: (runId, kind, payloadJson, unitId = null) => {
        this.#touchLease(runId);
        const prev = db.prepare('SELECT event_hash FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 1').get(runId) as
          | { event_hash?: string }
          | undefined;
        const hash = computeEventHash(prev?.event_hash ?? GENESIS_HASH, kind, payloadJson);
        db.prepare('INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES (?,?,?,?,?,?)').run(
          runId,
          unitId,
          kind,
          hash,
          payloadJson,
          now(),
        );
        return hash;
      },
    };
  }

  runInShortTx<T>(fn: (tx: StateTx) => T): T {
    if (this.#inTx) throw new Error('Nested runInShortTx is not permitted');
    if (!this.#readOnly) this.#db.exec('BEGIN IMMEDIATE;');
    this.#inTx = true;
    try {
      const pre = this.#evalSentinel();
      if ('ok' in pre) throw new ControlPlaneTamperedError(pre.detail);
      const result = fn(this.#createTx());
      if (isThenable(result)) {
        Promise.resolve(result).then(undefined, () => undefined);
        throw new Error('runInShortTx callback must be synchronous; Promises/thenables are forbidden');
      }
      if (this.#readOnly) return result;
      const nextSentinel = this.#captureSentinel();
      if (nextSentinel.ino !== pre.ino || nextSentinel.dataVersion !== pre.dataVersion) {
        throw new ControlPlaneTamperedError('Control-plane changed during transaction');
      }
      this.#db.exec('COMMIT;');
      this.#sentinel = nextSentinel;
      // After COMMIT only: an anchor written before a failed commit would be ahead of the DB (false tamper on next open).
      this.#writeAnchor();
      return result;
    } catch (err) {
      if (!this.#readOnly) {
        try {
          this.#db.exec('ROLLBACK;');
        } catch {
          // already rolled back
        }
      }
      throw err;
    } finally {
      this.#inTx = false;
    }
  }

  getActiveRun(workspaceRoot: string): RunRecord | null {
    if (!this.#inTx) this.verifyBeforeWrite();
    const ks = this.#expandWs(workspaceRoot);
    const placeholders = ks.map(() => '?').join(',');
    const row = this.#db
      .prepare(`SELECT * FROM runs WHERE workspace_root IN (${placeholders}) AND state!='IDLE' ORDER BY updated_at DESC LIMIT 1`)
      .get(...ks) as DbRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  /** Demo #64：`git worktree move` 后旧 workspace_root 消失——仅当旧根 (a) 磁盘不存在 (b) 不在 worktree list (c) 经保留 admin 目录+gitdir 回指解析到同一 git common-dir 时重键到当前规范路径；绝不合并存活兄弟工作树；git 出错失败安全回退精确/canonWs 匹配。 */
  async bridgeMovedWorktreeRun(workspaceRoot: string): Promise<RunRecord | null> {
    const direct = this.getActiveRun(workspaceRoot);
    if (direct) return direct;
    const rows = this.#db.prepare("SELECT DISTINCT workspace_root FROM runs WHERE state!='IDLE'").all() as {
      workspace_root?: unknown;
    }[];
    const gone = rows
      .map((r) => String(r.workspace_root ?? ''))
      .filter((w) => w && !existsSync(w))
      .slice(0, 32);
    const ws = canonWs(workspaceRoot);
    if (gone.length === 0) return null;
    try {
      const { execHardenedGit } = await import('./git-workspace.js');
      const [wl, cd] = await Promise.all([
        execHardenedGit(ws, ['worktree', 'list', '--porcelain'], { timeoutMs: 3_000 }),
        execHardenedGit(ws, ['rev-parse', '--git-common-dir'], { timeoutMs: 3_000 }),
      ]);
      if (wl.exitCode !== 0 || cd.exitCode !== 0) return null;
      const live = new Set(
        wl.stdout
          .split(/\r?\n/)
          .filter((l) => l.startsWith('worktree '))
          .map((l) => canonWs(l.slice(9))),
      );
      const common = canonWs(resolve(ws, cd.stdout.trim()));
      for (const old of gone) {
        if (live.has(canonWs(old))) continue;
        const admin = join(common, 'worktrees', basename(old));
        let back = '';
        try {
          back = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
        } catch {
          continue;
        }
        if (canonWs(dirname(back)) !== ws) continue;
        const ac = await execHardenedGit(ws, ['--git-dir', admin, 'rev-parse', '--git-common-dir'], { timeoutMs: 3_000 });
        if (ac.exitCode !== 0 || canonWs(resolve(ws, ac.stdout.trim())) !== common) continue;
        if (this.#readOnly) throw new ReadOnlyStoreWriteError(`rekey moved worktree ${old} -> ${ws}`);
        this.#lastRekey = this.#rekeyWs(old, ws);
        this.addWorkspaceScope(ws);
        return this.getActiveRun(ws);
      }
    } catch (err) {
      if (err instanceof ReadOnlyStoreWriteError) throw err;
      // fail-safe: keep existing exact/canonWs matching
    }
    return null;
  }

  #rekeyWs(fromWs: string, toWs: string): RekeyResult {
    return this.runInShortTx(() => {
      const plan = rekeyPlan({
        rows: rekeyCandidateRows(this.#db, fromWs),
        heldBy: (id) => this.#owners.get(id),
        leaseValidOf: (r) => this.#leaseValid(mapRunRow(r as unknown as DbRow)),
        ownerLiveOf: (r) => this.#ownerProcessLive(mapRunRow(r as unknown as DbRow)),
        selfPid: process.pid,
        targetOccupied: rekeyTargetOccupied(this.#db, toWs),
      });
      return plan.refused.length > 0 || plan.rekeyed.length === 0 ? plan : (applyRekey(this.#db, fromWs, toWs), plan);
    });
  }

  listRuns(activeOnly = false): readonly RunRecord[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    const filter = activeOnly ? " WHERE state!='IDLE'" : '';
    return (this.#db.prepare(`SELECT * FROM runs${filter} ORDER BY updated_at DESC`).all() as DbRow[]).map(mapRunRow);
  }

  /** 守护时钟最近一次检测到的墙钟异常（回拨 / 前跳）；注入 `now` 时恒为 null。 */
  get clockAnomaly(): string | null {
    return this.#clockAnomaly ? this.#clockAnomaly() : null;
  }

  /** 当前有效时刻（注入时钟或守护时钟）。 */
  now(): number {
    return this.#now();
  }

  #leaseValid(run: RunRecord, now = this.#now()): boolean {
    return leaseValid(run.leaseExpiresAt, now);
  }

  /**
   * 所有权记录时刻：最近一次指向当前 (session, pid) 的 recovery 事件的 created_at；否则为 createRun 的 started_at。
   * owner 进程不可能在它记录所有权之后才启动，因此该时刻是「pid 号被复用」判定的基准。
   */
  #ownershipRecordedAt(run: RunRecord): number | null {
    const row = this.#db
      .prepare("SELECT created_at,payload_json FROM events WHERE run_id=? AND kind='recovery' ORDER BY seq DESC LIMIT 1")
      .get(run.runId) as { created_at?: unknown; payload_json?: string } | undefined;
    if (row?.payload_json) {
      try {
        const parsed = JSON.parse(row.payload_json) as { newOwnerSessionId?: unknown; newOwnerPid?: unknown };
        if (parsed.newOwnerSessionId === run.ownerSessionId && parsed.newOwnerPid === run.ownerPid) return Number(row.created_at);
      } catch {
        // unparseable payload: fall through to started_at
      }
    }
    return Number.isFinite(run.startedAt) ? run.startedAt : null;
  }

  /**
   * R5 owner 存活 = pid 存活 且（启用身份判定时）该 pid 对应进程的启动时刻不晚于所有权记录时刻 + 容差。
   * 「pid 号被无关进程复用」会被判为已死，不再阻塞接管；启动时刻不可得（无 /proc、ps 不可用）时回退到 pid-only。
   */
  #ownerProcessLive(run: RunRecord): boolean {
    return isOwnerProcessAlive({
      pid: run.ownerPid,
      pidAlive: this.#isPidAlive,
      identityEnabled: this.#identityChecks,
      processStartEpoch: this.#processStartEpoch,
      ownershipRecordedAt: this.#ownershipRecordedAt(run),
    });
  }

  /** 宿主（/berry resume 等）复用的 owner 存活判定；只读、不触碰租约。 */
  isOwnerProcessLive(run: RunRecord): boolean {
    return this.#ownerProcessLive(run);
  }

  /** 租约是否可被他人接管（已过期 / 超出上限 / owner 进程已死或 pid 被复用）。 */
  isLeaseTakeable(run: RunRecord): boolean {
    return run.state === 'IDLE' || !this.#leaseValid(run) || !this.#ownerProcessLive(run);
  }

  #assertLeaseFree(run: RunRecord, sessionId: string, pidAlive?: (pid: number) => boolean): void {
    const alive = pidAlive ? pidAlive(run.ownerPid) : this.#ownerProcessLive(run);
    if (run.state !== 'IDLE' && run.ownerSessionId !== sessionId && this.#leaseValid(run) && alive) {
      throw new RunLockedError(run);
    }
  }

  #claimLease(
    runId: string,
    sessionId: string,
    pid: number,
    leaseMs: number,
    checkWs: boolean,
    requireActive: boolean,
    pidAlive?: (pid: number) => boolean,
  ): RunRecord {
    const run = this.runInShortTx((tx) => {
      const current = tx.getRun(runId);
      if (!current) throw new Error(`Run not found: ${runId}`);
      if (requireActive && current.state === 'IDLE') throw new Error(`Cannot takeover IDLE run: ${runId}`);
      if (checkWs) {
        const active = this.getActiveRun(current.workspaceRoot);
        if (active) this.#assertLeaseFree(active, sessionId, pidAlive);
      }
      this.#assertLeaseFree(current, sessionId, pidAlive);
      const now = this.#now();
      const nextLease = now + leaseMs;
      const prevOwner = current.ownerSessionId;
      const prevPid = current.ownerPid;
      const prevLease = current.leaseExpiresAt;
      this.#db
        .prepare('UPDATE runs SET owner_session_id=?,owner_pid=?,lease_expires_at=?,updated_at=? WHERE run_id=?')
        .run(sessionId, pid, nextLease, now, runId);
      if (prevOwner !== sessionId || prevPid !== pid) {
        const recPayload = JSON.stringify({
          prevOwnerSessionId: prevOwner,
          prevOwnerPid: prevPid,
          prevLeaseExpiresAt: prevLease,
          newOwnerSessionId: sessionId,
          newOwnerPid: pid,
          newLeaseExpiresAt: nextLease,
          ...(requireActive && current.state === 'PAUSED' ? { pausedTakeover: true } : {}),
        });
        const prevEv = this.#db
          .prepare('SELECT event_hash FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 1')
          .get(runId) as { event_hash?: string } | undefined;
        const recHash = computeEventHash(prevEv?.event_hash ?? GENESIS_HASH, 'recovery', recPayload);
        this.#db
          .prepare('INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES (?,NULL,?,?,?,?)')
          .run(runId, 'recovery', recHash, recPayload, now);
      }
      return tx.getRun(runId)!;
    });
    this.#markOwner(runId, sessionId, run.ownerPid, run.leaseExpiresAt);
    this.#byOwner = true;
    this.#sentinel = this.#captureSentinel();
    return run;
  }

  createRun(input: CreateRunInput): RunRecord {
    const run = this.runInShortTx((tx) => {
      const ws = canonWs(input.workspaceRoot);
      const existing = this.getActiveRun(ws);
      if (existing) {
        this.#assertLeaseFree(existing, input.ownerSessionId, input.isPidAlive);
        throw new Error(
          `Active run ${existing.runId} (${existing.state}) already exists for ${input.workspaceRoot}; ` +
            'run /berry resume to take it over, or /berry abort to clear it',
        );
      }
      const now = this.#now();
      this.#db
        .prepare(
          'INSERT INTO runs (run_id,workspace_root,owner_session_id,owner_pid,lease_expires_at,tier,state,outcome,' +
            'original_objective,current_objective,base_commit_sha,max_budget_usd,max_hours,started_at,updated_at) ' +
            'VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?)',
        )
        .run(
          input.runId,
          ws,
          input.ownerSessionId,
          input.ownerPid,
          now + input.leaseMs,
          input.tier,
          input.state ?? 'SCOPING',
          input.originalObjective,
          input.currentObjective ?? input.originalObjective,
          input.baseCommitSha,
          input.maxBudgetUsd ?? null,
          input.maxHours ?? null,
          now,
          now,
        );
      this.#trackWs(ws);
      return tx.getRun(input.runId)!;
    });
    this.#markOwner(input.runId, input.ownerSessionId, run.ownerPid, run.leaseExpiresAt);
    this.#byOwner = true;
    this.#sentinel = this.#captureSentinel();
    return run;
  }

  acquireRunLease(
    runId: string,
    sessionId: string,
    pid: number,
    leaseMs: number,
    pidAlive?: (pid: number) => boolean,
  ): RunRecord {
    return this.#claimLease(runId, sessionId, pid, leaseMs, true, false, pidAlive);
  }

  /**
   * R14-A2：所有者心跳。只有当前 owner（本 store 持有该 Run 的能力，且持久化的 `(owner_session_id, owner_pid)` 与
   * 调用方一致）才能续租，长步骤不必依赖偶发写入即可保持租约新鲜；其他人一律 `RunLockedError` 失败关闭。
   * `leaseMs` 夹到 `[1, MAX_LEASE_MS]`。
   */
  renewRunLease(runId: string, sessionId: string, pid: number, leaseMs: number = MAX_LEASE_MS): RunRecord {
    return this.runInShortTx((tx) => {
      const beat = { runId, sessionId, pid, ms: clampLeaseMs(leaseMs), at: this.#now() };
      if (!heartbeat(this.#db, this.#owners.get(runId) === sessionId, beat)) throw new RunLockedError(tx.getRun(runId)!);
      const renewed = tx.getRun(runId)!;
      this.#markOwner(runId, sessionId, renewed.ownerPid, renewed.leaseExpiresAt);
      return renewed;
    });
  }

  takeoverRunLease(
    runId: string,
    sessionId: string,
    pid: number,
    leaseMs: number,
    pidAlive?: (pid: number) => boolean,
  ): RunRecord {
    return this.#claimLease(runId, sessionId, pid, leaseMs, false, true, pidAlive);
  }

  /** Read only this revision's latest reserved assessment, ignoring other assessment events. */
  getClarificationCheckpoint(runId: string, objectiveRevision: number): { seq: number; payloadJson: string } | null {
    if (!this.#inTx) this.verifyBeforeWrite();
    return (this.#db.prepare(`
      SELECT seq, json_extract(payload_json, '$.payloadJson') AS payloadJson FROM events
      WHERE run_id=? AND kind='assessment' AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.phase')='tiered_clarification' AND json_extract(payload_json, '$.objectiveRevision')=?
        AND json_type(payload_json, '$.payloadJson')='text' END
      ORDER BY seq DESC LIMIT 1
    `).get(runId, objectiveRevision) as { seq: number; payloadJson: string } | undefined) ?? null;
  }

  /** A stale checkpoint is a no-op; lease, integrity and input failures throw. An empty finalRequirements still closes. */
  commitClarificationCheckpoint(input: {
    runId: string;
    objectiveRevision: number;
    expectedSeq: number | null;
    payloadJson: string;
    finalRequirements?: readonly UpsertRequirementInput[];
  }): boolean {
    const { runId, objectiveRevision, expectedSeq, payloadJson, finalRequirements } = input;
    return this.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      if (!run || run.state !== 'SCOPING' || run.objectiveRevision !== objectiveRevision) return false;
      if ((this.getClarificationCheckpoint(runId, objectiveRevision)?.seq ?? null) !== expectedSeq) return false;
      JSON.parse(payloadJson);
      tx.appendEvent(runId, 'assessment', JSON.stringify({ phase: 'tiered_clarification', objectiveRevision, payloadJson }));
      if (finalRequirements) {
        if (finalRequirements.some((req) => req.kind !== 'CLAR' || req.revisionIntroduced !== objectiveRevision)) {
          throw new Error('Clarification requirements must be CLARs introduced in the current objective revision');
        }
        this.#upsertRequirementsInTx(runId, finalRequirements);
        if (run.tier === 3) this.updateRunFields(runId, { ultracodeClarified: true });
      }
      return true;
    });
  }

  reconcileAmendment(input: AmendmentReconcileInput): AmendmentReconcileResult {
    return this.runInShortTx((tx) => {
      this.#touchLease(input.runId);
      const run = tx.getRun(input.runId);
      if (!run) throw new Error(`Run not found: ${input.runId}`);
      const now = this.#now();
      const objectiveRevision = run.objectiveRevision + 1;
      this.#db
        .prepare('UPDATE runs SET objective_revision=?,current_objective=?,remediation_rounds=0,updated_at=? WHERE run_id=?')
        .run(objectiveRevision, input.newObjective, now, input.runId);
      const retiredReqIds: string[] = [];
      const supStmt = this.#db.prepare("UPDATE requirements SET status='superseded' WHERE run_id=? AND req_id=? AND status!='superseded'");
      for (const reqId of input.supersededReqIds) {
        if (Number(supStmt.run(input.runId, reqId).changes) > 0) retiredReqIds.push(reqId);
      }
      const addStmt = this.#db.prepare(
        'INSERT INTO requirements (req_id,run_id,kind,statement,revision_introduced,forbidden_globs_json,status,superseded_by,created_at) ' +
          "VALUES (?,?,?,?,?,?,'active',NULL,?)",
      );
      for (const req of input.addedReqs) {
        addStmt.run(
          req.reqId,
          input.runId,
          req.kind,
          req.statement,
          objectiveRevision,
          JSON.stringify(req.forbiddenGlobs ?? []),
          now,
        );
      }
      const retiredUnitIds: string[] = [];
      const unitStmt = this.#db.prepare("UPDATE work_units SET status='retired',updated_at=? WHERE run_id=? AND unit_id=? AND status!='retired'");
      for (const unitId of input.impactedUnitIds) {
        if (Number(unitStmt.run(now, input.runId, unitId).changes) > 0) retiredUnitIds.push(unitId);
      }
      // W103：活跃单元被修订退役后必须清空 active_unit_id，防止后续 submit 复用已退役单元。
      if (run.activeUnitId !== null && retiredUnitIds.includes(run.activeUnitId)) {
        this.#db.prepare('UPDATE runs SET active_unit_id=NULL WHERE run_id=?').run(input.runId);
      }
      const activeReqIds = new Set(tx.listRequirements(input.runId).filter((r) => r.status === 'active').map((r) => r.reqId));
      const retiredOracleIds: string[] = [];
      let deletedDepIndexCount = 0;
      const oracleStmt = this.#db.prepare("UPDATE oracles SET proof_status='retired',updated_at=? WHERE run_id=? AND oracle_id=?");
      const depStmt = this.#db.prepare("DELETE FROM dep_index WHERE run_id=? AND source_kind='oracle' AND source_id=?");
      for (const o of tx.listOracles(input.runId)) {
        if (o.proofStatus === 'retired' || o.reqIds.length === 0 || !o.reqIds.every((id) => !activeReqIds.has(id))) {
          continue;
        }
        oracleStmt.run(now, input.runId, o.oracleId);
        retiredOracleIds.push(o.oracleId);
        deletedDepIndexCount += Number(depStmt.run(input.runId, o.oracleId).changes);
      }
      tx.appendEvent(
        input.runId,
        'amendment',
        JSON.stringify({
          objectiveRevision,
          newObjective: input.newObjective,
          retiredReqIds,
          addedReqIds: input.addedReqs.map((r) => r.reqId),
          retiredUnitIds,
          retiredOracleIds,
          deletedDepIndexCount,
        }),
      );
      return { objectiveRevision, retiredReqIds, retiredUnitIds, retiredOracleIds, deletedDepIndexCount };
    });
  }

  invalidateOraclesByPaths(runId: string, changedPaths: readonly string[]): readonly string[] {
    const uniquePaths = [...new Set(changedPaths.filter((p) => p.length > 0))];
    if (uniquePaths.length === 0) return [];
    return this.runInShortTx((tx) => {
      this.#touchLease(runId);
      const epoch = tx.bumpWorkspaceEpoch(runId);
      const now = this.#now();
      const lookup = this.#db.prepare(
        'SELECT DISTINCT d.source_id FROM dep_index d INNER JOIN oracles o ON o.oracle_id=d.source_id AND o.run_id=d.run_id ' +
          "WHERE d.run_id=? AND d.source_kind='oracle' AND o.proof_status!='retired' AND d.repo_path=?",
      );
      const affected = new Set<string>();
      for (const p of uniquePaths) {
        for (const row of lookup.all(runId, p) as { source_id: string }[]) affected.add(row.source_id);
      }
      const ids = [...affected].sort();
      const upd = this.#db.prepare(
        "UPDATE oracles SET dirty_epoch=?,proof_status='stale_by_ripple',updated_at=? WHERE run_id=? AND oracle_id=? AND proof_status!='retired'",
      );
      for (const id of ids) upd.run(epoch, now, runId, id);
      return ids;
    });
  }

  searchLedgerNotes(query: string, scopePath?: string, limitBytes = 2048, workspaceRoot?: string): readonly SourcedLedgerNote[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    const safeQuery = limitBytes > 0 ? sanitizeFtsQuery(query) : null;
    if (!safeQuery) return [];
    const ks = workspaceRoot !== undefined ? this.#expandWs(workspaceRoot) : null;
    const wsFilter = ks ? ` AND n.workspace_root IN (${ks.map(() => '?').join(',')})` : '';
    const sql =
      'SELECT n.* FROM ledger_notes_fts f INNER JOIN ledger_notes n ON n.rowid=f.rowid ' +
      `WHERE ledger_notes_fts MATCH ?${wsFilter} ORDER BY bm25(ledger_notes_fts),n.updated_at DESC,n.note_id ASC`;
    const rows = (ks ? this.#db.prepare(sql).all(safeQuery, ...ks) : this.#db.prepare(sql).all(safeQuery)) as DbRow[];
    const out: SourcedLedgerNote[] = [];
    let used = 0;
    for (const row of rows) {
      const note = sourcedNoteFromRow(row);
      if (scopePath && !matchesScopePrefix(note.scopePath, scopePath)) continue;
      const size = Buffer.byteLength(JSON.stringify(note), 'utf8');
      if (used + size > limitBytes) break;
      out.push(note);
      used += size;
    }
    return out;
  }

  /**
   * OR-relevance over ledger_notes_fts (any sanitized token may match), bm25-ordered. Returns noteId → bm25 score
   * (lower = more relevant). Unlike searchLedgerNotes (AND, used by recall/CLI), this is a ranking signal only.
   */
  rankLedgerNotesByRelevance(texts: readonly string[], workspaceRoot?: string, kind?: LedgerNoteKind, limit = 200): Map<string, number> {
    if (!this.#inTx) this.verifyBeforeWrite();
    const orQuery = buildFtsOrQuery(texts);
    const scores = new Map<string, number>();
    if (!orQuery) return scores;
    const ks = workspaceRoot !== undefined ? this.#expandWs(workspaceRoot) : [];
    const wsFilter = ks.length > 0 ? ` AND n.workspace_root IN (${ks.map(() => '?').join(',')})` : '';
    const kindFilter = kind ? ' AND n.kind=?' : '';
    const sql =
      'SELECT n.note_id AS id,bm25(ledger_notes_fts) AS score FROM ledger_notes_fts f INNER JOIN ledger_notes n ON n.rowid=f.rowid ' +
      `WHERE ledger_notes_fts MATCH ?${wsFilter}${kindFilter} ORDER BY score,n.note_id ASC LIMIT ?`;
    const params = [orQuery, ...ks, ...(kind ? [kind] : []), Math.max(1, Math.min(limit, 1000))];
    for (const row of this.#db.prepare(sql).all(...params) as DbRow[]) {
      scores.set(String(row['id']), Number(row['score']));
    }
    return scores;
  }

  upsertRequirements(runId: string, reqs: readonly UpsertRequirementInput[]): void {
    this.runInShortTx(() => {
      this.#touchLease(runId);
      this.#upsertRequirementsInTx(runId, reqs);
    });
  }

  #upsertRequirementsInTx(runId: string, reqs: readonly UpsertRequirementInput[]): void {
    const now = this.#now();
    const s = this.#db.prepare(buildUpsertSql('requirements', 'req_id', REQ_COLS, ['run_id', 'created_at'], 'requirements.run_id=excluded.run_id'));
    for (const r of reqs) {
      const res = s.run(
        r.reqId,
        runId,
        r.kind,
        r.statement,
        r.revisionIntroduced,
        JSON.stringify(r.forbiddenGlobs ?? []),
        r.status,
        r.supersededBy ?? null,
        now,
      );
      if (Number(res.changes) === 0) throw new Error(`Requirement ${r.reqId} belongs to another run`);
    }
  }

  upsertUnits(runId: string, units: readonly UpsertUnitInput[]): void {
    this.runInShortTx(() => {
      this.#touchLease(runId);
      const now = this.#now();
      const baseSql = buildUpsertSql(
        'work_units',
        'unit_id',
        UNIT_COLS,
        ['run_id'],
        'work_units.run_id=excluded.run_id',
      ).replace(
        'sketch_req_ids_json=excluded.sketch_req_ids_json',
        "sketch_req_ids_json=CASE WHEN work_units.sketch_req_ids_json!='[]' AND excluded.sketch_req_ids_json='[]' " +
          'THEN work_units.sketch_req_ids_json ELSE excluded.sketch_req_ids_json END',
      );
      const s = this.#db.prepare(baseSql);
      for (const u of units) {
        const sketchReqs = u.sketchReqIds && u.sketchReqIds.length > 0 ? u.sketchReqIds : u.isSketch ? u.reqIds : [];
        const res = s.run(
          u.unitId,
          runId,
          u.parentId,
          u.kind,
          u.seq,
          u.wave,
          u.isSketch ? 1 : 0,
          JSON.stringify(sketchReqs),
          u.title,
          u.scopeSummary ?? '',
          JSON.stringify(u.reqIds),
          JSON.stringify(u.dependsOn),
          JSON.stringify(u.allowedWriteGlobs),
          u.revisionBound ?? 1,
          u.retryRung,
          u.lastFailureSig ?? null,
          u.lastBlockingCount ?? null,
          u.status,
          u.commitSha,
          now,
        );
        if (Number(res.changes) === 0) throw new Error(`Work unit ${u.unitId} belongs to another run`);
      }
    });
  }

  upsertOracles(runId: string, oracles: readonly UpsertOracleInput[]): void {
    this.runInShortTx(() => {
      this.#touchLease(runId);
      const now = this.#now();
      const s = this.#db.prepare(
        buildUpsertSql('oracles', 'oracle_id', ORACLE_COLS, ['run_id'], 'oracles.run_id=excluded.run_id'),
      );
      for (const o of oracles) {
        const res = s.run(
          o.oracleId,
          runId,
          JSON.stringify(o.reqIds),
          o.kind,
          JSON.stringify(o.argv),
          JSON.stringify(o.lockedTestPaths ?? []),
          JSON.stringify(o.lockedClosureHashes ?? {}),
          o.timeoutTier ?? 'fast_30s',
          o.redReceiptSha ?? null,
          o.cwd ?? null,
          o.baselineFailureSig ?? null,
          o.proofStatus,
          o.v8DiffCoverage ?? null,
          o.dirtyEpoch,
          o.provenEpoch,
          o.lastExitCode,
          o.lastSummary ?? null,
          now,
        );
        if (Number(res.changes) === 0) throw new Error(`Oracle ${o.oracleId} belongs to another run`);
      }
    });
  }

  getOracleMetaMap(runId: string): ReadonlyMap<string, StoredOracleMeta> {
    if (!this.#inTx) this.verifyBeforeWrite();
    const out = new Map<string, StoredOracleMeta>();
    for (const r of this.#db.prepare('SELECT * FROM oracles WHERE run_id=?').all(runId) as DbRow[]) {
      const raw: unknown = JSON.parse(String(r.locked_closure_hashes_json ?? '{}'));
      const lockedClosureHashes: Record<string, string> = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw)) lockedClosureHashes[k] = String(v);
      }
      const cwd = optStr(r.cwd);
      out.set(String(r.oracle_id), {
        lockedTestPaths: parseArr(r.locked_test_paths_json),
        lockedClosureHashes,
        timeoutTier: String(r.timeout_tier) as TimeoutTier,
        redReceiptSha: optStr(r.red_receipt_sha),
        ...(cwd ? { cwd } : {}),
      });
    }
    return out;
  }

  listLedgerNotes(workspaceRoot?: string, kind?: LedgerNoteKind): readonly SourcedLedgerNote[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    const ks = workspaceRoot !== undefined ? this.#expandWs(workspaceRoot) : null;
    const conds = [
      ...(ks ? [`workspace_root IN (${ks.map(() => '?').join(',')})`] : []),
      ...(kind ? ['kind=?'] : []),
    ];
    const whereClause = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const sql = `SELECT * FROM ledger_notes${whereClause} ORDER BY updated_at DESC,note_id ASC`;
    return (this.#db.prepare(sql).all(...(ks ?? []), ...(kind ? [kind] : [])) as DbRow[]).map(sourcedNoteFromRow);
  }

  replaceOracleDepIndex(runId: string, oracleId: string, entries: readonly DepIndexEntry[]): void {
    this.runInShortTx(() => {
      this.#touchLease(runId);
      this.#db.prepare("DELETE FROM dep_index WHERE run_id=? AND source_kind='oracle' AND source_id=?").run(runId, oracleId);
      // 依赖行只能挂到本 Run 自己的 oracle 上：跨 Run 的 source_id 不得借此把行楔入别人的 run 视图。
      const s = this.#db.prepare(
        "INSERT OR REPLACE INTO dep_index (source_kind,source_id,run_id,repo_path,file_sha256) " +
          "SELECT 'oracle',?,?,?,? WHERE EXISTS (SELECT 1 FROM oracles WHERE oracle_id=? AND run_id=?)",
      );
      for (const e of entries) s.run(oracleId, runId, e.repoPath, e.fileSha256, oracleId, runId);
    });
  }

  upsertLedgerNote(workspaceRoot: string, note: LedgerNoteInput): void {
    this.runInShortTx(() => {
      const ws = canonWs(workspaceRoot);
      const s = this.#db.prepare(
        buildUpsertSql('ledger_notes', 'note_id', NOTE_COLS, [], 'ledger_notes.workspace_root=excluded.workspace_root'),
      );
      const res = s.run(
        note.noteId,
        ws,
        note.kind,
        note.scopePath,
        note.title,
        note.summary,
        note.ceiling ?? null,
        note.dueAt ?? null,
        note.maxFileLoc ?? null,
        stampLedgerNoteSource(note).upgradePlan,
        note.status,
        this.#now(),
      );
      if (Number(res.changes) === 0) throw new Error(`Ledger note ${note.noteId} belongs to another workspace`);
      this.#trackWs(ws);
    });
  }

  deleteLedgerNote(noteId: string): boolean {
    return this.runInShortTx(() => {
      const ks = [...this.#workspaces];
      if (ks.length === 0) return false;
      const placeholders = ks.map(() => '?').join(',');
      const res = this.#db
        .prepare(`DELETE FROM ledger_notes WHERE note_id=? AND workspace_root IN (${placeholders})`)
        .run(noteId, ...ks);
      return Number(res.changes) > 0;
    });
  }

  listEvents(runId: string): readonly StoredEventRecord[] {
    if (!this.#inTx) this.verifyBeforeWrite();
    return (this.#db.prepare('SELECT * FROM events WHERE run_id=? ORDER BY seq ASC').all(runId) as DbRow[]).map((r) => ({
      seq: Number(r.seq),
      runId: String(r.run_id),
      unitId: optStr(r.unit_id),
      kind: String(r.kind),
      eventHash: String(r.event_hash),
      payloadJson: String(r.payload_json),
      createdAt: Number(r.created_at),
    }));
  }

  updateRunFields(runId: string, patch: RunFieldPatch): void {
    const entries = Object.entries(patch).filter(([k, v]) => v !== undefined && PATCH_KEYS.has(k));
    if (entries.length === 0) return;
    // Inside an open runInShortTx (e.g. pause transition) the patch joins that transaction instead of nesting.
    const apply = (): void => {
      this.#touchLease(runId);
      const sets = entries.map(([k]) => `${toSnake(k)}=?`);
      const vals: SQLInputValue[] = entries.map(([, v]) => (typeof v === 'boolean' ? (v ? 1 : 0) : (v as SQLInputValue)));
      const res = this.#db.prepare(`UPDATE runs SET ${sets.join(',')},updated_at=? WHERE run_id=?`).run(...vals, this.#now(), runId);
      if (Number(res.changes) === 0) throw new Error(`Run not found: ${runId}`);
    };
    if (!this.#inTx) return this.runInShortTx(apply);
    if (this.#readOnly) throw new ReadOnlyStoreWriteError(`run field patch on ${runId}`);
    apply();
  }
}
