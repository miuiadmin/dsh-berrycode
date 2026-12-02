/**
 * Layer 2 宿主运行时状态与 Cordis `berrycode` 服务实现（packages/dsh-host）。
 * 契约依据：.agents/plans/dsh-host/design.md §2 & §4、docs/ARCHITECTURE.md §3.3。
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  computeRequirementProof,
  transitionRun,
  type BerrycodeAnalyzerExt,
  type BerrycodeGuardExt,
  type BerrycodeService,
  type BerrycodeVerifierExt,
  type BudgetSnapshot,
  type C5TrackState,
  type InvariantEvidence,
  type OracleRecord,
  type PauseReason,
  type PreDispatchSnapshot,
  type RequirementRecord,
  type RunEvent,
  type RunProjectionSummary,
  type RunRecord,
  type RunSnapshot,
  type RunState,
  type RunTier,
  type WorkUnitRecord,
  type WorkspaceSlotPort,
} from '@berrycode/core';
import { canonWs, ControlPlaneTamperedError, type SqliteStateStore } from '@berrycode/engines';

export type ChildGuardPolicy = 'readonly' | 'r1_r4';

/** 宿主入参宽松投影：非字符串归空串、非对象归空对象（工具面与 workflow 门禁共用）。 */
export const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export const asRec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};

/** V2-R4 item 4: which run a writer settle is allowed to touch (`runId: null` = session without a binding: workspace set only). */
export interface WriterScope {
  readonly runId: string | null;
}

export interface SessionRunBinding {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly tier: RunTier;
  readonly latchedTools: readonly string[];
}

export interface HumanAmendToken {
  readonly token: string;
  readonly issuedAt: number;
  readonly note: string;
}

export interface PreflightReceipt {
  readonly runId: string;
  readonly workflowId: string;
  readonly blockingQuestionCount: number;
  readonly blockingQuestionIds?: readonly string[];
  readonly blockingQuestionOptions?: Readonly<Record<string, readonly string[]>>;
  readonly autoResolvedDecisions?: readonly {
    readonly topic: string;
    readonly decision: string;
    readonly evidence: string;
  }[];
  readonly completedAt: number;
}

export interface ClarificationAnswer {
  readonly questionId: string;
  readonly answer: string;
}

export interface BerrycodeRuntimeStateOptions {
  readonly ablated?: boolean;
  readonly now?: () => number;
}

const EMPTY_TOOLS: readonly string[] = Object.freeze([]);
const T2_TOOLS: readonly string[] = Object.freeze(['berry_plan', 'berry_step']);
const T3_TOOLS: readonly string[] = Object.freeze(['berry_plan', 'berry_step', 'berry_recall']);

const PAUSE_REASONS: ReadonlySet<string> = new Set<PauseReason>([
  'BUDGET_EXCEEDED',
  'CONTROL_PLANE_TAMPERED',
  'UNCLOSED_RUN_STALL',
  'FLAKY_STORM_EXCEEDED',
  'INFRA_UNHEALTHY',
  'REMEDIATION_LIMIT_REACHED',
  'R3_BREAKER',
  'C5_DEADLOCK',
  'PHYSICAL_REDLINE',
  'PREFLIGHT_FAILED',
  'CLARIFICATION_TIMEOUT',
  'HUMAN_PAUSE',
]);

const isPauseReason = (v: unknown): v is PauseReason =>
  typeof v === 'string' && PAUSE_REASONS.has(v);

/** 按 Run 档位计算单向锁存工具清单：T0/T1=[]、T2=2 工具、T3=3 工具。 */
export function latchedToolsForTier(tier: RunTier): readonly string[] {
  if (tier === 2) return T2_TOOLS;
  if (tier === 3) return T3_TOOLS;
  return EMPTY_TOOLS;
}

