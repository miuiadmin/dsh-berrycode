/**
 * 5 态 14 边纯状态机（Layer 0）。边与守卫一一对应 docs/ARCHITECTURE.md §5.2。
 */
import { computeInvariants, currentSlice, lockPlanGaps } from './coverage-graph.js';
import type {
  BerryErrorCode, PauseReason, RunEvent, RunEventType, RunOutcome, RunSnapshot, RunState, TransitionResult,
} from './types.js';

export const RUN_STATES: readonly RunState[] = ['IDLE', 'SCOPING', 'EXECUTING', 'VERIFYING', 'PAUSED'];

/** 每条边：源状态 + 事件；共 14 条（docs/ARCHITECTURE.md §5.2 迁移表）。 */
export const FSM_EDGES: readonly { readonly edge: number; readonly from: RunState; readonly event: RunEventType; readonly to: RunState }[] = [
  { edge: 1, from: 'IDLE', event: 'start_run', to: 'SCOPING' },
  { edge: 2, from: 'SCOPING', event: 'cancel', to: 'IDLE' },
  { edge: 3, from: 'SCOPING', event: 'pause_scoping', to: 'PAUSED' },
  { edge: 4, from: 'SCOPING', event: 'plan_locked', to: 'EXECUTING' },
  { edge: 5, from: 'EXECUTING', event: 'amend_or_refine', to: 'SCOPING' },
  { edge: 6, from: 'EXECUTING', event: 'unit_ready', to: 'VERIFYING' },
  { edge: 7, from: 'EXECUTING', event: 'pause_or_stop', to: 'PAUSED' },
  { edge: 8, from: 'VERIFYING', event: 'retry_or_advance', to: 'EXECUTING' },
  { edge: 9, from: 'VERIFYING', event: 'refine_next_slice', to: 'SCOPING' },
  { edge: 10, from: 'VERIFYING', event: 'breaker_or_redline', to: 'PAUSED' },
  { edge: 11, from: 'VERIFYING', event: 'all_invariants_closed', to: 'IDLE' },
  { edge: 12, from: 'PAUSED', event: 'resume_exec', to: 'EXECUTING' },
  { edge: 13, from: 'PAUSED', event: 'resume_replan', to: 'SCOPING' },
  { edge: 14, from: 'PAUSED', event: 'abort', to: 'IDLE' },
];

export function allowedEventsFrom(state: RunState): readonly RunEventType[] {
  return FSM_EDGES.filter((edge) => edge.from === state).map((edge) => edge.event);
}

const reject = (code: BerryErrorCode, reason: string): TransitionResult => ({ ok: false, code, reason });
const accept = (event: RunEvent, from: RunState, to: RunState, outcome: RunOutcome): TransitionResult =>
  ({ ok: true, event: event.type, from, to, outcome });

function budgetExceeded(snapshot: RunSnapshot): boolean {
  const { budget } = snapshot;
  if (budget.maxUsd !== null && budget.spentUsd >= budget.maxUsd) return true;
  if (budget.maxTokens !== null && budget.spentTokens >= budget.maxTokens) return true;
  return budget.maxHours !== null && budget.elapsedHours >= budget.maxHours;
}

/** 宿主自报的暂停原因必须被快照中的确定性证据支持。 */
function pauseJustified(snapshot: RunSnapshot, reason: PauseReason): string | null {
  if (reason === 'BUDGET_EXCEEDED' && !budgetExceeded(snapshot)) {
    return 'BUDGET_EXCEEDED 未被预算数据支持';
  }
  if (
    reason === 'REMEDIATION_LIMIT_REACHED' &&
    !(snapshot.duplicateGapDetected === true || snapshot.remediationRounds >= snapshot.maxRemediationRounds)
  ) {
    return `REMEDIATION_LIMIT_REACHED 未达上限（${snapshot.remediationRounds}/${snapshot.maxRemediationRounds}）`;
  }
  return null;
}

/** W103：写型后台任务与未决防火墙回滚对「推进到验证」和「关单」同权。 */
function writerGate(snapshot: RunSnapshot): TransitionResult | null {
  if (snapshot.backgroundWriters > 0) {
    return reject('BACKGROUND_JOB_ACTIVE', `存在 ${snapshot.backgroundWriters} 个在途写型后台任务`);
  }
  return snapshot.pendingFirewallRollbacks > 0
    ? reject('FIREWALL_BLOCKED', '存在未决防火墙违规回滚')
    : null;
}

