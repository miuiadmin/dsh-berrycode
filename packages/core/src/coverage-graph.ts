/**
 * 覆盖图、真相校验与不可变事件哈希链（Layer 0 纯函数）。
 * 契约见 .agents/plans/core/design.md §2 与 docs/ARCHITECTURE.md §4.1、§5.1。
 */
import type {
  AssessmentAuditReport,
  AssessVerdict,
  InvariantEvidence,
  OracleRecord,
  RequirementAuditItem,
  RequirementRecord,
  RunSnapshot,
  WorkUnitRecord,
} from './types.js';

/** 需要「单元 + 行为型 Oracle」双重绑定的需求类别（ARCHITECTURE §4.1）。 */
const AUDITED_REQ_KINDS: readonly string[] = ['REQ', 'EDGE', 'AMD', 'CLAR'];
/** 行为型 Oracle：真正可执行并产生行为证据的两类。 */
const BEHAVIORAL_ORACLE_KINDS: readonly string[] = ['unit', 'integration'];

const DOC_CONFIG_EXTENSIONS = ['.md', '.mdx', '.json', '.yaml', '.yml', '.toml', '.txt', '.ini', '.csv'];
export const GENESIS_HASH = '0'.repeat(64);

export function isDocOrConfigGlob(pattern: string): boolean {
  let p = pattern.trim();
  if (p.startsWith('!')) p = p.slice(1).trim();
  if (p.startsWith('./')) p = p.slice(2);
  if (p === '' || p.split(/[\\/]/).includes('..')) return false;
  if (p === 'AGENTS.md' || p === 'CLAUDE.md') return true;
  const lower = p.toLowerCase();
  return DOC_CONFIG_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** 纯文档/配置类单元：写域非空且全部落在文档或配置产物上。 */
export const isPureDocOrConfigUnit = (unit: WorkUnitRecord): boolean => unit.allowedWriteGlobs.length > 0 && unit.allowedWriteGlobs.every(isDocOrConfigGlob);

export interface RequirementCoverage {
  readonly reqId: string;
  readonly kind: string;
  readonly boundUnitIds: readonly string[];
  readonly boundOracleIds: readonly string[];
  readonly behavioralOracleIds: readonly string[];
  readonly pureDocOrConfig: boolean;
  readonly satisfied: boolean;
}

const isLiveUnit = (unit: WorkUnitRecord): boolean => unit.status !== 'retired';
const isLiveOracle = (oracle: OracleRecord): boolean => oracle.proofStatus !== 'retired';
const activeReqIds = (reqs: readonly RequirementRecord[]): Set<string> =>
  new Set(reqs.filter((r) => r.status === 'active').map((r) => r.reqId));
const isRequiredOracle = (o: OracleRecord, activeIds: ReadonlySet<string>): boolean =>
  isLiveOracle(o) && (o.kind === 'nongoal_guard' || o.kind === 'cross_exam' || o.reqIds.some((id) => activeIds.has(id)));
const findDetachedCodeUnits = (units: readonly WorkUnitRecord[], auditedIds: ReadonlySet<string>): readonly WorkUnitRecord[] =>
  units.filter((u) => isLiveUnit(u) && u.kind === 'task' && !isPureDocOrConfigUnit(u) && !u.reqIds.some((id) => auditedIds.has(id)));

export function auditTargets(snapshot: Pick<RunSnapshot, 'requirements'>): readonly RequirementRecord[] {
  return snapshot.requirements.filter((req) => req.status === 'active' && AUDITED_REQ_KINDS.includes(req.kind));
}

export function computeRequirementCoverage(
  snapshot: Pick<RunSnapshot, 'requirements' | 'units' | 'oracles'>,
): readonly RequirementCoverage[] {
  const units = snapshot.units.filter(isLiveUnit);
  const oracles = snapshot.oracles.filter(isLiveOracle);
  return auditTargets(snapshot).map((req) => {
    const boundUnits = units.filter((unit) => unit.reqIds.includes(req.reqId));
    const boundOracles = oracles.filter((oracle) => oracle.reqIds.includes(req.reqId));
    const behavioral = boundOracles.filter((oracle) => BEHAVIORAL_ORACLE_KINDS.includes(oracle.kind));
    const pureDocOrConfig = boundUnits.length > 0 && boundUnits.every(isPureDocOrConfigUnit);
    return {
      reqId: req.reqId,
      kind: req.kind,
      boundUnitIds: boundUnits.map((unit) => unit.unitId),
      boundOracleIds: boundOracles.map((oracle) => oracle.oracleId),
      behavioralOracleIds: behavioral.map((oracle) => oracle.oracleId),
      pureDocOrConfig,
      satisfied: pureDocOrConfig ? boundUnits.length > 0 : boundUnits.length > 0 && behavioral.length > 0,
    };
  });
}

export type LockPlanGapCode =
  | 'NO_ACTIVE_REQUIREMENTS'
  | 'REQ_WITHOUT_UNIT'
  | 'REQ_WITHOUT_BEHAVIORAL_ORACLE'
  | 'T3_NOT_CLARIFIED'
  | 'CURRENT_SLICE_IS_SKETCH'
  | 'SKETCH_REQ_SUPERSET_VIOLATION'
  | 'DETACHED_CODE_UNIT'
  | 'EMPTY_ALLOWED_WRITE_GLOBS'
  | 'DEPENDENCY_CYCLE';

export interface LockPlanGap { readonly code: LockPlanGapCode; readonly detail: string; }

/** 依赖环检测（Kahn）：返回处于环上或依赖成环的单元 id。 */
export function findDependencyCycles(units: readonly WorkUnitRecord[]): readonly string[] {
  const live = units.filter(isLiveUnit);
  const known = new Set(live.map((unit) => unit.unitId));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const unit of live) {
    const deps = unit.dependsOn.filter((dep) => known.has(dep));
    indegree.set(unit.unitId, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep);
      if (list) list.push(unit.unitId);
      else dependents.set(dep, [unit.unitId]);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of indegree) {
    if (deg === 0) queue.push(id);
  }
  const settled = new Set<string>();
  while (queue.length > 0) {
    const id = queue.pop() as string;
    settled.add(id);
    for (const next of dependents.get(id) ?? []) {
      const deg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  return live.map((unit) => unit.unitId).filter((id) => !settled.has(id));
}

/** 当前 Slice：未退役、未完成、`seq` 最小的 slice 单元。 */
export function currentSlice(snapshot: Pick<RunSnapshot, 'units'>): WorkUnitRecord | null {
  return snapshot.units.filter((unit) => isLiveUnit(unit) && unit.kind === 'slice' && unit.status !== 'done').sort((a, b) => a.seq - b.seq)[0] ?? null;
}

const findEmptyWriteGlobTasks = (units: readonly WorkUnitRecord[]): readonly WorkUnitRecord[] =>
  units.filter((u) => isLiveUnit(u) && u.kind === 'task' && !u.isSketch && u.allowedWriteGlobs.length === 0);

const sameStrList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

type IncomingMutationUnit = Pick<WorkUnitRecord, 'unitId'> &
  Partial<Pick<WorkUnitRecord, 'isSketch' | 'reqIds' | 'sketchReqIds'>>;

function findUnitMutationGap(
  existingReqs: readonly RequirementRecord[],
  existingUnits: readonly WorkUnitRecord[],
  incomingUnits: readonly IncomingMutationUnit[],
): string | null {
  const inactiveReqIds = new Set(existingReqs.filter((r) => r.status !== 'active').map((r) => r.reqId));
  const liveUnits = new Map(existingUnits.filter((u) => u.status !== 'retired').map((u) => [u.unitId, u]));
  for (const u of incomingUnits) {
    const prev = liveUnits.get(u.unitId);
    if (!prev) continue;
    if (prev.status === 'in_progress' || prev.status === 'verifying' || prev.status === 'done') {
      return `lock_plan cannot overwrite ${prev.status} unit ${u.unitId} without /berry amend retiring it first`;
    }
    if (!u.isSketch) continue;
    const prevReqs = [...new Set([...(prev.sketchReqIds ?? []), ...(prev.isSketch ? prev.reqIds : [])])];
    const incomingSet = new Set(u.reqIds ?? []);
    const dropped = prevReqs.filter((id) => !inactiveReqIds.has(id) && !incomingSet.has(id));
    if (dropped.length > 0) {
      return `lock_plan cannot drop sketch requirements of ${u.unitId} (${dropped.join(', ')}) without /berry amend`;
    }
  }
  return null;
}

function findReqUnitMutationGap(
  existingReqs: readonly RequirementRecord[],
  existingUnits: readonly WorkUnitRecord[],
  incomingReqs: readonly Pick<RequirementRecord, 'reqId' | 'kind' | 'forbiddenGlobs'>[],
  incomingUnits: readonly IncomingMutationUnit[],
): string | null {
  const activeReqs = new Map(existingReqs.filter((r) => r.status === 'active').map((r) => [r.reqId, r]));
  for (const r of incomingReqs) {
    const prev = activeReqs.get(r.reqId);
    if (!prev) continue;
    if (r.kind !== prev.kind) return `lock_plan cannot change kind of ${r.reqId} (${prev.kind} -> ${r.kind}) without /berry amend`;
    const nextSet = new Set(r.forbiddenGlobs ?? []);
    const missing = (prev.forbiddenGlobs ?? []).filter((g) => !nextSet.has(g));
    if (missing.length > 0) return `lock_plan cannot shrink forbiddenGlobs of ${r.reqId} (${missing.join(', ')}) without /berry amend`;
  }
  return findUnitMutationGap(existingReqs, existingUnits, incomingUnits);
}

/** Rejects mutating active req kinds/forbiddenGlobs, shrinking sketch reqs, or overwriting active/done units/proven oracles. */
export function findLockPlanMutationGap(input: {
  readonly existingReqs: readonly RequirementRecord[];
  readonly existingUnits: readonly WorkUnitRecord[];
  readonly existingOracles: readonly (OracleRecord & { readonly lockedTestPaths?: readonly string[] })[];
  readonly incomingReqs: readonly Pick<RequirementRecord, 'reqId' | 'kind' | 'forbiddenGlobs'>[];
  readonly incomingUnits: readonly IncomingMutationUnit[];
  readonly incomingOracles: readonly { readonly oracleId: string; readonly argv: readonly string[]; readonly lockedTestPaths?: readonly string[] }[];
}): string | null {
  const reqUnitGap = findReqUnitMutationGap(input.existingReqs, input.existingUnits, input.incomingReqs, input.incomingUnits);
  if (reqUnitGap) return reqUnitGap;
  const liveOracles = new Map(input.existingOracles.filter((o) => o.proofStatus !== 'retired').map((o) => [o.oracleId, o]));
  for (const o of input.incomingOracles) {
    const prev = liveOracles.get(o.oracleId);
    if (!prev) continue;
    if (prev.proofStatus === 'proven') return `lock_plan cannot overwrite proven oracle ${o.oracleId} without /berry amend retiring it first`;
    if (!sameStrList(o.argv, prev.argv) || !sameStrList(o.lockedTestPaths ?? [], prev.lockedTestPaths ?? [])) {
      return `lock_plan cannot mutate argv or lockedTestPaths of ${o.oracleId} without /berry amend`;
    }
  }
  return null;
}

/** Preserves existing sketchReqIds from SQLite/memory when re-locking after restart. */
export function inheritSketchReqIds<T extends Pick<WorkUnitRecord, 'unitId' | 'sketchReqIds'>>(
  incoming: readonly T[],
  existingUnits: readonly WorkUnitRecord[],
  memSketchReqIds?: ReadonlyMap<string, readonly string[]>,
  runId = '',
): T[] {
  const byId = new Map(existingUnits.map((u) => [u.unitId, u]));
  return incoming.map((u) => {
    if (u.sketchReqIds?.length) return u;
    const prev = byId.get(u.unitId);
    if (prev?.status === 'retired') return u;
    const inherited = prev?.sketchReqIds?.length
      ? prev.sketchReqIds
      : prev?.isSketch
        ? prev.reqIds
        : memSketchReqIds?.get(`${runId}:${u.unitId}`);
    return inherited?.length ? { ...u, sketchReqIds: [...inherited] } : u;
  });
}

/** `lock_plan` 的确定性守卫；空数组即通过。 */
export function lockPlanGaps(snapshot: RunSnapshot): readonly LockPlanGap[] {
  const gaps: LockPlanGap[] = [];
  const coverages = computeRequirementCoverage(snapshot);
  if (coverages.length === 0) gaps.push({ code: 'NO_ACTIVE_REQUIREMENTS', detail: '无活跃需求，空集禁止锁盘' });
  for (const c of coverages) {
    if (c.boundUnitIds.length === 0) gaps.push({ code: 'REQ_WITHOUT_UNIT', detail: `${c.reqId} 未绑定任何单元` });
    if (!c.satisfied && c.behavioralOracleIds.length === 0) {
      gaps.push({ code: 'REQ_WITHOUT_BEHAVIORAL_ORACLE', detail: `${c.reqId} 缺行为型 Oracle（unit/integration）` });
    }
  }
  if (snapshot.tier >= 3 && !snapshot.ultracodeClarified) {
    gaps.push({ code: 'T3_NOT_CLARIFIED', detail: 'T3 未完成一次性澄清（ultracode_clarified = 0）' });
  }
  const slice = currentSlice(snapshot);
  if (slice?.isSketch) gaps.push({ code: 'CURRENT_SLICE_IS_SKETCH', detail: `当前 Slice ${slice.unitId} 仍为 sketch` });
  const activeIds = activeReqIds(snapshot.requirements);
  const auditedIds = new Set(coverages.map((c) => c.reqId));
  for (const unit of snapshot.units) {
    if (!isLiveUnit(unit) || unit.isSketch || !unit.sketchReqIds?.length) continue;
    const missing = unit.sketchReqIds.filter((reqId) => activeIds.has(reqId) && !unit.reqIds.includes(reqId));
    if (missing.length > 0) {
      gaps.push({
        code: 'SKETCH_REQ_SUPERSET_VIOLATION',
        detail: `${unit.unitId} 细化后丢了 Sketch 需求：${missing.join(', ')}`,
      });
    }
  }
  for (const unit of findDetachedCodeUnits(snapshot.units, auditedIds)) {
    gaps.push({ code: 'DETACHED_CODE_UNIT', detail: `代码单元 ${unit.unitId} 未绑定任何活跃受审需求` });
  }
  for (const unit of findEmptyWriteGlobTasks(snapshot.units)) {
    gaps.push({
      code: 'EMPTY_ALLOWED_WRITE_GLOBS',
      detail: `工作单元 ${unit.unitId} 必须声明非空 allowedWriteGlobs`,
    });
  }
  const cycles = findDependencyCycles(snapshot.units);
  if (cycles.length > 0) gaps.push({ code: 'DEPENDENCY_CYCLE', detail: `依赖成环或悬挂：${cycles.join(', ')}` });
  return gaps;
}

export interface InvariantReport {
  readonly i1RequirementToProof: boolean;
  readonly i2NoDrift: boolean;
  readonly i3NoSlop: boolean;
  readonly i4Architecture: boolean;
  readonly i5Sustainability: boolean;
  readonly allClosed: boolean;
  readonly uncoveredReqIds: readonly string[];
}

export const isOracleProvenAndFresh = (o: OracleRecord, workspaceTreeEpoch = 0): boolean =>
  o.proofStatus === 'proven' && o.provenEpoch !== null && o.provenEpoch >= Math.max(o.dirtyEpoch, workspaceTreeEpoch);

/** 需求证明的唯一判定源：core 不变量、宿主投影摘要与 CLI 冷读都必须走这里，避免三处各写一份谓词。 */
export function computeRequirementProof(
  requirements: readonly RequirementRecord[],
  units: readonly WorkUnitRecord[],
  oracles: readonly OracleRecord[],
  workspaceTreeEpoch = 0,
): {
  readonly coverages: readonly RequirementCoverage[];
  readonly provenReqs: number;
  readonly totalReqs: number;
  readonly staleOracles: number;
  readonly uncoveredReqIds: readonly string[];
} {
  const coverages = computeRequirementCoverage({ requirements, units, oracles });
  const done = units.filter((u) => u.status === 'done');
  const live = oracles.filter(isLiveOracle);
  const uncovered: string[] = [];
  for (const c of coverages) {
    const bound = live.filter((o) => o.reqIds.includes(c.reqId));
    const hasDoneUnit = done.some((u) => u.reqIds.includes(c.reqId));
    const allBoundFresh = bound.every((o) => isOracleProvenAndFresh(o, workspaceTreeEpoch));
    const hasFreshBehavioral =
      c.pureDocOrConfig ||
      bound.some((o) => BEHAVIORAL_ORACLE_KINDS.includes(o.kind) && isOracleProvenAndFresh(o, workspaceTreeEpoch));
    if (!(c.satisfied && hasDoneUnit && allBoundFresh && hasFreshBehavioral)) {
      uncovered.push(c.reqId);
    }
  }
  const staleOracles = live.filter(
    (o) => o.proofStatus === 'stale_by_ripple' || (o.proofStatus === 'proven' && !isOracleProvenAndFresh(o, workspaceTreeEpoch)),
  ).length;
  return {
    coverages,
    provenReqs: coverages.length - uncovered.length,
    totalReqs: coverages.length,
    staleOracles,
    uncoveredReqIds: uncovered,
  };
}

export function computeInvariants(snapshot: RunSnapshot): InvariantReport {
  const liveOracles = snapshot.oracles.filter(isLiveOracle);
  const { coverages, uncoveredReqIds: uncovered } = computeRequirementProof(
    snapshot.requirements,
    snapshot.units,
    snapshot.oracles,
    snapshot.workspaceTreeEpoch,
  );
  const activeIds = activeReqIds(snapshot.requirements);
  const auditedIds = new Set(coverages.map((c) => c.reqId));
  const hasDetachedCodeUnit = findDetachedCodeUnits(snapshot.units, auditedIds).length > 0;
  const unrefinedSketches = snapshot.units.filter((u) => isLiveUnit(u) && u.kind === 'slice' && u.isSketch);
  const hasUnrefinedSketch = unrefinedSketches.length > 0;
  const allRequiredOraclesFresh = liveOracles
    .filter((o) => isRequiredOracle(o, activeIds))
    .every((o) => isOracleProvenAndFresh(o, snapshot.workspaceTreeEpoch));
  const i1 =
    coverages.length > 0 &&
    uncovered.length === 0 &&
    !hasDetachedCodeUnit &&
    !hasUnrefinedSketch &&
    allRequiredOraclesFresh &&
    snapshot.pendingAmendments === 0;
  const { controlPlaneOk: i2, antiSlopOk: i3, architectureOk: i4, ledgerOk: i5 }: InvariantEvidence =
    snapshot.invariantEvidence;
  const uncoveredReqIds = hasUnrefinedSketch
    ? [...uncovered, `I-SKETCH: unrefined sketch slice(s) remain (${unrefinedSketches.map((u) => u.unitId).join(', ')})`]
    : uncovered;
  return {
    i1RequirementToProof: i1,
    i2NoDrift: i2,
    i3NoSlop: i3,
    i4Architecture: i4,
    i5Sustainability: i5,
    allClosed: i1 && i2 && i3 && i4 && i5,
    uncoveredReqIds,
  };
}

export interface TruthVerification {
  readonly verdict: AssessVerdict;
  readonly declaredVerdict: AssessVerdict;
  readonly overridden: boolean;
  readonly blockingGaps: readonly string[];
  readonly uncoveredReqIds: readonly string[];
}

function collectOracleTruthGaps(
  oracles: readonly OracleRecord[],
  activeIds: ReadonlySet<string>,
  workspaceTreeEpoch: number,
): string[] {
  const gaps: string[] = [];
  for (const oracle of oracles) {
    if (!isRequiredOracle(oracle, activeIds)) continue;
    if (oracle.proofStatus !== 'proven') {
      gaps.push(`Oracle ${oracle.oracleId} 未 proven（${oracle.proofStatus}）`);
      continue;
    }
    if (oracle.provenEpoch === null || oracle.provenEpoch < Math.max(oracle.dirtyEpoch, workspaceTreeEpoch)) {
      gaps.push(
        `Oracle ${oracle.oracleId} 已过期（proven=${oracle.provenEpoch} dirty=${oracle.dirtyEpoch} tree=${workspaceTreeEpoch}）`,
      );
    }
  }
  return gaps;
}

function collectReportAuditGaps(report: AssessmentAuditReport): string[] {
  const gaps: string[] = [];
  if (report.evidenceAudit?.allOraclesProvenAndFresh === false) gaps.push('evidenceAudit 自报 Oracle 不新鲜');
  if (report.evidenceAudit?.antiSlopClean === false) gaps.push('evidenceAudit 自报反注水未通过');
  if (report.architectureHealth?.status === 'DEGRADED') gaps.push('architectureHealth 状态为 DEGRADED');
  const blocking = report.evidenceAudit?.blockingFindings ?? [];
  if (blocking.length > 0) gaps.push(`evidenceAudit 阻断项：${blocking.join('; ')}`);
  if ((report.planMandatedDefects ?? []).length > 0) gaps.push('存在 planMandatedDefects');
  if ((report.remediationTasks ?? []).length > 0) gaps.push('存在未清 remediationTasks');
  return gaps;
}

/**
 * 四重物理证明 P3：以 SQLite 真相覆写 LLM 合成 verdict。
 * 空审计数组、缺项、非 VERIFIED_100、过期 Oracle 与遗留缺陷一律覆写为 REMEDIATION_REQUIRED。
 */
export function verifyAssessmentTruth(
  activeReqs: readonly RequirementRecord[],
  oracles: readonly OracleRecord[],
  report: AssessmentAuditReport,
  workspaceTreeEpoch = 0,
): TruthVerification {
  const targets = activeReqs.filter((req) => req.status === 'active' && AUDITED_REQ_KINDS.includes(req.kind));
  const activeIds = activeReqIds(activeReqs);
  const gaps: string[] = [];
  const audit: readonly RequirementAuditItem[] = report.requirementAudit;
  if (targets.length === 0) gaps.push('无活跃需求，空集禁止闭环');
  if (audit.length === 0) gaps.push('requirementAudit 为空数组，无法证明任何需求');

  const auditedIds = new Set(audit.map((item) => item.reqId));
  const uncovered = targets.map((req) => req.reqId).filter((reqId) => !auditedIds.has(reqId));
  if (uncovered.length > 0) gaps.push(`需求未被审计：${uncovered.join(', ')}`);

  const targetIds = new Set(targets.map((req) => req.reqId));
  for (const item of audit) {
    if (!targetIds.has(item.reqId)) continue;
    if (item.status !== 'VERIFIED_100') gaps.push(`${item.reqId} 状态为 ${item.status}`);
  }

  gaps.push(...collectOracleTruthGaps(oracles, activeIds, workspaceTreeEpoch));
  gaps.push(...collectReportAuditGaps(report));

  const overridden = gaps.length > 0 && report.verdict !== 'PAUSE_FOR_HUMAN';
  return {
    verdict: overridden ? 'REMEDIATION_REQUIRED' : report.verdict,
    declaredVerdict: report.verdict,
    overridden,
    blockingGaps: gaps,
    uncoveredReqIds: uncovered,
  };
}

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(input: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return out;
}

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

/** 纯 TS SHA-256（Layer 0 禁用 node:crypto）。 */
export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
  bytes.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = (
        ((bytes[j] as number) << 24) |
        ((bytes[j + 1] as number) << 16) |
        ((bytes[j + 2] as number) << 8) |
        (bytes[j + 3] as number)
      ) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] as number;
      const w2 = w[i - 2] as number;
      const s0 = (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
    }
    let a = h[0] as number;
    let b = h[1] as number;
    let c = h[2] as number;
    let d = h[3] as number;
    let e = h[4] as number;
    let f = h[5] as number;
    let g = h[6] as number;
    let hh = h[7] as number;
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + s1 + ch + (K256[i] as number) + (w[i] as number)) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = ((h[0] as number) + a) >>> 0;
    h[1] = ((h[1] as number) + b) >>> 0;
    h[2] = ((h[2] as number) + c) >>> 0;
    h[3] = ((h[3] as number) + d) >>> 0;
    h[4] = ((h[4] as number) + e) >>> 0;
    h[5] = ((h[5] as number) + f) >>> 0;
    h[6] = ((h[6] as number) + g) >>> 0;
    h[7] = ((h[7] as number) + hh) >>> 0;
  }
  let hex = '';
  for (let i = 0; i < 8; i += 1) hex += (h[i] as number).toString(16).padStart(8, '0');
  return hex;
}