export interface RunSnapshotOptions {
  readonly cleanWorkspace?: boolean;
  readonly activeUnitHasDiff?: boolean;
  readonly humanAmendAuthorized?: boolean;
  readonly backgroundWriters?: number;
  readonly pendingFirewallRollbacks?: number;
  readonly pendingAmendments?: number;
  readonly remediationRounds?: number;
  readonly maxRemediationRounds?: number;
  readonly duplicateGapDetected?: boolean;
  readonly lastAssessEpoch?: number | null;
  readonly budget?: BudgetSnapshot;
  readonly invariantEvidence?: Partial<InvariantEvidence>;
}

/** 由 Run 与记录集构造 FSM 纯输入快照；调用方仅覆盖自身语义相关字段。 */
export function buildRunSnapshot(
  run: RunRecord,
  requirements: readonly RequirementRecord[],
  units: readonly WorkUnitRecord[],
  oracles: readonly OracleRecord[],
  overrides: RunSnapshotOptions = {},
): RunSnapshot {
  const defaultBudget: BudgetSnapshot = {
    maxUsd: run.maxBudgetUsd,
    spentUsd: run.spentUsd,
    maxTokens: null,
    spentTokens: run.spentTokens,
    maxHours: run.maxHours,
    elapsedHours: Math.max(0, (Date.now() - run.startedAt) / 3_600_000),
  };
  return {
    runId: run.runId,
    tier: run.tier,
    state: run.state,
    outcome: run.outcome,
    workspaceTreeEpoch: run.workspaceTreeEpoch,
    objectiveRevision: run.objectiveRevision,
    ultracodeClarified: run.ultracodeClarified,
    humanAmendAuthorized: overrides.humanAmendAuthorized ?? false,
    activeUnitId: run.activeUnitId,
    activeUnitHasDiff: overrides.activeUnitHasDiff ?? false,
    cleanWorkspace: overrides.cleanWorkspace ?? true,
    backgroundWriters: overrides.backgroundWriters ?? 0,
    pendingFirewallRollbacks: overrides.pendingFirewallRollbacks ?? 0,
    pendingAmendments: overrides.pendingAmendments ?? 0,
    unitsDoneSinceAssess: run.unitsDoneSinceAssess,
    remediationRounds: overrides.remediationRounds ?? run.remediationRounds,
    maxRemediationRounds: overrides.maxRemediationRounds ?? 3,
    lastAssessEpoch:
      overrides.lastAssessEpoch === undefined ? run.lastAssessEpoch : overrides.lastAssessEpoch,
    lastAssessVerdict: run.lastAssessVerdict,
    ...(overrides.duplicateGapDetected === undefined
      ? {}
      : { duplicateGapDetected: overrides.duplicateGapDetected }),
    budget: overrides.budget ?? defaultBudget,
    requirements,
    units,
    oracles,
    // W103：I2–I5 必须由调用方显式提交物理证据；缺省一律 false（fail-closed），attestationOk 仍按档位推导。
    invariantEvidence: {
      controlPlaneOk: false,
      antiSlopOk: false,
      architectureOk: false,
      ledgerOk: false,
      attestationOk: run.tier < 3,
      ...overrides.invariantEvidence,
    },
  };
}

function directSqlitePauseFallback(
  state: BerrycodeRuntimeState,
  store: SqliteStateStore,
  runId: string,
  reason: PauseReason,
): boolean {
  if (reason === 'CONTROL_PLANE_TAMPERED') {
    state.pauseReasons.set(runId, reason);
  }
  // CONTROL_PLANE_TAMPERED 是已证实的篡改（哨兵失配/事务异常）：库里被伪造成 IDLE 也必须落 PAUSED 才是 fail-closed；
  // 其他迟到的暂停请求仍不得覆写已关闭（IDLE）run 的终态（W97 F9/F12）。
  const closedGuard = reason === 'CONTROL_PLANE_TAMPERED' ? '' : " AND state!='IDLE'";
  const owner = store.ownerSessionOf(runId);
  // F-03：兜底写也必须带所有权断言——租约过期后被别的会话合法接管的 Run 不得被陈旧宿主强制 PAUSED。
  if (!owner || !store.dbPath || store.dbPath === ':memory:') return false;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(store.dbPath);
    const sql =
      `UPDATE runs SET state='PAUSED',outcome=NULL,pause_reason=?,updated_at=? ` +
      `WHERE run_id=? AND owner_session_id=?${closedGuard}`;
    const changes = Number(db.prepare(sql).run(reason, Date.now(), runId, owner).changes);
    if (changes === 0) return false;
  } catch {
    return false;
  } finally {
    db?.close();
  }
  state.pauseReasons.set(runId, reason);
  state.notifyRunPaused(runId, reason);
  return true;
}

