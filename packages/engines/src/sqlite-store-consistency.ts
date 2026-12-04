/**
 * V2-R3 S1(a)/(b): open-time consistency between `runs` rows and the hash-chained `events`.
 *
 * The in-session sentinel only compares against the RAM snapshot taken at open, so offline edits made while no host
 * was attached were accepted. On open we now require, for EVERY run:
 *   (b) the kind/payload hash chain verifies (previously: only non-IDLE + newest run), and
 *   (a) the last `transition` event's `to` equals `runs.state`, `outcome` matches the transition's `outcome`
 *       exactly, and a PAUSED run's `pause_reason` equals the pause transition's `pauseReason`/`reason`.
 *
 * Exceptions:
 *   - Pre-F-03 berry_step(cancel|pause) appended a second transition without the terminal outcome or durable pause
 *     reason. Interpret only the exact pair written by that host; never modify events or bypass the hash/anchor.
 *   - `PAUSED` + `pause_reason = CONTROL_PLANE_TAMPERED`: the direct-SQL fallback pause in the host writes no
 *     transition event, so its shape (any last transition, outcome NULL) is accepted.
 *   - a run without any transition event is only skipped when the row is still in its `createRun` shape (pause_reason
 *     NULL, progress counters at their default). The store API does not require a transition: `createRun` accepts any
 *     creation state and `updateRunFields` / `updateRunState` legitimately set `state`, `outcome`, `active_unit_id` and
 *     `workspace_tree_epoch` on event-less rows (store contract pinned by evals), so those columns are not compared.
 *     A pause reason or assess/spend progress on a run that never left its creation state has no legitimate writer.
 *     Deletion of a whole transition history is additionally caught by the anchor (c).
 *   - Stale `pause_reason` on a non-PAUSED run is not checked: `plan-handlers` amend-resume leaves it in place and a
 *     non-PAUSED state can only be reached through a hash-chained resume transition, which `to === state` already pins.
 */
import { verifyEventHashChain, type RunOutcome, type RunState } from '@berrycode/core';

import { isLiveOwner } from './sqlite-store-lease.js';

export interface RunConsistencyRow {
  readonly run_id: string;
  readonly state: string;
  readonly outcome: string | null;
  readonly pause_reason: string | null;
}

export interface EventRow {
  readonly kind: string;
  readonly unit_id: string | null;
  readonly event_hash: string;
  readonly payload_json: string;
}

type ReadDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

const TAMPERED = 'CONTROL_PLANE_TAMPERED' as const;

function transitionPayload(event: EventRow): Record<string, unknown> | 'unparseable' {
  try {
    const parsed = JSON.parse(event.payload_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unparseable';
    return parsed as Record<string, unknown>;
  } catch {
    return 'unparseable';
  }
}

function exactPayload(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && actual[key] === value);
}

/** Infer from the two historical transitions, not from the row being verified. */
function legacyStepPair(
  events: readonly EventRow[],
  index: number,
  last: Record<string, unknown>,
): 'cancel' | 'pause_scoping' | null {
  const event = last['event'];
  const reason = last['reason'];
  if (event !== 'cancel' && event !== 'pause_scoping') return null;
  if (typeof reason !== 'string' || events[index]?.unit_id !== null) return null;
  const edge = { event, from: 'SCOPING', to: event === 'cancel' ? 'IDLE' : 'PAUSED' };
  if (!exactPayload(last, { ...edge, reason })) return null;
  let previous = index - 1;
  while (previous >= 0 && events[previous]?.kind !== 'transition') previous -= 1;
  const firstEvent = events[previous];
  if (!firstEvent || firstEvent.unit_id !== null) return null;
  const first = transitionPayload(firstEvent);
  if (first === 'unparseable') return null;
  const expected = { ...edge, ...(event === 'cancel' ? { outcome: 'cancelled' } : {}), ...(reason ? { reason } : {}) };
  return exactPayload(first, expected) ? event : null;
}

