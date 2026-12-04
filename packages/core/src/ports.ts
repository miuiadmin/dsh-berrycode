/** @berrycode/core 跨层 Outbound Ports 与 Cordis 服务契约（Layer 0，零 I/O、零外部依赖）。契约权威见 docs/ARCHITECTURE.md §3.3。 */
import type { FirewallDecision, WriteIntent } from './firewall.js';
import type {
  AssessVerdict, BerryErrorCode, FailureCategory, LedgerNote, OracleKind, OracleRecord,
  PauseReason, PrewarmContextPack, RecoveryBriefing, RequirementRecord, RunOutcome, RunState, RunTier, TimeoutTier, WorkUnitRecord,
} from './types.js';

/** 纯 ES2023 最小取消信号接口；标准 DOM/Node AbortSignal 可结构化赋值。 */
export interface CancelSignal {
  readonly aborted: boolean;
}
/**
 * 完整性哨兵结论。`FORENSIC_UNVERIFIED` = 该句柄是取证（forensic）打开：开启期核验被有意跳过，句柄本身没有
 * 「通过」可言（观察到的篡改仍优先报 `CONTROL_PLANE_TAMPERED`）。
 */
export type IntegritySentinelResult =
  | { readonly ok: true; readonly degraded?: string }
  | { readonly ok: false; readonly code: 'CONTROL_PLANE_TAMPERED'; readonly detail: string }
  | { readonly ok: false; readonly code: 'FORENSIC_UNVERIFIED'; readonly detail: string };
export interface RunRecord {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly ownerSessionId: string;
  readonly ownerPid: number;
  readonly leaseExpiresAt: number;
  readonly activeUnitId: string | null;
  readonly tier: RunTier;
  readonly state: RunState;
  readonly outcome: RunOutcome;
  readonly originalObjective: string;
  readonly currentObjective: string;
  readonly objectiveRevision: number;
  readonly baseCommitSha: string;
  readonly activeCheckpointRef: string | null;
  readonly pendingIntegrationTreeSha: string | null;
  readonly workspaceTreeEpoch: number;
  readonly ultracodeClarified: boolean;
  readonly unitsDoneSinceAssess: number;
  readonly remediationRounds: number;
  readonly lastAssessWorkflowId: string | null;
  readonly lastAssessEpoch: number;
  readonly lastAssessVerdict: AssessVerdict | null;
  readonly pauseReason?: PauseReason | null;
  readonly maxBudgetUsd: number | null;
  readonly spentUsd: number;
  readonly spentTokens: number;
  readonly maxHours: number | null;
  readonly startedAt: number;
  readonly updatedAt: number;
}
/** 仅允许在短同步事务中使用的存储句柄，严禁跨 await 持锁。 */
export interface StateTx {
  getRun(runId: string): RunRecord | null;
  updateRunState(runId: string, state: RunState, outcome: RunOutcome): void;
  bumpWorkspaceEpoch(runId: string): number;
  listRequirements(runId: string): readonly RequirementRecord[];
  listUnits(runId: string): readonly WorkUnitRecord[];
  listOracles(runId: string): readonly OracleRecord[];
  appendEvent(runId: string, kind: string, payloadJson: string, unitId?: string | null): string;
}
export interface AmendmentReconcileInput {
  readonly runId: string; readonly newObjective: string; readonly supersededReqIds: readonly string[];
  readonly addedReqs: readonly Pick<RequirementRecord, 'reqId' | 'kind' | 'statement' | 'forbiddenGlobs'>[];
  readonly impactedUnitIds: readonly string[];
}
export interface AmendmentReconcileResult {
  readonly objectiveRevision: number; readonly retiredReqIds: readonly string[]; readonly retiredUnitIds: readonly string[];
  readonly retiredOracleIds: readonly string[]; readonly deletedDepIndexCount: number;
}
export interface StateStorePort {
  runInShortTx<T>(fn: (tx: StateTx) => T): T;
  assertIntegritySentinel(): IntegritySentinelResult;
  getActiveRun(workspaceRoot: string): RunRecord | null;
  reconcileAmendment(input: AmendmentReconcileInput): AmendmentReconcileResult;
  invalidateOraclesByPaths(runId: string, changedPaths: readonly string[]): readonly string[];
  searchLedgerNotes(query: string, scopePath?: string, limitBytes?: number, workspaceRoot?: string): readonly LedgerNote[];
}

