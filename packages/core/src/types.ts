/**
 * @berrycode/core 领域值对象（Layer 0）：零 I/O、零 Node 模块、零第三方依赖。
 * 契约权威见 .agents/plans/core/design.md 与 docs/ARCHITECTURE.md。
 */

export type RunTier = 0 | 1 | 2 | 3;
export type RunState = 'IDLE' | 'SCOPING' | 'EXECUTING' | 'VERIFYING' | 'PAUSED';
export type RunOutcome = 'completed' | 'cancelled' | 'aborted' | null;
export type ReqKind = 'REQ' | 'EDGE' | 'NG' | 'AMD' | 'CLAR';
export type ReqStatus = 'active' | 'superseded' | 'waived';
export type LedgerNoteKind = 'decision' | 'debt' | 'ruling_precedent' | 'shared_primitive';
export type OracleProofStatus = 'unverified' | 'proven' | 'stale_by_ripple' | 'failed' | 'retired';
export type AssessVerdict = 'CONTINUE' | 'REFINE_NEXT_SLICE' | 'REMEDIATION_REQUIRED' | 'READY_FOR_100PCT_CLOSEOUT' | 'PAUSE_FOR_HUMAN';
export type FailureCategory = 'ENV_INFRA' | 'DETERMINISTIC_CODE_DEFECT' | 'SUSPECTED_FLAKE' | 'FLAKY_REGRESSION';

/** 进入 PAUSED 的确定性原因；与 BerryErrorCode 同名处保持同名。 */
export type PauseReason =
  | 'BUDGET_EXCEEDED' | 'CONTROL_PLANE_TAMPERED' | 'UNCLOSED_RUN_STALL' | 'FLAKY_STORM_EXCEEDED'
  | 'INFRA_UNHEALTHY' | 'REMEDIATION_LIMIT_REACHED' | 'R3_BREAKER' | 'C5_DEADLOCK'
  | 'PHYSICAL_REDLINE' | 'PREFLIGHT_FAILED' | 'CLARIFICATION_TIMEOUT' | 'HUMAN_PAUSE';

export interface RecoveryBriefing {
  readonly runId: string; readonly state: RunState; readonly activeUnitId: string | null; readonly crashRef: string | null;
  readonly restoredPaths: readonly string[]; readonly preservedWipPaths: readonly string[]; readonly lastEventsSummary: readonly string[];
  readonly redactedLogTail: string; // 已脱敏，总序列化体硬上限 ≤ 1,536 B
}

/**
 * 选择层收缩记录（R19）：预算不足时到底弹掉了什么、依据是哪一条既有优先级。无收缩时为空数组。
 * 只做审计 / 召回测试取证，不进入模型输入；作为不可枚举属性挂在包上，因此也不计入 totalBytes。
 */
export interface PrewarmTrimRecord {
  readonly field: 'coChangeHints' | 'relevantNotes' | 'curiaActivePointers' | 'neighborExports' | 'reuseCatalog';
  /** trim = 按优先级弹出整条；shrink = 按 160B / 600B 等档位收缩字段文本。 */
  readonly action: 'trim' | 'shrink';
  /** 被弹掉的值（trim）或收缩前后的字节数（shrink）。 */
  readonly detail: string;
  /** 触发它的既有规则（如 `coChangeHints>2`、`neighborExports>160B`）。 */
  readonly rule: string;
}

export interface PrewarmContextPack {
  readonly reuseCatalog: string; // ≤ 1,200 B，冻结进 L1 前缀
  readonly neighborExports: string; readonly coChangeHints: readonly string[];
  readonly relevantNotes: readonly string[]; readonly curiaActivePointers: readonly string[];
  readonly totalBytes: number; // 预热包硬上限 ≤ 2,200 B
  /** 可选：选择层收缩审计。不可枚举属性：不进模型输入、不参与序列化，也不计入 totalBytes。 */
  readonly trimmed?: readonly PrewarmTrimRecord[];
}