function guardPause(
  snapshot: RunSnapshot,
  event: RunEvent,
  from: RunState,
  reason: PauseReason,
): TransitionResult {
  const unjust = pauseJustified(snapshot, reason);
  return unjust ? reject('GUARD_BLOCKED', unjust) : accept(event, from, 'PAUSED', null);
}

function guardAmendOrRefine(
  snapshot: RunSnapshot,
  event: Extract<RunEvent, { readonly type: 'amend_or_refine' }>,
): TransitionResult {
  if (event.mode === 'amend') {
    if (!snapshot.humanAmendAuthorized) {
      return reject('GUARD_BLOCKED', 'amend 缺少人类独占令牌 pendingHumanAmendToken');
    }
    return accept(event, 'EXECUTING', 'SCOPING', null);
  }
  const nextSketch = snapshot.units.some(
    (unit) => unit.kind === 'slice' && unit.isSketch && unit.status !== 'retired' && unit.status !== 'done',
  );
  if (!nextSketch) return reject('GUARD_BLOCKED', '无可细化的 sketch Slice，refine 不成立');
  return accept(event, 'EXECUTING', 'SCOPING', null);
}

function guardUnitReady(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  if (snapshot.activeUnitId === null) return reject('GUARD_BLOCKED', '无 active_unit_id');
  const active = snapshot.units.find((unit) => unit.unitId === snapshot.activeUnitId);
  if (!active || active.status !== 'in_progress') {
    return reject('GUARD_BLOCKED', '活跃单元不存在、已退役或不是 in_progress');
  }
  if (!snapshot.activeUnitHasDiff) return reject('GUARD_BLOCKED', '当前单元无可验证 diff 或目标产物');
  const blocked = writerGate(snapshot);
  if (blocked) return blocked;
  return accept(event, 'EXECUTING', 'VERIFYING', null);
}

function guardRetryOrAdvance(
  snapshot: RunSnapshot,
  event: Extract<RunEvent, { readonly type: 'retry_or_advance' }>,
): TransitionResult {
  const active = snapshot.units.find((unit) => unit.unitId === snapshot.activeUnitId);
  if (event.mode === 'advance') {
    if (snapshot.activeUnitId !== null && active?.status !== 'done') {
      return reject('GUARD_BLOCKED', '当前活跃单元不存在或未完成，advance 不成立');
    }
    const hasNext = snapshot.units.some((unit) => unit.status === 'pending');
    if (!hasNext) return reject('GUARD_BLOCKED', '无下一待办单元，advance 不成立');
    return accept(event, 'VERIFYING', 'EXECUTING', null);
  }
  if (!active) return reject('GUARD_BLOCKED', 'retry 需要活跃单元');
  if (active.retryRung >= 3) {
    return reject('GUARD_BLOCKED', 'retry_rung 已达 3，应走 breaker_or_redline 熔断');
  }
  return accept(event, 'VERIFYING', 'EXECUTING', null);
}

function guardRefineNextSlice(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  if (snapshot.lastAssessVerdict !== 'REFINE_NEXT_SLICE') {
    return reject('GUARD_BLOCKED', '评估结论不是 REFINE_NEXT_SLICE');
  }
  const slice = currentSlice(snapshot);
  if (!slice || !slice.isSketch) {
    return reject('GUARD_BLOCKED', '下一 Slice 不是 sketch，无需细化');
  }
  return accept(event, 'VERIFYING', 'SCOPING', null);
}

function checkUltracodeCloseout(snapshot: RunSnapshot): TransitionResult | null {
  if (snapshot.tier < 3) return null;
  if (!snapshot.ultracodeClarified) {
    return reject('ULTRACODE_ASSESSMENT_REQUIRED', 'T3 未完成一次性澄清');
  }
  if (snapshot.lastAssessEpoch === null || snapshot.lastAssessEpoch < snapshot.workspaceTreeEpoch) {
    return reject('ULTRACODE_ASSESSMENT_REQUIRED', '评估回执早于当前工作树代次');
  }
  if (snapshot.lastAssessVerdict !== 'READY_FOR_100PCT_CLOSEOUT') {
    return reject(
      'ULTRACODE_ASSESSMENT_REQUIRED',
      `最近评估结论为 ${snapshot.lastAssessVerdict ?? 'null'}`,
    );
  }
  if (!snapshot.invariantEvidence.attestationOk) {
    return reject('SHELL_WORKFLOW_REJECTED', '四重物理证明未全绿');
  }
  return null;
}

