/** Layer 2 宿主运行时状态与 Cordis `berrycode` 服务实现（packages/dsh-host）。契约依据：.agents/plans/dsh-host/design.md §2 & §4、docs/ARCHITECTURE.md §3.3。 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { computeRequirementCoverage, isOracleProvenAndFresh, transitionRun, type BerrycodeAnalyzerExt, type BerrycodeGuardExt, type BerrycodeService, type BerrycodeVerifierExt, type BudgetSnapshot, type InvariantEvidence, type OracleRecord, type PauseReason, type RequirementRecord, type RunEvent, type RunProjectionSummary, type RunRecord, type RunSnapshot, type RunState, type RunTier, type WorkUnitRecord, type WorkspaceSlotPort } from '@berrycode/core';
import { canonWs, ControlPlaneTamperedError, type SqliteStateStore } from '@berrycode/engines';
export type ChildGuardPolicy = 'readonly' | 'r1_r4';
export interface SessionRunBinding { readonly runId: string; readonly workspaceRoot: string; readonly tier: RunTier; readonly latchedTools: readonly string[]; }
export interface HumanAmendToken { readonly token: string; readonly issuedAt: number; readonly note: string; }
export interface PreflightReceipt { readonly runId: string; readonly workflowId: string; readonly blockingQuestionCount: number; readonly blockingQuestionIds?: readonly string[]; readonly blockingQuestionOptions?: Readonly<Record<string, readonly string[]>>; readonly autoResolvedDecisions?: readonly { readonly topic: string; readonly decision: string; readonly evidence: string }[]; readonly completedAt: number; }
export interface ClarificationAnswer { readonly questionId: string; readonly answer: string; }
export interface BerrycodeRuntimeStateOptions { readonly ablated?: boolean; readonly now?: () => number; }
const EMPTY_TOOLS: readonly string[] = Object.freeze([]);
const T2_TOOLS: readonly string[] = Object.freeze(['berry_plan', 'berry_step']);
const T3_TOOLS: readonly string[] = Object.freeze(['berry_plan', 'berry_step', 'berry_recall']);
const PAUSE_REASONS: ReadonlySet<string> = new Set<PauseReason>([
  'BUDGET_EXCEEDED', 'CONTROL_PLANE_TAMPERED', 'UNCLOSED_RUN_STALL', 'FLAKY_STORM_EXCEEDED', 'INFRA_UNHEALTHY', 'REMEDIATION_LIMIT_REACHED', 'R3_BREAKER', 'C5_DEADLOCK',
  'PHYSICAL_REDLINE', 'PREFLIGHT_FAILED', 'CLARIFICATION_TIMEOUT', 'HUMAN_PAUSE', ]);
const isPauseReason = (v: unknown): v is PauseReason => typeof v === 'string' && PAUSE_REASONS.has(v);
/** 按 Run 档位计算单向锁存工具清单：T0/T1=[]、T2=2 工具、T3=3 工具。 */
export function latchedToolsForTier(tier: RunTier): readonly string[] { return tier === 2 ? T2_TOOLS : tier === 3 ? T3_TOOLS : EMPTY_TOOLS; }
export interface RunSnapshotOptions {
  readonly cleanWorkspace?: boolean; readonly activeUnitHasDiff?: boolean; readonly humanAmendAuthorized?: boolean;
  readonly backgroundWriters?: number; readonly remediationRounds?: number; readonly maxRemediationRounds?: number;
  readonly duplicateGapDetected?: boolean; readonly lastAssessEpoch?: number | null;
  readonly budget?: BudgetSnapshot; readonly invariantEvidence?: Partial<InvariantEvidence>;
}
/** 由 Run 与记录集构造 FSM 纯输入快照；调用方仅覆盖自身语义相关字段。 */
export function buildRunSnapshot(run: RunRecord, requirements: readonly RequirementRecord[], units: readonly WorkUnitRecord[], oracles: readonly OracleRecord[], overrides: RunSnapshotOptions = {}): RunSnapshot {
  return {
    runId: run.runId, tier: run.tier, state: run.state, outcome: run.outcome, workspaceTreeEpoch: run.workspaceTreeEpoch,
    objectiveRevision: run.objectiveRevision, ultracodeClarified: run.ultracodeClarified, humanAmendAuthorized: overrides.humanAmendAuthorized ?? false,
    activeUnitId: run.activeUnitId, activeUnitHasDiff: overrides.activeUnitHasDiff ?? false, cleanWorkspace: overrides.cleanWorkspace ?? true,
    backgroundWriters: overrides.backgroundWriters ?? 0, pendingFirewallRollbacks: 0, pendingAmendments: 0,
    unitsDoneSinceAssess: run.unitsDoneSinceAssess, remediationRounds: overrides.remediationRounds ?? run.remediationRounds, maxRemediationRounds: overrides.maxRemediationRounds ?? 3,
    lastAssessEpoch: overrides.lastAssessEpoch === undefined ? run.lastAssessEpoch : overrides.lastAssessEpoch, lastAssessVerdict: run.lastAssessVerdict,
    ...(overrides.duplicateGapDetected === undefined ? {} : { duplicateGapDetected: overrides.duplicateGapDetected }),
    budget: overrides.budget ?? { maxUsd: run.maxBudgetUsd, spentUsd: run.spentUsd, maxTokens: null, spentTokens: run.spentTokens, maxHours: run.maxHours, elapsedHours: Math.max(0, (Date.now() - run.startedAt) / 3_600_000) },
    requirements, units, oracles,
    invariantEvidence: { controlPlaneOk: true, antiSlopOk: true, architectureOk: true, ledgerOk: true, attestationOk: run.tier < 3, ...overrides.invariantEvidence },
  };
}
/** 幂等将活跃 Run 置为 PAUSED 并落 transition 事件；`bestEffort` 为停机兜底模式（任意错误直写状态库）。 */
export function pauseRunInStore(state: BerrycodeRuntimeState, store: SqliteStateStore | undefined, runId: string, reason: PauseReason, meta: Record<string, unknown> = {}, bestEffort = false): boolean {
  if (!store) { if (reason !== 'CONTROL_PLANE_TAMPERED' && state.pauseReasons.has(runId)) return false; state.pauseReasons.set(runId, reason); return true; }
  let transitioned = false, alreadyPaused = false;
  try {
    store.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      // W99：`reason === 'CONTROL_PLANE_TAMPERED'` 时绝不能因为「当前状态是 IDLE」就跳过——攻击者伪造的
      // IDLE+completed 正是要修复的形态（否则伪造完成会原地保留，用户看到 run 已结束）。
      if (!run || (run.state === 'IDLE' && reason !== 'CONTROL_PLANE_TAMPERED') || (run.state === 'PAUSED' && reason !== 'CONTROL_PLANE_TAMPERED')) return;
      if (run.state === 'PAUSED') { alreadyPaused = true; return; }
      // W99：伪造的 IDLE 行不在任何合法 FSM 起点上（`IDLE` 只接受 `start_run`），迁移必然 INVALID_TRANSITION；
      // 此时按"控制面已被篡改"直接落库为 PAUSED，否则攻击者伪造的文件结束态会原地保留。
      if (run.state === 'IDLE') { tx.updateRunState(runId, 'PAUSED', null); tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'IDLE', to: 'PAUSED', reason, pauseReason: reason, forgedStateRepaired: true, ...meta })); transitioned = true; return; }
      const ev: RunEvent = run.state === 'SCOPING' ? { type: 'pause_scoping', reason } : run.state === 'VERIFYING' ? { type: 'breaker_or_redline', reason } : { type: 'pause_or_stop', reason };
      const tr = transitionRun(buildRunSnapshot(run, tx.listRequirements(runId), tx.listUnits(runId), tx.listOracles(runId), { invariantEvidence: { attestationOk: false } }), ev);
      if (!tr.ok) return;
      tx.updateRunState(runId, tr.to, tr.outcome);
      tx.appendEvent(runId, 'transition', JSON.stringify({ event: tr.event, from: tr.from, to: tr.to, reason, pauseReason: reason, ...meta }));
      transitioned = true;
    });
  } catch (err) {
    if (!bestEffort && !(err instanceof ControlPlaneTamperedError) && (err as { code?: unknown } | null)?.code !== 'CONTROL_PLANE_TAMPERED') return false;
    if (reason === 'CONTROL_PLANE_TAMPERED') state.pauseReasons.set(runId, reason);
    // W99：兜底直写必须能修复「被伪造为 IDLE 的活跃行」——原先的 `AND state!='IDLE'` 让伪造完成原地保留。
    // 非 TAMPER 的兜底仍只作用于活跃行（不把已自然结束的 run 翻成 PAUSED）。
    if (store.dbPath && store.dbPath !== ':memory:') { let db: DatabaseSync | undefined; try { db = new DatabaseSync(store.dbPath); const sql = reason === 'CONTROL_PLANE_TAMPERED' ? "UPDATE runs SET state='PAUSED',outcome=NULL,updated_at=? WHERE run_id=?" : "UPDATE runs SET state='PAUSED',outcome=NULL,updated_at=? WHERE run_id=? AND state!='IDLE'"; const changes = Number(db.prepare(sql).run(Date.now(), runId).changes); if (changes === 0) return false; } catch { return false; } finally { db?.close(); } state.pauseReasons.set(runId, reason); return true; }
    return false;
  }
  if (transitioned || alreadyPaused) state.pauseReasons.set(runId, reason);
  return transitioned;
}
/** HMR `'replacement'` 可保活的宿主内存状态容器；仅 `'removal'` 释放底层 SQLite 句柄。 */
export class BerrycodeRuntimeState {
  readonly sessionToRun = new Map<string, SessionRunBinding>(); readonly childToRootSession = new Map<string, string>();
  readonly childAgentToSession = new Map<string, string>(); readonly childPolicies = new Map<string, ChildGuardPolicy>();
  readonly pendingHumanAmendTokens = new Map<string, HumanAmendToken>(); readonly pendingHumanDebtTokens = new Map<string, Set<string>>();
  readonly preflightReceipts = new Map<string, PreflightReceipt>(); readonly clarificationAnswers = new Map<string, readonly ClarificationAnswer[]>();
  readonly activeBackgroundWriters = new Map<string, Set<string>>(); readonly turnStopInterventions = new Map<string, number>(); readonly liveWorkspaceWriters = new Map<string, Set<string>>(); readonly seededWriters = new Map<string, Set<string>>();
  readonly stores = new Map<string, SqliteStateStore>(); readonly pauseReasons = new Map<string, PauseReason>();
  readonly reuseCatalogs = new Map<string, string>(); readonly runWipBaselines = new Map<string, readonly string[]>();
  readonly #runClearedListeners = new Set<(runId: string) => void>();
  ablated: boolean; readonly #now: () => number;
  constructor(options: BerrycodeRuntimeStateOptions = {}) { this.ablated = options.ablated ?? false; this.#now = options.now ?? (() => Date.now()); }
  /** 仅允许由 `/berry amend` 命令签发一次性人类修订令牌。 */
  issueHumanAmendToken(runId: string, note: string): HumanAmendToken {
    const entry: HumanAmendToken = Object.freeze({ token: randomUUID(), issuedAt: this.#now(), note }); this.pendingHumanAmendTokens.set(runId, entry);
    return entry; }
  /** 单次消费人类修订令牌：存在则删除并返回 true，否则返回 false。 */
  consumeHumanAmendToken(runId: string): boolean { return this.pendingHumanAmendTokens.delete(runId); }
  hasHumanAmendToken(runId: string): boolean { return this.pendingHumanAmendTokens.has(runId); }
  issueHumanDebtRetireToken(runId: string, noteId: string): void { const s = this.pendingHumanDebtTokens.get(runId) ?? new Set<string>(); s.add(noteId); this.pendingHumanDebtTokens.set(runId, s); }
  consumeHumanDebtRetireToken(runId: string, noteId: string): boolean { return this.pendingHumanDebtTokens.get(runId)?.delete(noteId) ?? false; }
  /** 为会话单向锁存 Run 与工具面：显式清除前不可中途改写已锁存工具集；启动即播入工作区已有 PTY/后台写者（Run 前启动的壳也计入）。 */
  latchSessionRun(sessionId: string, runId: string, workspaceRoot: string, tier: RunTier): SessionRunBinding {
    const existing = this.sessionToRun.get(sessionId); if (existing) return existing;
    const binding: SessionRunBinding = Object.freeze({ runId, workspaceRoot, tier, latchedTools: latchedToolsForTier(tier) }); this.sessionToRun.set(sessionId, binding);
    const seed = [...(this.liveWorkspaceWriters.get(canonWs(workspaceRoot)) ?? []), ...(this.liveWorkspaceWriters.get('') ?? [])];
    if (seed.length > 0) { const writers = this.activeBackgroundWriters.get(runId) ?? new Set<string>(); for (const id of seed) writers.add(id); this.activeBackgroundWriters.set(runId, writers); this.seededWriters.set(runId, new Set(seed)); }
    return binding; }
  /** 记录宿主已观测到的工作区 PTY/后台作业 id；工作区未知时归入 '' 并按 fail-closed 播入所有 Run。 */
  noteWorkspaceWriter(workspaceRoot: string | undefined, id: string): void { const k = canonWs(workspaceRoot ?? ''), s = this.liveWorkspaceWriters.get(k) ?? new Set<string>(); s.add(id); this.liveWorkspaceWriters.set(k, s); }
  /** job/settled 以同一身份键从全部 Run 与工作区活跃写者集移除；结算后不再阻塞后续 Run。 */
  settleWriters(keys: readonly string[]): void {
    for (const writers of this.activeBackgroundWriters.values()) for (const k of keys) writers.delete(k);
    for (const [ws, writers] of this.liveWorkspaceWriters) { for (const k of keys) writers.delete(k); if (writers.size === 0) this.liveWorkspaceWriters.delete(ws); }
  }
  onRunCleared(cb: (runId: string) => void): () => void { this.#runClearedListeners.add(cb); return () => { this.#runClearedListeners.delete(cb); }; }

  #walkRoot(id: string, stopAtActive: boolean): string {
    let cur = id; const seen = new Set<string>();
    while (!seen.has(cur)) { seen.add(cur); if (stopAtActive && this.sessionToRun.has(cur)) return cur; const p = this.childToRootSession.get(cur); if (!p || p === cur) break; cur = p; }
    return cur;
  }

  /** Run 完结/取消/中止后清除会话锁存并回收该 Run 的无引用瞬态表项。 */
  clearSessionRun(sessionId: string): boolean {
    const existing = this.sessionToRun.get(sessionId); if (!existing) return false;
    this.sessionToRun.delete(sessionId); const activeSids = new Set<string>(), desc = new Set<string>();
    for (const [aid, sid] of this.childAgentToSession) if (this.sessionToRun.has(this.#walkRoot(aid, true))) activeSids.add(sid);
    for (const k of this.childToRootSession.keys()) if (this.#walkRoot(k, true) === sessionId) desc.add(k);
    for (const [aid, sid] of this.childAgentToSession) {
      const ao = this.#walkRoot(aid, true), so = this.#walkRoot(sid, true);
      if (ao === sessionId) { desc.add(aid); if (sid !== sessionId && !this.sessionToRun.has(so) && !this.childToRootSession.has(sid) && !activeSids.has(sid)) desc.add(sid); }
      else if (so === sessionId && !this.sessionToRun.has(ao) && !this.childToRootSession.has(aid) && !activeSids.has(aid)) { desc.add(aid); if (sid !== sessionId) desc.add(sid); }
    }
    for (const k of desc) { this.childToRootSession.delete(k); this.childAgentToSession.delete(k); this.childPolicies.delete(k); }
    if (![...this.sessionToRun.values()].some((b) => b.runId === existing.runId)) {
      const writers = this.activeBackgroundWriters.get(existing.runId), seeded = this.seededWriters.get(existing.runId);
      if (writers) for (const id of writers) if (!seeded?.has(id)) for (const live of this.liveWorkspaceWriters.values()) live.delete(id);
      for (const m of [this.pendingHumanAmendTokens, this.pendingHumanDebtTokens, this.preflightReceipts, this.clarificationAnswers, this.activeBackgroundWriters, this.turnStopInterventions, this.pauseReasons, this.reuseCatalogs, this.runWipBaselines, this.seededWriters]) m.delete(existing.runId);
      for (const cb of [...this.#runClearedListeners]) { try { cb(existing.runId); } catch { /* ignore */ } }
    }
    return true;
  }

  getLatchedTools(sessionId: string): readonly string[] { return this.sessionToRun.get(sessionId)?.latchedTools ?? EMPTY_TOOLS; }
  /** 沿子代理会话链向上溯源至根会话（cycle-safe）。 */
  resolveRootSession(sessionId: string): string { return this.#walkRoot(sessionId, false); }

  /** 关闭并清空所有已打开的仓外 SQLite 句柄。 */
  disposeAllStores(): void { for (const s of new Set(this.stores.values())) { try { s.close(); } catch { /* closed */ } } this.stores.clear(); }
}
function registerById<T extends { readonly id: string }>(map: Map<string, T>, ext: T): () => void { map.set(ext.id, ext); return () => { if (map.get(ext.id) === ext) map.delete(ext.id); }; }

/** Cordis `provide = ['berrycode']` 服务实现。 */
export class BerrycodeServiceImpl implements BerrycodeService {
  readonly #state: BerrycodeRuntimeState;
  readonly #guards = new Map<string, BerrycodeGuardExt>();
  readonly #verifiers = new Map<string, BerrycodeVerifierExt>();
  readonly #analyzers = new Map<string, BerrycodeAnalyzerExt>();
  readonly #workspaceSlots: WorkspaceSlotPort[] = [];

  constructor(runtimeState: BerrycodeRuntimeState) { this.#state = runtimeState; }
  registerGuard(ext: BerrycodeGuardExt): () => void { return registerById(this.#guards, ext); }
  registerVerifier(ext: BerrycodeVerifierExt): () => void { return registerById(this.#verifiers, ext); }
  registerAnalyzer(ext: BerrycodeAnalyzerExt): () => void { return registerById(this.#analyzers, ext); }
  registerWorkspaceSlot(ext: WorkspaceSlotPort): () => void {
    this.#workspaceSlots.push(ext); let disposed = false;
    return () => { if (disposed) return; disposed = true; const idx = this.#workspaceSlots.lastIndexOf(ext); if (idx >= 0) this.#workspaceSlots.splice(idx, 1); };
  }
  getGuards(): readonly BerrycodeGuardExt[] { return Object.freeze([...this.#guards.values()]); }
  getVerifiers(): readonly BerrycodeVerifierExt[] { return Object.freeze([...this.#verifiers.values()]); }
  getAnalyzers(): readonly BerrycodeAnalyzerExt[] { return Object.freeze([...this.#analyzers.values()]); }
  getWorkspaceSlot(): WorkspaceSlotPort | null { return this.#workspaceSlots[this.#workspaceSlots.length - 1] ?? null; }

  #resolvePauseReason(runId: string, state: RunState, store: SqliteStateStore): PauseReason | null {
    if (state !== 'PAUSED') return null;
    const events = store.listEvents(runId);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]; if (!ev) continue;
      try {
        const payload = JSON.parse(ev.payloadJson) as Record<string, unknown>;
        if (isPauseReason(payload.pauseReason)) return payload.pauseReason;
        if (ev.kind === 'transition') { if (typeof payload.to === 'string' && payload.to !== 'PAUSED') break; if (isPauseReason(payload.reason)) return payload.reason; }
      } catch { /* ignore non-JSON payload */ }
    }
    return this.#state.pauseReasons.get(runId) ?? null;
  }

  getActiveRunSummary(sessionId: string): Readonly<RunProjectionSummary> | null {
    const binding = this.#state.sessionToRun.get(this.#state.resolveRootSession(sessionId));
    if (!binding) return null;
    const store = this.#state.stores.get(binding.workspaceRoot);
    if (!store) return null;
    let snap: { run: RunRecord | null; requirements: readonly RequirementRecord[]; units: readonly WorkUnitRecord[]; oracles: readonly OracleRecord[] };
    try {
      snap = store.runInShortTx((tx) => ({ run: tx.getRun(binding.runId), requirements: tx.listRequirements(binding.runId), units: tx.listUnits(binding.runId), oracles: tx.listOracles(binding.runId) }));
    } catch (err) {
      if (err instanceof ControlPlaneTamperedError || (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED') {
        return Object.freeze({
          runId: binding.runId, tier: binding.tier, state: 'PAUSED' as const, outcome: null,
          objectiveRevision: 0, workspaceTreeEpoch: 0, activeUnitId: null,
          provenReqs: 0, totalReqs: 0, staleOracles: 0, pauseReason: 'CONTROL_PLANE_TAMPERED' as const,
        });
      }
      throw err;
    }
    const { run, requirements, units, oracles } = snap;
    if (!run || run.state === 'IDLE') return null;
    const coverages = computeRequirementCoverage({ requirements, units, oracles }), doneUnits = units.filter((u) => u.status === 'done'), liveOracles = oracles.filter((o) => o.proofStatus !== 'retired');
    let provenReqs = 0;
    for (const cov of coverages) {
      const bound = liveOracles.filter((o) => o.reqIds.includes(cov.reqId));
      const hasProvenBeh = bound.some((o) => (o.kind === 'unit' || o.kind === 'integration') && isOracleProvenAndFresh(o));
      if (cov.satisfied && doneUnits.some((u) => u.reqIds.includes(cov.reqId)) && bound.every(isOracleProvenAndFresh) && (cov.pureDocOrConfig || hasProvenBeh)) provenReqs += 1;
    }
    const staleOracles = liveOracles.filter((o) => o.proofStatus === 'stale_by_ripple' || (o.proofStatus === 'proven' && !isOracleProvenAndFresh(o))).length;
    const assessDue = (run.tier >= 3 && run.unitsDoneSinceAssess >= 4) || staleOracles > 0;
    return Object.freeze({
      runId: run.runId, tier: run.tier, state: run.state, outcome: run.outcome,
      objectiveRevision: run.objectiveRevision, workspaceTreeEpoch: run.workspaceTreeEpoch,
      activeUnitId: run.activeUnitId, provenReqs, totalReqs: coverages.length, staleOracles,
      pauseReason: this.#resolvePauseReason(run.runId, run.state, store), assessDue,
    });
  }
}