export interface ModelRouteDecision {
  readonly role: 'architect' | 'auditor' | 'implementer_high' | 'implementer_std' | 'implementer_eco';
  readonly selection: 'frontier' | 'standard' | 'fast' | 'inherit';
  readonly preferOrthogonalFamily: boolean; // R2 救火或对抗评估时为 true
  readonly reason: string;
}

export interface LedgerNote {
  readonly noteId: string; readonly kind: LedgerNoteKind; readonly scopePath: string; readonly title: string;
  readonly summary: string; // ≤ 400 chars
  readonly ceiling?: string | null; readonly dueAt?: number | null;
  readonly maxFileLoc?: number | null; readonly upgradePlan?: string | null;
  readonly status: 'active' | 'upgrade_due' | 'retired';
}

/** 统一错误码表（宿主工具返回与守卫拒绝共用）。 */
export const BERRY_ERROR_CODES = [
  'INVALID_TRANSITION', 'GUARD_BLOCKED', 'RUN_LOCKED_BY_OTHER_SESSION', 'FIREWALL_BLOCKED',
  'ORACLE_FAILED', 'ZERO_TESTS_EXECUTED', 'ULTRACODE_ASSESSMENT_REQUIRED', 'SHELL_WORKFLOW_REJECTED',
  'REMEDIATION_LIMIT_REACHED', 'CONTROL_PLANE_TAMPERED', 'BACKGROUND_JOB_ACTIVE', 'WORKSPACE_MUTATED_DURING_VERIFY',
  'INFRA_UNHEALTHY', 'FLAKY_STORM_EXCEEDED', 'SCHEMA_VERSION_TOO_NEW', 'SCHEMA_NEEDS_MIGRATION', 'READ_ONLY_STORE_WRITE', 'UNCLOSED_RUN_STALL',
  'BUDGET_EXCEEDED', 'AMENDMENT_CONFLICT', 'ORACLE_ALREADY_GREEN',
  'REPO_WIDE_WRITE_SCOPE', 'ORACLE_NOT_EXECUTED', 'ORACLE_PARTIALLY_EXECUTED',
] as const;
export type BerryErrorCode = (typeof BERRY_ERROR_CODES)[number];

export type UnitKind = 'slice' | 'task';
export type UnitStatus = 'sketch' | 'pending' | 'in_progress' | 'verifying' | 'done' | 'blocked_by_upstream' | 'retired';
export type OracleKind = 'unit' | 'integration' | 'static' | 'nongoal_guard' | 'cross_exam';
export type OracleMode = 'tdd_new' | 'characterization';
export type TimeoutTier = 'fast_30s' | 'integration_300s' | 'heavy_600s';

export interface RequirementRecord {
  readonly reqId: string; readonly kind: ReqKind; readonly status: ReqStatus;
  readonly statement: string; readonly revisionIntroduced: number;
  readonly forbiddenGlobs?: readonly string[];
}

export interface WorkUnitRecord {
  readonly unitId: string; readonly parentId: string | null; readonly kind: UnitKind;
  readonly seq: number; readonly wave: number; readonly isSketch: boolean;
  /** 曾为 Sketch 的单元：Sketch 期静态锁定的需求集合，细化后 reqIds 必须是其超集。 */
  readonly sketchReqIds?: readonly string[];
  readonly title: string; readonly reqIds: readonly string[]; readonly dependsOn: readonly string[];
  readonly allowedWriteGlobs: readonly string[]; readonly retryRung: number;
  readonly status: UnitStatus; readonly commitSha: string | null; readonly lastFailureSig?: string | null;
}

export interface OracleRecord {
  readonly oracleId: string; readonly reqIds: readonly string[]; readonly kind: OracleKind; readonly argv: readonly string[];
  readonly mode?: OracleMode;
  readonly baselineFailureSig?: string | null;
  readonly proofStatus: OracleProofStatus; readonly dirtyEpoch: number;
  readonly provenEpoch: number | null; readonly lastExitCode: number | null;
}