export function consistencyDetail(run: RunConsistencyRow, events: readonly EventRow[]): string | null {
  const id = run.run_id;
  const state = run.state as RunState;
  const outcome = (run.outcome ?? null) as RunOutcome;
  const pauseReason = run.pause_reason;
  if (state === 'PAUSED' && pauseReason === TAMPERED) return null;
  const index = events.findLastIndex((event) => event.kind === 'transition');
  // No transition at all: only a row still in its createRun shape may have none. Anything else on such a row was written
  // outside the hash chain (deleted history + edited row, or an edited fresh row).
  if (index < 0) return creationShapeDetail(run);
  const last = transitionPayload(events[index]!);
  if (last === 'unparseable') return `Run/event consistency tamper detected on open for ${id}: last transition payload is not a JSON object`;
  const to = typeof last['to'] === 'string' ? last['to'] : null;
  if (to !== state) return stateDetail(id, state, to);
  const legacy = legacyStepPair(events, index, last);
  const eventOutcome = legacy === 'cancel' ? 'cancelled' : ((last['outcome'] ?? null) as RunOutcome);
  if (eventOutcome !== outcome) return outcomeDetail(id, outcome, eventOutcome);
  if (state !== 'PAUSED') return null;
  if (legacy === 'pause_scoping') {
    // In the historical writer, the note was never a persisted pause reason.
    return pauseReason === null ? null : tamper(id, `runs.pause_reason=${pauseReason} but the legacy pause records no reason`);
  }
  return pauseReasonDetail(id, pauseReason, (last['pauseReason'] ?? last['reason'] ?? null) as string | null);
}

const tamper = (id: string, what: string): string => `Run/event consistency tamper detected on open for ${id}: ${what}`;

const stateDetail = (id: string, state: RunState, to: string | null): string =>
  tamper(id, `runs.state=${state} but the last transition event says to=${to ?? '?'}`);

const outcomeDetail = (id: string, outcome: RunOutcome, eventOutcome: RunOutcome): string =>
  tamper(id, `runs.outcome=${outcome ?? 'NULL'} but the last transition event says outcome=${eventOutcome ?? 'none'}`);

/** Legacy pause transitions carry no reason: the row is then the only source and cannot be cross-checked. */
const pauseReasonDetail = (id: string, pauseReason: string | null, eventReason: string | null): string | null =>
  eventReason === null || eventReason === pauseReason
    ? null
    : tamper(id, `runs.pause_reason=${pauseReason ?? 'NULL'} but the pause transition event says ${eventReason}`);

/**
 * Only `pause_reason` can be cross-checked on a transition-less row: V2-R3 already requires a matching pause transition
 * for it (fixtures were amended then). Every other column is settable through `updateRunFields` / `updateRunState`
 * without any event by the store contract (pinned by evals: state/outcome, active_unit_id, workspace_tree_epoch,
 * ultracode_clarified, units_done_since_assess), so flagging them here would refuse legitimate `createRun` + reopen flows.
 */
const creationShapeDetail = (run: RunConsistencyRow): string | null =>
  run.pause_reason === null
    ? null
    : tamper(run.run_id, `runs.pause_reason=${run.pause_reason} on a run without any transition event`);

/** Returns the first tamper detail, or null when every run is consistent with its events. */
export function verifyRunsEventConsistency(db: ReadDb): string | null {
  const runs = db
    .prepare('SELECT run_id,state,outcome,pause_reason FROM runs ORDER BY rowid ASC')
    .all() as RunConsistencyRow[];
  for (const run of runs) {
    const events = db
      .prepare('SELECT kind,unit_id,event_hash,payload_json FROM events WHERE run_id = ? ORDER BY seq ASC')
      .all(run.run_id) as EventRow[];
    const chain = verifyEventHashChain(
      events.map((e) => ({ kind: e.kind, eventHash: e.event_hash, payloadJson: e.payload_json })),
    );
    if (chain.status === 'broken') {
      return `Offline event hash chain tamper detected on open for ${run.run_id} at index ${chain.brokenAtIndex}`;
    }
    const detail = consistencyDetail(run, events);
    if (detail !== null) return detail;
  }
  return null;
}

/**
 * 单 Run 的核验：先哈希链（断链拒绝），再 run 行 <-> 最后一条 transition 的一致性。空链（`unverified`）不单列为
 * 篡改——「刚建好、还没记事件的 Run」必须能重开，删除事件由锚点兜底（取证观察器与开启期核验共用本函数）。
 */
export function runIntegrityDetail(run: RunConsistencyRow, events: readonly EventRow[]): string | null {
  const chain = verifyEventHashChain(events.map((e) => ({ kind: e.kind, eventHash: e.event_hash, payloadJson: e.payload_json })));
  if (chain.status === 'broken') return `Offline event hash chain tamper detected on open for ${run.run_id} at index ${chain.brokenAtIndex}`;
  return consistencyDetail(run, events);
}

/** 重键判定结果：`rekeyed` 为可重键的 Run id，`refused` 为被拒绝项。 */
export interface RekeyPlan {
  readonly rekeyed: readonly string[];
  readonly refused: readonly { readonly runId: string; readonly ownerSessionId: string; readonly ownerPid: number }[];
}