/** 幂等将活跃 Run 置为 PAUSED 并落 transition 事件；`bestEffort` 为停机兜底模式（任意错误直写状态库）。 */
export function pauseRunInStore(
  state: BerrycodeRuntimeState,
  store: SqliteStateStore | undefined,
  runId: string,
  reason: PauseReason,
  meta: Record<string, unknown> = {},
  bestEffort = false,
): boolean {
  if (!store) {
    if (reason !== 'CONTROL_PLANE_TAMPERED' && state.pauseReasons.has(runId)) return false;
    state.pauseReasons.set(runId, reason);
    return true;
  }
  let transitioned = false;
  let alreadyPaused = false;
  try {
    store.runInShortTx((tx) => {
      const run = tx.getRun(runId);
      if (!run || run.state === 'IDLE') return;
      if (run.state === 'PAUSED') {
        if (reason === 'CONTROL_PLANE_TAMPERED') alreadyPaused = true;
        return;
      }
      const ev: RunEvent =
        run.state === 'SCOPING'
          ? { type: 'pause_scoping', reason }
          : run.state === 'VERIFYING'
            ? { type: 'breaker_or_redline', reason }
            : { type: 'pause_or_stop', reason };
      const snap = buildRunSnapshot(
        run,
        tx.listRequirements(runId),
        tx.listUnits(runId),
        tx.listOracles(runId),
        { invariantEvidence: { attestationOk: false } },
      );
      const tr = transitionRun(snap, ev);
      if (!tr.ok) return;
      tx.updateRunState(runId, tr.to, tr.outcome);
      const eventPayload = JSON.stringify({
        event: tr.event,
        from: tr.from,
        to: tr.to,
        reason,
        pauseReason: reason,
        ...meta,
      });
      tx.appendEvent(runId, 'transition', eventPayload);
      store.updateRunFields(runId, { pauseReason: reason });
      transitioned = true;
    });
    if (alreadyPaused) {
      try {
        store.updateRunFields(runId, { pauseReason: reason });
      } catch {
        /* best-effort persist */
      }
    }
  } catch (err) {
    const isTamper =
      err instanceof ControlPlaneTamperedError ||
      (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
    if (!bestEffort && !isTamper) return false;
    return directSqlitePauseFallback(state, store, runId, reason);
  }
  if (transitioned || alreadyPaused) {
    state.pauseReasons.set(runId, reason);
    state.notifyRunPaused(runId, reason);
  }
  return transitioned;
}

/** HMR `'replacement'` 可保活的宿主内存状态容器；仅 `'removal'` 释放底层 SQLite 句柄。 */
export class BerrycodeRuntimeState {
  readonly sessionToRun = new Map<string, SessionRunBinding>();
  readonly childToRootSession = new Map<string, string>();
  readonly childAgentToSession = new Map<string, string>();
  readonly childPolicies = new Map<string, ChildGuardPolicy>();
  readonly pendingHumanAmendTokens = new Map<string, HumanAmendToken>();
  readonly pendingHumanDebtTokens = new Map<string, Set<string>>();
  readonly preflightReceipts = new Map<string, PreflightReceipt>();
  readonly clarificationAnswers = new Map<string, readonly ClarificationAnswer[]>();
  readonly activeBackgroundWriters = new Map<string, Set<string>>();
  readonly turnStopInterventions = new Map<string, number>();
  readonly liveWorkspaceWriters = new Map<string, Set<string>>();
  readonly seededWriters = new Map<string, Set<string>>();
  readonly stores = new Map<string, SqliteStateStore>();
  readonly pauseReasons = new Map<string, PauseReason>();
  readonly pendingFirewallRollbacks = new Map<string, number>();
  readonly pendingAmendments = new Map<string, number>();
  readonly reuseCatalogs = new Map<string, string>();
  readonly runWipBaselines = new Map<string, readonly string[]>();
  readonly c5Tracks = new Map<string, C5TrackState>();
  readonly bgJobSnapshots = new Map<
    string,
    { readonly runId: string; readonly workspaceRoot: string; readonly snapshot: PreDispatchSnapshot }
  >();
  readonly pausedTurns = new Map<string, { readonly turn: number; readonly step: number }>();
  readonly compactionReanchorRuns = new Set<string>();
  readonly #runClearedListeners = new Set<(runId: string) => void>();
  /** F4：Run 释放前的后台写者对账路径（由防火墙桥注册）；无路径可走即视为无法对账。 */
  readonly #runReleasers = new Set<(runId: string, keys: readonly string[]) => Promise<boolean>>();
  readonly #runReleasePending = new Map<string, Promise<void>>();
  readonly #runPausedListeners = new Set<(runId: string, reason: PauseReason) => unknown>();
  readonly #pendingPauseReleases = new Map<string, Promise<void>>();
  /** Item 20: runs that already wrote a context-pressure handoff checkpoint in the current compaction epoch. */
  readonly contextPressureLatched = new Set<string>();
  ablated: boolean;
  readonly #now: () => number;

  constructor(options: BerrycodeRuntimeStateOptions = {}) {
    this.ablated = options.ablated ?? false;
    this.#now = options.now ?? (() => Date.now());
  }

  /** 仅允许由 `/berry amend` 命令签发一次性人类修订令牌。 */
  issueHumanAmendToken(runId: string, note: string): HumanAmendToken {
    const entry: HumanAmendToken = Object.freeze({
      token: randomUUID(),
      issuedAt: this.#now(),
      note,
    });
    this.pendingHumanAmendTokens.set(runId, entry);
    return entry;
  }

  /** 单次消费人类修订令牌：存在则删除并返回 true，否则返回 false。 */
  consumeHumanAmendToken(runId: string): boolean {
    return this.pendingHumanAmendTokens.delete(runId);
  }

  hasHumanAmendToken(runId: string): boolean {
    return this.pendingHumanAmendTokens.has(runId);
  }

  issueHumanDebtRetireToken(runId: string, noteId: string): void {
    const s = this.pendingHumanDebtTokens.get(runId) ?? new Set<string>();
    s.add(noteId);
    this.pendingHumanDebtTokens.set(runId, s);
  }

  consumeHumanDebtRetireToken(runId: string, noteId: string): boolean {
    return this.pendingHumanDebtTokens.get(runId)?.delete(noteId) ?? false;
  }

  /**
   * 为会话单向锁存 Run 与工具面：显式清除前不可中途改写已锁存工具集；
   * 启动即播入工作区已有 PTY/后台写者（Run 前启动的壳也计入）。
   */
  latchSessionRun(
    sessionId: string,
    runId: string,
    workspaceRoot: string,
    tier: RunTier,
  ): SessionRunBinding {
    const existing = this.sessionToRun.get(sessionId);
    if (existing) return existing;
    const binding: SessionRunBinding = Object.freeze({
      runId,
      workspaceRoot,
      tier,
      latchedTools: latchedToolsForTier(tier),
    });
    this.sessionToRun.set(sessionId, binding);
    const seed = [
      ...(this.liveWorkspaceWriters.get(canonWs(workspaceRoot)) ?? []),
      ...(this.liveWorkspaceWriters.get('') ?? []),
    ];
    if (seed.length > 0) {
      const writers = this.activeBackgroundWriters.get(runId) ?? new Set<string>();
      for (const id of seed) {
        writers.add(id);
      }
      this.activeBackgroundWriters.set(runId, writers);
      this.seededWriters.set(runId, new Set(seed));
    }
    return binding;
  }

  /** 记录宿主已观测到的工作区 PTY/后台作业 id；工作区未知时归入 '' 并按 fail-closed 播入所有 Run。 */
  noteWorkspaceWriter(workspaceRoot: string | undefined, id: string): void {
    const k = canonWs(workspaceRoot ?? '');
    const s = this.liveWorkspaceWriters.get(k) ?? new Set<string>();
    s.add(id);
    this.liveWorkspaceWriters.set(k, s);
  }

  /**
   * job/settled 以同一身份键从 Run 与工作区活跃写者集移除；结算后不再阻塞后续 Run。
   * V2-R4 item 4：带 `scope` 时只动「发出事件的 Run」的写者集与工作区集；不带 scope（Run 释放对账）才作用于全部 Run。
   */
  settleWriters(keys: readonly string[], scope?: WriterScope): void {
    const own = scope?.runId ? this.activeBackgroundWriters.get(scope.runId) : undefined;
    const runs = scope?.runId ? (own ? [own] : []) : [...this.activeBackgroundWriters.values()];
    for (const writers of runs) {
      for (const k of keys) {
        writers.delete(k);
      }
    }
    for (const [ws, writers] of this.liveWorkspaceWriters) {
      for (const k of keys) {
        writers.delete(k);
      }
      if (writers.size === 0) {
        this.liveWorkspaceWriters.delete(ws);
      }
    }
  }

  onRunCleared(cb: (runId: string) => void): () => void {
    this.#runClearedListeners.add(cb);
    return () => {
      this.#runClearedListeners.delete(cb);
    };
  }

  /** F4：注册 Run 释放前的对账路径；返回 true 表示该 Run 的后台写者已全部结算/对账。 */
  registerRunReleaser(cb: (runId: string, keys: readonly string[]) => Promise<boolean>): () => void {
    this.#runReleasers.add(cb);
    return () => {
      this.#runReleasers.delete(cb);
    };
  }

  /** F4：等待 `clearSessionRun` 触发的异步对账/释放完成（无在途释放时立即返回）。 */
  async awaitRunReleased(runId: string): Promise<void> {
    await (this.#runReleasePending.get(runId) ?? Promise.resolve());
  }

  onRunPaused(cb: (runId: string, reason: PauseReason) => unknown): () => void {
    this.#runPausedListeners.add(cb);
    return () => {
      this.#runPausedListeners.delete(cb);
    };
  }

  /**
   * V2-R03: notifies pause listeners (e.g. `releaseRunGoal`) and returns a promise that settles once every
   * async listener has finished. Listener errors are swallowed; the promise never rejects.
   * Sync callers can ignore it; `awaitPauseSettled(runId)` lets later async steps wait for the release.
   */
  notifyRunPaused(runId: string, reason: PauseReason): Promise<void> {
    const pending: Promise<unknown>[] = [];
    for (const cb of [...this.#runPausedListeners]) {
      try {
        const r = cb(runId, reason);
        if (r && typeof (r as Promise<unknown>).then === 'function') pending.push(r as Promise<unknown>);
      } catch {
        /* ignore listener errors */
      }
    }
    const prev = this.#pendingPauseReleases.get(runId);
    const all = Promise.allSettled([...(prev ? [prev] : []), ...pending]).then(() => undefined);
    this.#pendingPauseReleases.set(runId, all);
    void all.then(() => {
      if (this.#pendingPauseReleases.get(runId) === all) this.#pendingPauseReleases.delete(runId);
    });
    return all;
  }

  /** Resolves after all pause listeners triggered so far for `runId` have settled (immediately if none). */
  awaitPauseSettled(runId: string): Promise<void> {
    return this.#pendingPauseReleases.get(runId) ?? Promise.resolve();
  }

  #walkRoot(id: string, stopAtActive: boolean): string {
    let cur = id;
    const seen = new Set<string>();
    while (!seen.has(cur)) {
      seen.add(cur);
      if (stopAtActive && this.sessionToRun.has(cur)) return cur;
      const p = this.childToRootSession.get(cur);
      if (!p || p === cur) break;
      cur = p;
    }
    return cur;
  }

  #collectSessionDescendants(sessionId: string): Set<string> {
    const activeSids = new Set<string>();
    const desc = new Set<string>();
    for (const [aid, sid] of this.childAgentToSession) {
      if (this.sessionToRun.has(this.#walkRoot(aid, true))) {
        activeSids.add(sid);
      }
    }
    for (const k of this.childToRootSession.keys()) {
      if (this.#walkRoot(k, true) === sessionId) {
        desc.add(k);
      }
    }
    for (const [aid, sid] of this.childAgentToSession) {
      const ao = this.#walkRoot(aid, true);
      const so = this.#walkRoot(sid, true);
      if (ao === sessionId) {
        desc.add(aid);
        const sidDetached =
          sid !== sessionId &&
          !this.sessionToRun.has(so) &&
          !this.childToRootSession.has(sid) &&
          !activeSids.has(sid);
        if (sidDetached) desc.add(sid);
      } else if (so === sessionId) {
        const aidDetached =
          !this.sessionToRun.has(ao) &&
          !this.childToRootSession.has(aid) &&
          !activeSids.has(aid);
        if (aidDetached) {
          desc.add(aid);
          if (sid !== sessionId) desc.add(sid);
        }
      }
    }
    return desc;
  }

  /**
   * F4 / V2-R4 §3.2：Run 释放前不得直接丢弃其后台写者登记与 job 快照。写者登记保留到对账结束：注册的对账路径收到
   * 「快照键 ∪ 仍登记的写者键」，路径负责结算；仍残留快照或写者 = 无法对账 → 把 Run 标为
   * PAUSED(CONTROL_PLANE_TAMPERED)（IDLE 亦覆盖），然后释放。没有注册路径、路径返回 false 或抛错同样视为无法对账。
   * 对账是异步的，快照与写者在对账结束后才删除；`awaitRunReleased` 可等待其完成。
   */
  async #releaseRunBackgroundJobs(runId: string, workspaceRoot: string, writerIds: readonly string[]): Promise<void> {
    const keys = [
      ...[...this.bgJobSnapshots].filter(([, v]) => v.runId === runId).map(([k]) => k),
      ...writerIds.filter((k) => !this.bgJobSnapshots.has(k)),
    ];
    if (keys.length === 0) return;
    const releasers = [...this.#runReleasers];
    const settled = releasers.length === 0 ? Promise.resolve(false) : Promise.all(releasers.map((cb) => cb(runId, keys))).then((rs) => rs.every(Boolean));
    const release = settled.then(
      (ok) => {
        this.#dropRunBackgroundJobs(runId, keys, workspaceRoot, ok ? null : 'background writers could not be reconciled before release');
      },
      (err: unknown) => {
        this.#dropRunBackgroundJobs(runId, keys, workspaceRoot, `background writer reconcile threw: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    this.#runReleasePending.set(runId, release);
    void release.finally(() => {
      if (this.#runReleasePending.get(runId) === release) this.#runReleasePending.delete(runId);
    });
    return release;
  }

  #dropRunBackgroundJobs(runId: string, keys: readonly string[], workspaceRoot: string, tamperDetail: string | null): void {
    for (const k of keys) this.bgJobSnapshots.delete(k);
    for (const writers of this.activeBackgroundWriters.values()) {
      for (const k of keys) writers.delete(k);
    }
    this.activeBackgroundWriters.delete(runId);
    if (tamperDetail === null) return;
    this.pauseReasons.set(runId, 'CONTROL_PLANE_TAMPERED');
    const store = this.stores.get(workspaceRoot);
    if (!store) return;
    const meta = { detail: tamperDetail };
    if (!pauseRunInStore(this, store, runId, 'CONTROL_PLANE_TAMPERED', meta, true)) {
      directSqlitePauseFallback(this, store, runId, 'CONTROL_PLANE_TAMPERED');
    }
  }

  #releaseUnreferencedRunState(runId: string, workspaceRoot: string): void {
    const writerIds = [...(this.activeBackgroundWriters.get(runId) ?? [])];
    const seeded = this.seededWriters.get(runId);
    for (const id of writerIds) {
      if (!seeded?.has(id)) {
        for (const live of this.liveWorkspaceWriters.values()) {
          live.delete(id);
        }
      }
    }
    const perRunMaps = [
      this.pendingHumanAmendTokens,
      this.pendingHumanDebtTokens,
      this.preflightReceipts,
      this.clarificationAnswers,
      this.turnStopInterventions,
      this.pauseReasons,
      this.reuseCatalogs,
      this.runWipBaselines,
      this.seededWriters,
      this.pendingFirewallRollbacks,
      this.pendingAmendments,
      this.c5Tracks,
      this.pausedTurns,
    ];
    for (const m of perRunMaps) {
      m.delete(runId);
    }
    this.compactionReanchorRuns.delete(runId);
    this.contextPressureLatched.delete(runId);
    // The writer registration (`activeBackgroundWriters`) outlives the maps above until the reconcile has settled it.
    if (writerIds.length === 0) this.activeBackgroundWriters.delete(runId);
    void this.#releaseRunBackgroundJobs(runId, workspaceRoot, writerIds);
    for (const cb of [...this.#runClearedListeners]) {
      try {
        cb(runId);
      } catch {
        /* ignore */
      }
    }
  }

  /** Run 完结/取消/中止后清除会话锁存并回收该 Run 的无引用瞬态表项。 */
  clearSessionRun(sessionId: string): boolean {
    const existing = this.sessionToRun.get(sessionId);
    if (!existing) return false;
    this.sessionToRun.delete(sessionId);
    for (const k of this.#collectSessionDescendants(sessionId)) {
      this.childToRootSession.delete(k);
      this.childAgentToSession.delete(k);
      this.childPolicies.delete(k);
    }
    const stillBound = [...this.sessionToRun.values()].some((b) => b.runId === existing.runId);
    if (!stillBound) {
      this.#releaseUnreferencedRunState(existing.runId, existing.workspaceRoot);
    }
    return true;
  }

  getLatchedTools(sessionId: string): readonly string[] {
    return this.sessionToRun.get(sessionId)?.latchedTools ?? EMPTY_TOOLS;
  }

  /** 沿子代理会话链向上溯源至根会话（cycle-safe）。 */
  resolveRootSession(sessionId: string): string {
    return this.#walkRoot(sessionId, false);
  }

  /** 关闭并清空所有已打开的仓外 SQLite 句柄。 */
  disposeAllStores(): void {
    for (const s of new Set(this.stores.values())) {
      try {
        s.close();
      } catch {
        /* closed */
      }
    }
    this.stores.clear();
  }
}

function registerById<T extends { readonly id: string }>(
  map: Map<string, T>,
  ext: T,
): () => void {
  map.set(ext.id, ext);
  return () => {
    if (map.get(ext.id) === ext) {
      map.delete(ext.id);
    }
  };
}

/** Cordis `provide = ['berrycode']` 服务实现。 */
export class BerrycodeServiceImpl implements BerrycodeService {
  readonly #state: BerrycodeRuntimeState;
  readonly #guards = new Map<string, BerrycodeGuardExt>();
  readonly #verifiers = new Map<string, BerrycodeVerifierExt>();
  readonly #analyzers = new Map<string, BerrycodeAnalyzerExt>();
  readonly #workspaceSlots: WorkspaceSlotPort[] = [];

  constructor(runtimeState: BerrycodeRuntimeState) {
    this.#state = runtimeState;
  }

  registerGuard(ext: BerrycodeGuardExt): () => void {
    return registerById(this.#guards, ext);
  }

  registerVerifier(ext: BerrycodeVerifierExt): () => void {
    return registerById(this.#verifiers, ext);
  }

  registerAnalyzer(ext: BerrycodeAnalyzerExt): () => void {
    return registerById(this.#analyzers, ext);
  }

  registerWorkspaceSlot(ext: WorkspaceSlotPort): () => void {
    this.#workspaceSlots.push(ext);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const idx = this.#workspaceSlots.lastIndexOf(ext);
      if (idx >= 0) {
        this.#workspaceSlots.splice(idx, 1);
      }
    };
  }

  getGuards(): readonly BerrycodeGuardExt[] {
    return Object.freeze([...this.#guards.values()]);
  }

  getVerifiers(): readonly BerrycodeVerifierExt[] {
    return Object.freeze([...this.#verifiers.values()]);
  }

  getAnalyzers(): readonly BerrycodeAnalyzerExt[] {
    return Object.freeze([...this.#analyzers.values()]);
  }

  getWorkspaceSlot(): WorkspaceSlotPort | null {
    return this.#workspaceSlots[this.#workspaceSlots.length - 1] ?? null;
  }

  #resolvePauseReason(
    runId: string,
    state: RunState,
    store: SqliteStateStore,
    persisted?: PauseReason | null,
  ): PauseReason | null {
    if (state !== 'PAUSED') return null;
    if (persisted && isPauseReason(persisted)) return persisted;
    const events = store.listEvents(runId);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!ev) continue;
      try {
        const payload = JSON.parse(ev.payloadJson) as Record<string, unknown>;
        if (isPauseReason(payload.pauseReason)) return payload.pauseReason;
        if (ev.kind === 'transition') {
          if (typeof payload.to === 'string' && payload.to !== 'PAUSED') break;
          if (isPauseReason(payload.reason)) return payload.reason;
        }
      } catch {
        /* ignore non-JSON payload */
      }
    }
    return this.#state.pauseReasons.get(runId) ?? null;
  }

  getActiveRunSummary(sessionId: string): Readonly<RunProjectionSummary> | null {
    const binding = this.#state.sessionToRun.get(this.#state.resolveRootSession(sessionId));
    if (!binding) return null;
    const store = this.#state.stores.get(binding.workspaceRoot);
    if (!store) return null;

    let snap: {
      run: RunRecord | null;
      requirements: readonly RequirementRecord[];
      units: readonly WorkUnitRecord[];
      oracles: readonly OracleRecord[];
    };
    try {
      snap = store.runInShortTx((tx) => ({
        run: tx.getRun(binding.runId),
        requirements: tx.listRequirements(binding.runId),
        units: tx.listUnits(binding.runId),
        oracles: tx.listOracles(binding.runId),
      }));
    } catch (err) {
      const isTamper =
        err instanceof ControlPlaneTamperedError ||
        (err as { code?: unknown } | null)?.code === 'CONTROL_PLANE_TAMPERED';
      if (isTamper) {
        return Object.freeze({
          runId: binding.runId,
          tier: binding.tier,
          state: 'PAUSED' as const,
          outcome: null,
          objectiveRevision: 0,
          workspaceTreeEpoch: 0,
          activeUnitId: null,
          provenReqs: 0,
          totalReqs: 0,
          staleOracles: 0,
          pauseReason: 'CONTROL_PLANE_TAMPERED' as const,
        });
      }
      throw err;
    }

    const { run, requirements, units, oracles } = snap;
    if (!run || run.state === 'IDLE') return null;
    const { provenReqs, totalReqs, staleOracles } = computeRequirementProof(
      requirements,
      units,
      oracles,
      run.workspaceTreeEpoch,
    );
    const assessDue = (run.tier >= 3 && run.unitsDoneSinceAssess >= 4) || staleOracles > 0;
    return Object.freeze({
      runId: run.runId,
      tier: run.tier,
      state: run.state,
      outcome: run.outcome,
      objectiveRevision: run.objectiveRevision,
      workspaceTreeEpoch: run.workspaceTreeEpoch,
      activeUnitId: run.activeUnitId,
      provenReqs,
      totalReqs,
      staleOracles,
      pauseReason: this.#resolvePauseReason(run.runId, run.state, store, run.pauseReason),
      assessDue,
    });
  }
}