/** 5 态 14 边 FSM 的全部触发事件（docs/ARCHITECTURE.md §5.2）。 */
export type RunEvent =
  | { readonly type: 'start_run' }
  | { readonly type: 'cancel' }
  | { readonly type: 'pause_scoping'; readonly reason: PauseReason }
  | { readonly type: 'plan_locked' }
  | { readonly type: 'amend_or_refine'; readonly mode: 'amend' | 'refine' }
  | { readonly type: 'unit_ready' }
  | { readonly type: 'pause_or_stop'; readonly reason: PauseReason }
  | { readonly type: 'retry_or_advance'; readonly mode: 'retry' | 'advance' }
  | { readonly type: 'refine_next_slice' }
  | { readonly type: 'breaker_or_redline'; readonly reason: PauseReason }
  | { readonly type: 'all_invariants_closed' }
  | { readonly type: 'resume_exec' }
  | { readonly type: 'resume_replan' }
  | { readonly type: 'abort' };

export type RunEventType = RunEvent['type'];

/** I2–I5 由引擎与宿主物理取证后提交的证据；I1 由覆盖图从记录结构计算。 */
export interface InvariantEvidence {
  readonly controlPlaneOk: boolean; readonly antiSlopOk: boolean;
  readonly architectureOk: boolean; readonly ledgerOk: boolean;
  /** T3 四重物理证明回执全绿；T2 恒为 true。 */
  readonly attestationOk: boolean;
}

export interface BudgetSnapshot {
  readonly maxUsd: number | null; readonly spentUsd: number;
  readonly maxTokens: number | null; readonly spentTokens: number;
  readonly maxHours: number | null; readonly elapsedHours: number;
}

/** 状态跃迁的纯输入快照：宿主从仓外 SQLite 读出后一次性传入。 */
export interface RunSnapshot {
  readonly runId: string; readonly tier: RunTier; readonly state: RunState; readonly outcome: RunOutcome;
  readonly workspaceTreeEpoch: number; readonly objectiveRevision: number;
  readonly ultracodeClarified: boolean; readonly humanAmendAuthorized: boolean;
  readonly activeUnitId: string | null; readonly activeUnitHasDiff: boolean;
  readonly cleanWorkspace: boolean; readonly backgroundWriters: number;
  readonly pendingFirewallRollbacks: number; readonly pendingAmendments: number; readonly unitsDoneSinceAssess: number;
  readonly remediationRounds: number; readonly maxRemediationRounds: number;
  readonly lastAssessEpoch: number | null; readonly lastAssessVerdict: AssessVerdict | null;
  readonly duplicateGapDetected?: boolean;
  readonly budget: BudgetSnapshot;
  readonly requirements: readonly RequirementRecord[]; readonly units: readonly WorkUnitRecord[];
  readonly oracles: readonly OracleRecord[]; readonly invariantEvidence: InvariantEvidence;
}

export type TransitionResult =
  | { readonly ok: true; readonly event: RunEventType; readonly from: RunState; readonly to: RunState; readonly outcome: RunOutcome }
  | { readonly ok: false; readonly code: BerryErrorCode; readonly reason: string };

/** 进度评估回执中与真相校验相关的字段子集（完整 Schema 见 docs/ULTRACODE_SPEC.md §3.2）。 */
export type RequirementAuditStatus = 'VERIFIED_100' | 'PARTIAL' | 'MISSING' | 'DRIFTED';

export interface RequirementAuditItem {
  readonly reqId: string;
  readonly status: RequirementAuditStatus;
  readonly evidenceRef: string;
  readonly evidenceSymbol?: string;
  readonly gap: string;
}

export interface AssessmentAuditReport {
  readonly verdict: AssessVerdict;
  readonly requirementAudit: readonly RequirementAuditItem[];
  readonly evidenceAudit?: {
    readonly allOraclesProvenAndFresh?: boolean;
    readonly antiSlopClean?: boolean;
    readonly blockingFindings?: readonly string[];
  };
  readonly architectureHealth?: {
    readonly status?: 'CLEAN' | 'WATCH' | 'DEGRADED';
    readonly entropyRisks?: readonly string[];
    readonly duplicatePrimitives?: readonly string[];
  };
  readonly planMandatedDefects?: readonly string[];
  readonly remediationTasks?: readonly {
    readonly title: string;
    readonly reqIds: readonly string[];
    readonly suggestedWriteGlobs?: readonly string[];
  }[];
}