/** Demo #64：重键候选行（`workspace_root` 下的全部 Run）。 */
export interface RekeyCandidateRow {
  readonly run_id: unknown;
  readonly owner_session_id: unknown;
  readonly owner_pid: unknown;
}

/** 重键候选的完整行（含 `lease_expires_at`，判定需要）。 */
export interface RekeyFullRow {
  readonly run_id: unknown;
  readonly owner_session_id: unknown;
  readonly owner_pid: unknown;
  readonly lease_expires_at: unknown;
}

/** 取出 `workspace_root` 下的全部 Run 行（重键候选）。 */
export const rekeyCandidateRows = (
  db: { prepare: (sql: string) => { all: (...args: string[]) => unknown } },
  workspaceRoot: string,
): RekeyFullRow[] =>
  db.prepare('SELECT * FROM runs WHERE workspace_root=?').all(workspaceRoot) as RekeyFullRow[];

/** 重键候选的行 id 列表（用于返回 `rekeyed`）。 */
export const rekeyRowIds = (rows: readonly RekeyFullRow[]): string[] => rows.map((r) => String(r.run_id));


/**
 * V2-R3 S1 / Demo #64：重键前逐 Run 判定能否安全重键（纯函数，无 I/O、无事务；调用方保持原有事务边界与写库语句）。
 * 一个 Run 被拒绝，当且仅当它不是本 store 持有、租约仍有效，且属主仍存活
 * （本地存活会话或属主进程存活；属主是本进程时视为存活，避免 pid 复用误判）。
 */
export const rekeyRefusalsFrom = (input: {
  readonly rows: readonly RekeyCandidateRow[];
  readonly heldBy: (runId: string) => string | undefined;
  readonly leaseValidOf: (run: RekeyCandidateRow) => boolean;
  readonly ownerLiveOf: (run: RekeyCandidateRow) => boolean;
  readonly selfPid: number;
}): { readonly runId: string; readonly ownerSessionId: string; readonly ownerPid: number }[] =>
  input.rows
    .map((r) => ({
      row: r,
      runId: String(r.run_id),
      ownerSessionId: String(r.owner_session_id),
      ownerPid: Number(r.owner_pid),
      liveLocal: isLiveOwner(String(r.run_id), String(r.owner_session_id)),
    }))
    .filter(
      (r) =>
        input.heldBy(r.runId) !== r.ownerSessionId &&
        input.leaseValidOf(r.row) &&
        (r.liveLocal || (r.ownerPid !== input.selfPid && input.ownerLiveOf(r.row))),
    )
    .map((r) => ({ runId: r.runId, ownerSessionId: r.ownerSessionId, ownerPid: r.ownerPid }));

/** 重键目标工作树是否已被某个活跃 Run 占用。 */
export const rekeyTargetOccupied = (
  db: { prepare: (sql: string) => { get: (...args: string[]) => unknown } },
  toWs: string,
): boolean => db.prepare("SELECT 1 FROM runs WHERE workspace_root=? AND state!='IDLE' LIMIT 1").get(toWs) !== undefined;

/** 重键的写库部分（`runs` 与 `ledger_notes` 的 `workspace_root` 一并改）。 */
export const applyRekey = (db: { prepare: (sql: string) => { run: (...args: string[]) => unknown } }, fromWs: string, toWs: string): void => {
  db.prepare('UPDATE runs SET workspace_root=? WHERE workspace_root=?').run(toWs, fromWs);
  db.prepare('UPDATE ledger_notes SET workspace_root=? WHERE workspace_root=?').run(toWs, fromWs);
};

/**
 * Demo #64：重键的完整判定 —— 返回 `{ refused, rekeyed }` 或 null（需拒绝）。纯函数，调用方保持事务与写库。
 */
export const rekeyPlan = (input: {
  readonly rows: readonly RekeyFullRow[];
  readonly heldBy: (runId: string) => string | undefined;
  readonly leaseValidOf: (run: RekeyFullRow) => boolean;
  readonly ownerLiveOf: (run: RekeyFullRow) => boolean;
  readonly selfPid: number;
  readonly targetOccupied: boolean;
}): RekeyPlan => {
  const refused = rekeyRefusalsFrom({
    rows: input.rows,
    heldBy: input.heldBy,
    leaseValidOf: (r) => input.leaseValidOf(r as RekeyFullRow),
    ownerLiveOf: (r) => input.ownerLiveOf(r as RekeyFullRow),
    selfPid: input.selfPid,
  });
  return refused.length > 0 || input.targetOccupied ? { rekeyed: [], refused } : { rekeyed: rekeyRowIds(input.rows), refused };
};