/** events 表不可变链：sha256(prev_event_hash || kind || payload_json)。 */
export function computeEventHash(prevHash: string, kind: string, payloadJson: string): string { return sha256Hex(prevHash + kind + payloadJson); }

/** 链上一项的最小投影：kind + payload_json（哈希输入）+ 已存储的 event_hash。 */
export interface EventHashEntry {
  readonly kind: string;
  readonly payloadJson: string;
  readonly eventHash: string;
}

/**
 * 三态结论：
 * - `valid`：非空且逐条复算一致；
 * - `unverified`：0 条事件——空集没有可复算的输入，任何人都能得到 GENESIS 头，恒自洽，因此不算「通过」；
 * - `broken`：第 `brokenAtIndex` 项与复算结果不符。
 */
export type EventChainCheck =
  | { readonly ok: true; readonly status: 'valid'; readonly headHash: string }
  | { readonly ok: false; readonly status: 'unverified'; readonly count: 0 }
  | { readonly ok: false; readonly status: 'broken'; readonly brokenAtIndex: number; readonly expected: string; readonly actual: string };

/** 逐条复算并校验 events 不可变哈希链；空集不判通过（见 `EventChainCheck` 三态说明）。 */
export function verifyEventHashChain(entries: readonly EventHashEntry[], initialPrevHash: string = GENESIS_HASH): EventChainCheck {
  if (entries.length === 0) return { ok: false, status: 'unverified', count: 0 };
  let prev = initialPrevHash;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] as EventHashEntry;
    const expected = computeEventHash(prev, entry.kind, entry.payloadJson);
    if (entry.eventHash !== expected) return { ok: false, status: 'broken', brokenAtIndex: i, expected, actual: entry.eventHash };
    prev = expected;
  }
  return { ok: true, status: 'valid', headHash: prev };
}

/** 跨轮返工指纹：sha256(sorted(reqId + ':' + status + ':' + normalizedGap))。 */
export function computeGapSignature(items: readonly RequirementAuditItem[]): string {
  const lines = items.map((item) => `${item.reqId}:${item.status}:${item.gap.trim().replace(/\s+/g, ' ').toLowerCase()}`).sort();
  return sha256Hex(lines.join('\n'));
}