function guardAllInvariantsClosed(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  const blocked = writerGate(snapshot);
  if (blocked) return blocked;
  const invariants = computeInvariants(snapshot);
  if (!invariants.allClosed) {
    const debts: string[] = [];
    if (!invariants.i1RequirementToProof) {
      debts.push(`I1 未覆盖：${invariants.uncoveredReqIds.join(', ') || 'pendingAmendments > 0'}`);
    }
    if (!invariants.i2NoDrift) debts.push('I2 控制面未通过');
    if (!invariants.i3NoSlop) debts.push('I3 反屎山未通过');
    if (!invariants.i4Architecture) debts.push('I4 架构健康未通过');
    if (!invariants.i5Sustainability) debts.push('I5 可持续性未通过');
    return reject('GUARD_BLOCKED', `五大不变量未闭合：${debts.join('; ')}`);
  }
  const t3Rejection = checkUltracodeCloseout(snapshot);
  if (t3Rejection) return t3Rejection;
  return accept(event, 'VERIFYING', 'IDLE', 'completed');
}

function guardStartRun(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  if (snapshot.tier !== 2 && snapshot.tier !== 3) {
    return reject('INVALID_TRANSITION', 'start_run 仅接受 T2 或 T3');
  }
  return accept(event, 'IDLE', 'SCOPING', null);
}

function guardCancel(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  if (!snapshot.cleanWorkspace) {
    return reject('GUARD_BLOCKED', '存在未回滚脏变更，先回滚再 cancel');
  }
  return accept(event, 'SCOPING', 'IDLE', 'cancelled');
}

function guardPlanLocked(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  const gaps = lockPlanGaps(snapshot);
  if (gaps.length > 0) {
    return reject('GUARD_BLOCKED', gaps.map((gap) => `${gap.code}: ${gap.detail}`).join('; '));
  }
  return accept(event, 'SCOPING', 'EXECUTING', null);
}

function transitionGuarded(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  switch (event.type) {
    case 'start_run':
      return guardStartRun(snapshot, event);
    case 'cancel':
      return guardCancel(snapshot, event);
    case 'pause_scoping':
      return guardPause(snapshot, event, 'SCOPING', event.reason);
    case 'plan_locked':
      return guardPlanLocked(snapshot, event);
    case 'amend_or_refine':
      return guardAmendOrRefine(snapshot, event);
    case 'unit_ready':
      return guardUnitReady(snapshot, event);
    case 'pause_or_stop':
      return guardPause(snapshot, event, 'EXECUTING', event.reason);
    case 'retry_or_advance':
      return guardRetryOrAdvance(snapshot, event);
    case 'refine_next_slice':
      return guardRefineNextSlice(snapshot, event);
    case 'breaker_or_redline':
      return guardPause(snapshot, event, 'VERIFYING', event.reason);
    case 'all_invariants_closed':
      return guardAllInvariantsClosed(snapshot, event);
    case 'resume_exec':
      return accept(event, 'PAUSED', 'EXECUTING', null);
    case 'resume_replan':
      return accept(event, 'PAUSED', 'SCOPING', null);
    case 'abort':
      return accept(event, 'PAUSED', 'IDLE', 'aborted');
  }
}

/** 穷举 14 边；源状态不匹配即 INVALID_TRANSITION。 */
export function transitionRun(snapshot: RunSnapshot, event: RunEvent): TransitionResult {
  const edge = FSM_EDGES.find((candidate) => candidate.event === event.type && candidate.from === snapshot.state);
  if (!edge) {
    return reject(
      'INVALID_TRANSITION',
      `${snapshot.state} 不接受 ${event.type}；可用：${allowedEventsFrom(snapshot.state).join(', ') || '无'}`,
    );
  }
  return transitionGuarded(snapshot, event);
}
