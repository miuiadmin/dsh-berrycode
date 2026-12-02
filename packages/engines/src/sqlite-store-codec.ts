/** @berrycode/engines SQLite 状态存储类型、错误类与行编解码辅助（Layer 1，零 DSH 依赖）。 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AssessVerdict,
  BerryErrorCode,
  LedgerNote,
  LedgerNoteKind,
  OracleKind,
  OracleProofStatus,
  OracleRecord,
  PauseReason,
  ReqKind,
  ReqStatus,
  RequirementRecord,
  RunOutcome,
  RunRecord,
  RunState,
  RunTier,
  TimeoutTier,
  UnitKind,
  UnitStatus,
  WorkUnitRecord,
} from '@berrycode/core';
import {
  CODE_SCHEMA_VERSION,
  readUserVersion,
  SchemaNeedsMigrationError,
  SchemaVersionTooNewError,
} from './sqlite-migrations.js';

export interface ExternalDbPath {
  readonly dir: string;
  readonly dbPath: string;
  readonly repoHash: string;
}

export interface DepIndexEntry {
  readonly repoPath: string;
  readonly fileSha256: string;
}

export interface SqliteStateStoreOptions {
  readonly dbPath?: string;
  readonly gitCommonDir?: string;
  readonly dshHome?: string;
  readonly workspaceRoot?: string;
  readonly readOnly?: boolean;
  /**
   * Forensic read-only open: skip the open-time event-chain assertion so a tampered DB can still be
   * exported and reported (`eventChainValid: false`). Ignored unless `readOnly` is true.
   */
  readonly forensic?: boolean;
  readonly migrate?: boolean;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly now?: () => number;
  /**
   * R5 进程身份探针：pid → 进程启动时刻（epoch ms），不可得返回 null。生产默认 `processStartEpoch`；仅在未注入 `now`
   * （真实时钟）或显式注入本探针时参与「pid 号被复用」判定。
   */
  readonly processStartEpoch?: (pid: number) => number | null;
}

export interface CreateRunInput {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly ownerSessionId: string;
  readonly ownerPid: number;
  readonly leaseMs: number;
  readonly tier: 2 | 3;
  /** `IDLE` = created-but-not-started; `handleStart` promotes it to SCOPING inside the start_run transition tx (V2-R3 S1). */
  readonly state?: RunState;
  readonly originalObjective: string;
  readonly currentObjective?: string;
  readonly baseCommitSha: string;
  readonly maxBudgetUsd?: number | null;
  readonly maxHours?: number | null;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface UpsertRequirementInput extends RequirementRecord {
  readonly supersededBy?: string | null;
}

export interface UpsertUnitInput extends WorkUnitRecord {
  readonly scopeSummary?: string;
  readonly revisionBound?: number;
  readonly lastFailureSig?: string | null;
  readonly lastBlockingCount?: number | null;
}

export interface UpsertOracleInput extends OracleRecord {
  readonly lockedTestPaths?: readonly string[];
  readonly lockedClosureHashes?: Readonly<Record<string, string>>;
  readonly timeoutTier?: TimeoutTier;
  readonly redReceiptSha?: string | null;
  readonly cwd?: string | null;
  readonly v8DiffCoverage?: number | null;
  readonly lastSummary?: string | null;
}

export interface StoredOracleMeta {
  readonly lockedTestPaths: readonly string[];
  readonly lockedClosureHashes: Readonly<Record<string, string>>;
  readonly timeoutTier: TimeoutTier;
  readonly redReceiptSha: string | null;
  readonly cwd?: string;
}

export interface StoredEventRecord {
  readonly seq: number;
  readonly runId: string;
  readonly unitId: string | null;
  readonly kind: string;
  readonly eventHash: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export type RunFieldPatch = Partial<
  Pick<
    RunRecord,
    | 'activeUnitId'
    | 'state'
    | 'outcome'
    | 'pauseReason'
    | 'currentObjective'
    | 'objectiveRevision'
    | 'activeCheckpointRef'
    | 'pendingIntegrationTreeSha'
    | 'workspaceTreeEpoch'
    | 'ultracodeClarified'
    | 'unitsDoneSinceAssess'
    | 'remediationRounds'
    | 'lastAssessWorkflowId'
    | 'lastAssessEpoch'
    | 'lastAssessVerdict'
    | 'maxBudgetUsd'
    | 'spentUsd'
    | 'spentTokens'
    | 'maxHours'
    | 'leaseExpiresAt'
  >
>;

export class ControlPlaneTamperedError extends Error {
  readonly code: Extract<BerryErrorCode, 'CONTROL_PLANE_TAMPERED'> = 'CONTROL_PLANE_TAMPERED';
  override readonly name = 'ControlPlaneTamperedError';