export type GitControlPlaneCheck = { readonly ok: true; readonly digest: string } | { readonly ok: false; readonly detail: string };
export interface PreDispatchSnapshot {
  readonly repoRoot: string; readonly capturedAt: number; readonly controlPlaneDigest: string;
  readonly dirtyPaths: readonly string[]; readonly protectedPaths: readonly string[]; readonly mirrorId: string;
}
export interface PostDispatchReconcileInput {
  readonly repoRoot: string; readonly snapshot: PreDispatchSnapshot; readonly forbiddenGlobs: readonly string[];
  readonly allowedWriteGlobs?: readonly string[]; readonly lockedPaths: readonly string[];
  readonly denyExistingPaths?: readonly string[];
  readonly denyAllWrites?: boolean;
  readonly scopingNewTestsOnly?: boolean;
}
export interface PostDispatchReconcileResult {
  readonly ok: boolean; readonly changedPaths: readonly string[]; readonly rolledBackPaths: readonly string[];
  readonly controlPlaneTampered: boolean; readonly violationCode?: BerryErrorCode; readonly detail?: string;
}
export interface GitRecoveryPlan {
  readonly runId: string; readonly crashRef: string | null; readonly clearedLocks: readonly string[];
  readonly restoredPaths: readonly string[]; readonly preservedWipPaths: readonly string[]; readonly briefing: RecoveryBriefing;
  readonly degraded?: boolean; readonly deletedPaths?: readonly string[];
}
export interface WorkspaceGitPort {
  capturePreDispatchSnapshot(repoRoot: string, protectedPaths: readonly string[]): Promise<PreDispatchSnapshot>;
  reconcilePostDispatch(input: PostDispatchReconcileInput): Promise<PostDispatchReconcileResult>;
  verifyGitControlPlane(repoRoot: string): Promise<GitControlPlaneCheck>;
  snapshotCrashAndRecover(repoRoot: string, runId: string): Promise<GitRecoveryPlan>;
}

/** 留给可选扩展 dsh-berrycode-parallel 的并发槽位端口（核心单工作树串行不实现多槽）。 */
export interface WorkspaceSlotPort {
  acquireSlot(runId: string, unitId: string): Promise<{ readonly slotPath: string; readonly release: () => Promise<void> }>;
  integrateSlot(slotPath: string, verify: (cwd: string) => Promise<boolean>): Promise<{ readonly ok: boolean; readonly commitSha?: string }>;
}

export interface DiffGuardInput {
  readonly repoRoot: string;
  readonly changedPaths: readonly string[];
  readonly diffText: string;
  readonly securityCriticalGlobs?: readonly string[];
}
export interface DiffGuardFinding {
  readonly ruleId: string;
  readonly severity: 'error' | 'warn';
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}
export interface DiffGuardReport {
  readonly ok: boolean;
  readonly durationMs: number;
  readonly findings: readonly DiffGuardFinding[];
}
export interface AnalyzerFinding {
  readonly analyzer: string;
  readonly severity: 'error' | 'warn';
  readonly path: string;
  readonly line?: number;
  readonly message: string;
}
export interface AnalyzerReport {
  readonly ok: boolean;
  readonly analyzersRun: readonly string[];
  readonly cachedAnalyzers?: readonly string[];
  readonly durationMs: number;
  readonly findings: readonly AnalyzerFinding[];
}
export interface FileCoverageEntry {
  readonly coveredLines: readonly number[];
  readonly executableLines: readonly number[];
}

