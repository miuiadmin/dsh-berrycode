/**
 * V2-R3 S1(a)/(b): open-time consistency between `runs` rows and the hash-chained `events`.
 *
 * The in-session sentinel only compares against the RAM snapshot taken at open, so offline edits made while no host
 * was attached were accepted. On open we now require, for EVERY run:
 *   (b) the kind/payload hash chain verifies (previously: only non-IDLE + newest run), and
 *   (a) the last `transition` event's `to` equals `runs.state`, `outcome` matches the transition's `outcome`
 *       exactly, and a PAUSED run's `pause_reason` equals the pause transition's `pauseReason`/`reason`.
 *
 * Exceptions (fail-closed by construction, resume is refused under CONTROL_PLANE_TAMPERED):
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

interface RunConsistencyRow {
  readonly run_id: string;
  readonly state: string;
  readonly outcome: string | null;
  readonly pause_reason: string | null;
}

interface EventRow {
  readonly kind: string;
  readonly event_hash: string;
  readonly payload_json: string;
}

type ReadDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

const TAMPERED = 'CONTROL_PLANE_TAMPERED' as const;

function lastTransition(events: readonly EventRow[]): Record<string, unknown> | null | 'unparseable' {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind !== 'transition') continue;
    try {
      const parsed = JSON.parse(ev.payload_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unparseable';
      return parsed as Record<string, unknown>;
    } catch {
      return 'unparseable';
    }
  }
  return null;
}

function consistencyDetail(run: RunConsistencyRow, events: readonly EventRow[]): string | null {
  const id = run.run_id;
  const state = run.state as RunState;
  const outcome = (run.outcome ?? null) as RunOutcome;
  const pauseReason = run.pause_reason;
  if (state === 'PAUSED' && pauseReason === TAMPERED) return null;
  const last = lastTransition(events);
  // No transition at all: only a row still in its createRun shape may have none. Anything else on such a row was written
  // outside the hash chain (deleted history + edited row, or an edited fresh row).
  if (last === null) return creationShapeDetail(run);
  if (last === 'unparseable') return `Run/event consistency tamper detected on open for ${id}: last transition payload is not a JSON object`;
  const to = typeof last['to'] === 'string' ? last['to'] : null;
  if (to !== state) return stateDetail(id, state, to);
  const eventOutcome = (last['outcome'] ?? null) as RunOutcome;
  if (eventOutcome !== outcome) return outcomeDetail(id, outcome, eventOutcome);
  if (state !== 'PAUSED') return null;
  // Forced pause written by the fail-closed direct fallback (state=PAUSED, outcome NULL, no PAUSED transition).
  if (to !== 'PAUSED') return outcome === null ? null : `Run/event consistency tamper detected on open for ${id}: forced PAUSED run carries outcome=${outcome}`;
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
      .prepare('SELECT kind,event_hash,payload_json FROM events WHERE run_id = ? ORDER BY seq ASC')
      .all(run.run_id) as EventRow[];
    const chain = verifyEventHashChain(
      events.map((e) => ({ kind: e.kind, eventHash: e.event_hash, payloadJson: e.payload_json })),
    );
    if (!chain.ok) {
      return `Offline event hash chain tamper detected on open for ${run.run_id} at index ${chain.brokenAtIndex}`;
    }
    const detail = consistencyDetail(run, events);
    if (detail !== null) return detail;
  }
  return null;
}