  constructor(detail: string) {
    super(detail);
  }
}

export class RunLockedError extends Error {
  readonly code: Extract<BerryErrorCode, 'RUN_LOCKED_BY_OTHER_SESSION'> = 'RUN_LOCKED_BY_OTHER_SESSION';
  override readonly name = 'RunLockedError';
  readonly activeRunId: string;
  readonly ownerSessionId: string;
  readonly ownerPid: number;
  readonly leaseExpiresAt: number;

  constructor(run: RunRecord) {
    super(`Workspace locked by session ${run.ownerSessionId} (pid=${run.ownerPid}, run=${run.runId})`);
    this.activeRunId = run.runId;
    this.ownerSessionId = run.ownerSessionId;
    this.ownerPid = run.ownerPid;
    this.leaseExpiresAt = run.leaseExpiresAt;
  }
}

export class ReadOnlyStoreWriteError extends Error {
  readonly code: Extract<BerryErrorCode, 'READ_ONLY_STORE_WRITE'> = 'READ_ONLY_STORE_WRITE';
  override readonly name = 'ReadOnlyStoreWriteError';

  constructor(detail: string) {
    super(
      `Read-only state store cannot write (${detail}; readonly); ` +
        'run from the host or run `berrycode migrate`',
    );
  }
}

export interface RekeyResult {
  readonly rekeyed: readonly string[];
  readonly refused: readonly {
    readonly runId: string;
    readonly ownerSessionId: string;
    readonly ownerPid: number;
  }[];
}

export type DbRow = Record<string, unknown>;

export const sha256of = (value: unknown): string =>
  createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

export const assertSchemaCurrent = (db: DatabaseSync): void => {
  const uv = readUserVersion(db);
  if (uv > CODE_SCHEMA_VERSION) throw new SchemaVersionTooNewError(uv, CODE_SCHEMA_VERSION);
  if (uv < CODE_SCHEMA_VERSION) throw new SchemaNeedsMigrationError(uv, CODE_SCHEMA_VERSION);
};

export const PATCH_KEYS = new Set<string>([
  'activeUnitId',
  'state',
  'outcome',
  'pauseReason',
  'currentObjective',
  'objectiveRevision',
  'activeCheckpointRef',
  'pendingIntegrationTreeSha',
  'workspaceTreeEpoch',
  'ultracodeClarified',
  'unitsDoneSinceAssess',
  'remediationRounds',
  'lastAssessWorkflowId',
  'lastAssessEpoch',
  'lastAssessVerdict',
  'maxBudgetUsd',
  'spentUsd',
  'spentTokens',
  'maxHours',
  'leaseExpiresAt',
]);

export const REQ_COLS = [
  'req_id',
  'run_id',
  'kind',
  'statement',
  'revision_introduced',
  'forbidden_globs_json',
  'status',
  'superseded_by',
  'created_at',
] as const;

export const UNIT_COLS = [
  'unit_id',
  'run_id',
  'parent_id',
  'kind',
  'seq',
  'wave',
  'is_sketch',
  'sketch_req_ids_json',
  'title',
  'scope_summary',
  'req_ids_json',
  'depends_on_json',
  'allowed_write_globs_json',
  'revision_bound',
  'retry_rung',
  'last_failure_sig',
  'last_blocking_count',
  'status',
  'commit_sha',
  'updated_at',
] as const;

export const ORACLE_COLS = [
  'oracle_id',
  'run_id',
  'req_ids_json',
  'kind',
  'argv_json',
  'locked_test_paths_json',
  'locked_closure_hashes_json',
  'timeout_tier',
  'red_receipt_sha',
  'cwd',
  'baseline_failure_sig',
  'proof_status',
  'v8_diff_coverage',
  'dirty_epoch',
  'proven_epoch',
  'last_exit_code',
  'last_summary',
  'updated_at',
] as const;

export const NOTE_COLS = [
  'note_id',
  'workspace_root',
  'kind',
  'scope_path',
  'title',
  'summary',
  'ceiling',
  'due_at',
  'max_file_loc',
  'upgrade_plan',
  'status',
  'updated_at',
] as const;

export const buildUpsertSql = (
  table: string,
  pk: string,
  cols: readonly string[],
  skip: readonly string[] = [],
  where = '',
): string => {
  const skipSet = new Set([pk, ...skip]);
  const updates = cols
    .filter((c) => !skipSet.has(c))
    .map((c) => `${c}=excluded.${c}`)
    .join(',');
  return (
    `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) ` +
    `ON CONFLICT(${pk}) DO UPDATE SET ${updates}${where ? ` WHERE ${where}` : ''}`
  );
};

export function resolveExternalDbPath(gitCommonDir: string, dshHome?: string): ExternalDbPath {
  const repoHash = createHash('sha256').update(realpathSync(gitCommonDir)).digest('hex').slice(0, 16);
  const baseHome = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const dir = join(baseHome, 'berrycode', 'repos', repoHash);
  return { dir, dbPath: join(dir, 'state.db'), repoHash };
}

export const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') &&
  v !== null &&
  typeof (v as { then?: unknown }).then === 'function';

export const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
export const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export const parseArr = (raw: unknown): readonly string[] => {
  const p: unknown = JSON.parse(String(raw ?? '[]'));
  return Array.isArray(p) ? p.map(String) : [];
};

export const toSnake = (key: string): string => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export const sanitizeFtsQuery = (query: string): string | null => {
  const tokens = [
    ...new Set(
      query
        .slice(0, 4096)
        .replace(/[\x00-\x1f"'`]/g, ' ')
        .split(/\s+/)
        .map((t) => t.slice(0, 64))
        .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t)),
    ),
  ].slice(0, 32);
  return tokens.length === 0 ? null : tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
};

export const FTS_OR_MAX_TOKENS = 16;
export const FTS_OR_MAX_TOKEN_CHARS = 48;

/**
 * Relevance (OR) query for path/title fragments. Splits on every non letter/mark/number code point, so FTS5
 * operators (`"`, `*`, `:`, `^`, `(`, `)`, `+`, `-`) can never survive; each token is also double-quoted, so bare
 * words such as NEAR / AND / OR / NOT are phrase literals rather than operators. Capped in count and length.
 */
export const buildFtsOrQuery = (texts: readonly string[]): string | null => {
  const tokens = [
    ...new Set(
      texts
        .join(' ')
        .slice(0, 4096)
        .split(/[^\p{L}\p{M}\p{N}]+/u)
        .map((t) => t.toLowerCase().slice(0, FTS_OR_MAX_TOKEN_CHARS))
        .filter((t) => t.length >= 2),
    ),
  ].slice(0, FTS_OR_MAX_TOKENS);
  return tokens.length === 0 ? null : tokens.map((t) => `"${t}"`).join(' OR ');
};

export const matchesScopePrefix = (noteScope: string, scopePath: string): boolean => {
  const norm = scopePath.replace(/\/+$/, '');
  if (norm === '') return true;
  if (scopePath.endsWith('/')) return noteScope.startsWith(scopePath);
  return noteScope === norm || noteScope.startsWith(`${norm}/`);
};

export const canonWs = (ws: string): string => {
  if (!ws) return ws;
  try {
    return realpathSync(ws);
  } catch {
    const tail: string[] = [];
    for (let cur = resolve(ws), p = dirname(cur); p !== cur; cur = p, p = dirname(cur)) {
      tail.unshift(basename(cur));
      try {
        return join(realpathSync(p), ...tail);
      } catch {
        // keep walking
      }
    }
    return ws;
  }
};

export const wsMatch = (ws: string): readonly string[] => {
  const c = canonWs(ws);
  return c === ws ? [ws] : [c, ws];
};

export const mapRunRow = (r: DbRow): RunRecord => {
  const pauseReason = optStr(r.pause_reason) as PauseReason | null;
  return {
    runId: String(r.run_id),
    workspaceRoot: String(r.workspace_root),
    ownerSessionId: String(r.owner_session_id),
    ownerPid: Number(r.owner_pid),
    leaseExpiresAt: Number(r.lease_expires_at),
    activeUnitId: optStr(r.active_unit_id),
    tier: Number(r.tier) as RunTier,
    state: String(r.state) as RunState,
    outcome: optStr(r.outcome) as RunOutcome,
    originalObjective: String(r.original_objective),
    currentObjective: String(r.current_objective),
    objectiveRevision: Number(r.objective_revision),
    baseCommitSha: String(r.base_commit_sha),
    activeCheckpointRef: optStr(r.active_checkpoint_ref),
    pendingIntegrationTreeSha: optStr(r.pending_integration_tree_sha),
    workspaceTreeEpoch: Number(r.workspace_tree_epoch),
    ultracodeClarified: Number(r.ultracode_clarified) !== 0,
    unitsDoneSinceAssess: Number(r.units_done_since_assess),
    remediationRounds: Number(r.remediation_rounds),
    lastAssessWorkflowId: optStr(r.last_assess_workflow_id),
    lastAssessEpoch: Number(r.last_assess_epoch),
    lastAssessVerdict: optStr(r.last_assess_verdict) as AssessVerdict | null,
    ...(pauseReason !== null ? { pauseReason } : {}),
    maxBudgetUsd: optNum(r.max_budget_usd),
    spentUsd: Number(r.spent_usd),
    spentTokens: Number(r.spent_tokens),
    maxHours: optNum(r.max_hours),
    startedAt: Number(r.started_at),
    updatedAt: Number(r.updated_at),
  };
};

export const mapReqRow = (r: DbRow): RequirementRecord => ({
  reqId: String(r.req_id),
  kind: String(r.kind) as ReqKind,
  status: String(r.status) as ReqStatus,
  statement: String(r.statement),
  revisionIntroduced: Number(r.revision_introduced),
  forbiddenGlobs: parseArr(r.forbidden_globs_json),
});

export const mapUnitRow = (r: DbRow): WorkUnitRecord => {
  const sketchReqIds = parseArr(r.sketch_req_ids_json);
  return {
    unitId: String(r.unit_id),
    parentId: optStr(r.parent_id),
    kind: String(r.kind) as UnitKind,
    seq: Number(r.seq),
    wave: Number(r.wave),
    isSketch: Number(r.is_sketch) !== 0,
    ...(sketchReqIds.length > 0 ? { sketchReqIds } : {}),
    title: String(r.title),
    reqIds: parseArr(r.req_ids_json),
    dependsOn: parseArr(r.depends_on_json),
    allowedWriteGlobs: parseArr(r.allowed_write_globs_json),
    retryRung: Number(r.retry_rung),
    status: String(r.status) as UnitStatus,
    commitSha: optStr(r.commit_sha),
    lastFailureSig: optStr(r.last_failure_sig),
  };
};

export const mapOracleRow = (r: DbRow): OracleRecord => {
  const baselineFailureSig = optStr(r.baseline_failure_sig);
  // Characterization mode is persisted as the `characterization:` prefix of red_receipt_sha (no dedicated column).
  const characterization = optStr(r.red_receipt_sha)?.startsWith('characterization:') === true;
  return {
    oracleId: String(r.oracle_id),
    reqIds: parseArr(r.req_ids_json),
    kind: String(r.kind) as OracleKind,
    ...(characterization ? { mode: 'characterization' as const } : {}),
    argv: parseArr(r.argv_json),
    ...(baselineFailureSig ? { baselineFailureSig } : {}),
    proofStatus: String(r.proof_status) as OracleProofStatus,
    dirtyEpoch: Number(r.dirty_epoch),
    provenEpoch: optNum(r.proven_epoch),
    lastExitCode: optNum(r.last_exit_code),
  };
};

export const mapNoteRow = (r: DbRow): LedgerNote => ({
  noteId: String(r.note_id),
  kind: String(r.kind) as LedgerNoteKind,
  scopePath: String(r.scope_path),
  title: String(r.title),
  summary: String(r.summary),
  ceiling: optStr(r.ceiling),
  dueAt: optNum(r.due_at),
  maxFileLoc: optNum(r.max_file_loc),
  upgradePlan: optStr(r.upgrade_plan),
  status: String(r.status) as LedgerNote['status'],
});