export interface InPlaceOracleInput {
  readonly repoRoot: string;
  readonly cwd?: string;
  readonly oracleId: string;
  readonly kind: OracleKind;
  readonly argv: readonly string[];
  readonly timeoutTier: TimeoutTier;
  readonly lockedClosureHashes: Readonly<Record<string, string>>;
  readonly candidateTreeDigest: string;
  readonly baselineFailureSig?: string | null;
}

export interface OracleExecutionReceipt {
  readonly oracleId: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly failureCategory?: FailureCategory;
  readonly errorCode?: BerryErrorCode;
  readonly coveredPaths: readonly string[];
  readonly v8DiffCoverage: number | null;
  readonly summary: string;
  /**
   * Failing test identifiers (file::name), sorted, de-duplicated, capped. `undefined` = the framework's report cannot
   * name cases (e.g. unittest text); an empty array with `failedCount > 0` means the report failed to name them.
   * Used by V2-R10 baseline attribution so equal counts with different failing cases do not share a signature.
   */
  readonly failedTestIds?: readonly string[];
  /**
   * Normalized SHA-256 digest of the failure excerpt extracted from the machine report or stderr/stdout fallback on
   * failed receipts; absent on passing receipts. Distinguishes mutated failure types/messages on the same test case.
   */
  readonly failureDigest?: string;
  readonly fileCoverage?: Readonly<Record<string, FileCoverageEntry>>;
  readonly coverageDegradedReason?: string;
  readonly baselineMatched?: boolean;
}
export interface VerificationPort {
  runDiffGuard(input: DiffGuardInput): Promise<DiffGuardReport>;
  runNativeAnalyzers(repoRoot: string, changedPaths: readonly string[], signal?: CancelSignal): Promise<AnalyzerReport>;
  runOracleInPlace(input: InPlaceOracleInput, signal?: CancelSignal): Promise<OracleExecutionReceipt>;
}

export interface PrewarmInput {
  readonly repoRoot: string;
  readonly runId: string;
  readonly unitId: string;
  readonly targetPaths: readonly string[];
  readonly maxBytes?: number;
}
export interface ContextPrewarmerPort {
  buildSubagentPack(input: PrewarmInput): Promise<PrewarmContextPack>;
  compileSliceReuseCatalog(runId: string): string;
}

export interface BerrycodeGuardExt {
  readonly id: string;
  evaluate(intent: WriteIntent): Promise<FirewallDecision> | FirewallDecision;
}
export interface BerrycodeVerifierExt {
  readonly id: string;
  readonly mode?: 'chain' | 'replace';
  verify(input: InPlaceOracleInput, signal?: CancelSignal): Promise<OracleExecutionReceipt>;
}
export interface BerrycodeAnalyzerExt {
  readonly id: string;
  analyze(
    repoRoot: string,
    changedPaths: readonly string[],
    signal?: CancelSignal,
  ): Promise<readonly AnalyzerFinding[]>;
}
export interface RunProjectionSummary {
  readonly runId: string;
  readonly tier: RunTier;
  readonly state: RunState;
  readonly outcome: RunOutcome;
  readonly objectiveRevision: number;
  readonly workspaceTreeEpoch: number;
  readonly activeUnitId: string | null;
  readonly provenReqs: number;
  readonly totalReqs: number;
  readonly staleOracles: number;
  readonly pauseReason: PauseReason | null;
  readonly assessDue?: boolean;
}
export interface BerrycodeService {
  registerGuard(ext: BerrycodeGuardExt): () => void;
  registerVerifier(ext: BerrycodeVerifierExt): () => void;
  registerAnalyzer(ext: BerrycodeAnalyzerExt): () => void;
  registerWorkspaceSlot(ext: WorkspaceSlotPort): () => void;
  getActiveRunSummary(sessionId: string): Readonly<RunProjectionSummary> | null;
}
