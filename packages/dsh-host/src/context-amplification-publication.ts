import { snapshotAmplificationSourceExtents, type AmplificationSourceExtent } from './context-amplification-coverage.js';
import { amplificationMaterialsIdentity, snapshotAmplificationRanges } from './context-amplification-ranges.js';
import {
  maxAmplificationClaimPages,
  validAmplificationObjective,
  validAmplificationResponseFormat,
  validAmplificationPageLimit,
  validAmplificationSkipLimit,
} from './context-amplification-task.js';
import { fingerprintAmplificationRoute, type AmplificationRouteContract } from './context-amplification-route-probe.js';
import type { AmplificationAdapter, FinalAmplificationRequest } from './context-amplification-budget.js';
import { amplificationLedgerImageDigest, amplificationRequestDigest } from './context-amplification-http-digests.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  amplificationPublicationDigest,
  appendAmplificationReply,
  runAmplificationHost,
  reofferAmplificationReply,
  storeAmplificationOffer,
  type StoredAmplificationOffer,
  prepareStoredAmplificationResult,
  type StoredAmplificationResult,
  type AmplificationAppendResult,
  type AmplificationReplyAppender,
  type AmplificationPublicationBinding,
  type AmplificationHostPorts,
} from './context-amplification-host.js';

/** T3 modes: 'ultracode' is T3 without amplification, 'superctx' is the
 * amplified T3 that owns route contracts and token reservations. */
export type LocalT3Mode = 'ultracode' | 'superctx';
/** Amplified T3 identifier; every amplification gate keys on this value. */
export const AMPLIFIED_T3_MODE = 'superctx' satisfies LocalT3Mode;
/** Pre-rename mode identifiers. They only ever appear in legacy journal rows. */
export const LEGACY_AMPLIFIED_T3_MODE = 'ultracode';
export const LEGACY_PLAIN_T3_MODE = 'maxcode';
interface RunIdentity { readonly runId: string; readonly workspaceRoot: string }
interface CanaryJournalScope {
  readonly publicationId: string;
  readonly receiverId: string;
  readonly snapshotId: string;
  readonly sourcePlanDigest: string;
}
interface ReservationBinding { readonly publicationId: string; readonly imageDigest: string }
interface ReservedRequestBudget {
  readonly requestDigest: string;
  readonly inputUpper: number;
  readonly inputGuard: number;
}
interface ReservationCaps {
  readonly routeRevision: string;
  readonly input: number;
  readonly output: number;
  readonly extraReasoning: number;
  readonly requestBudget?: ReservedRequestBudget;
}
export interface AmplificationUsageBinding extends RunIdentity, ReservationBinding {
  readonly reservationId: string;
  readonly routeRevision: string;
}
export interface AmplificationFinalUsage extends AmplificationUsageBinding {
  readonly final: true;
  readonly input: number;
  readonly output: number;
  readonly extraReasoning: number;
}
/** Trusted read-only adapter for the original route. No record is not zero usage. */
export interface AmplificationUsageAuthority {
  readonly routeRevision: string;
  readFinalUsage(binding: AmplificationUsageBinding, signal?: AbortSignal): Promise<AmplificationFinalUsage | null>;
}
const natural = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
function validCaps(caps: ReservationCaps, reserved: number): boolean {
  const request = caps.requestBudget;
  return typeof caps.routeRevision === 'string' && !!caps.routeRevision.trim() &&
    [caps.input, caps.output, caps.extraReasoning].every(natural) && caps.input > 0 && caps.output > 0 &&
    caps.input + caps.output + caps.extraReasoning === reserved &&
    (request === undefined || (!!request && typeof request.requestDigest === 'string' && /^[a-f0-9]{64}$/.test(request.requestDigest) &&
      natural(request.inputUpper) && request.inputUpper > 0 && natural(request.inputGuard) && request.inputUpper + request.inputGuard === caps.input));
}
const isT3Mode = (value: unknown): value is LocalT3Mode => value === 'ultracode' || value === 'superctx';

type Reply = Parameters<typeof appendAmplificationReply>[0];
export type AmplificationPublicationResult = AmplificationAppendResult |
  'invalid-publication-id' | 'publication-conflict' | 'publication-state-unproved' | 'publication-not-appended';
type HostArgs = Parameters<typeof runAmplificationHost>;
type InvocationResult = {
  readonly status: AmplificationPublicationResult | 'invocation-outcome-unknown' | 'result-paused' | 'result-ready' |
    'result-artifact-unproved' | 'published-claim-page-unproved';
  readonly reason?: string;
};
const validId = (id: string): boolean => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);

export interface AmplificationPublicationEvidence extends AmplificationPublicationBinding {
  readonly outcome: 'appended' | 'sealed-not-written';
}

/** Trusted receiver readback. A negative receipt must close this ID at the
 * final append boundary; a read miss or timeout must return null, not a seal. */
export interface AmplificationPublicationAuthority {
  readonly receiverId: string;
  readOutcome(binding: AmplificationPublicationBinding, signal?: AbortSignal): Promise<AmplificationPublicationEvidence | null>;
}

const bindingFor = (publicationId: string, imageDigest: string, receiverId: string): AmplificationPublicationBinding =>
  Object.freeze({ publicationId, imageDigest, receiverId });
const historic = (state: unknown): 'historical' | 'publication-not-appended' | null =>
  state === 'appended' ? 'historical' : state === 'not-appended' ? 'publication-not-appended' : null;

/** The journal DDL below is schema version 1; the amplified-T3 rename is
 * schema version 2 (see LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION). */
export const LOCAL_AMPLIFICATION_PUBLICATION_SCHEMA_VERSION = 2;
const localAmplificationPublicationSchemaV1 = `BEGIN IMMEDIATE;
    CREATE TABLE amplification_publications (
      publication_id TEXT NOT NULL PRIMARY KEY,
      image_digest TEXT,
      work_digest TEXT,
      work_run_id TEXT,
      work_snapshot_id TEXT,
      source_plan_digest TEXT,
      offer_json TEXT,
      result_json TEXT,
      receiver_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'computed', 'ready', 'appended', 'not-appended')),
      CHECK (image_digest IS NOT NULL OR work_digest IS NOT NULL),
      CHECK (work_digest IS NULL OR (work_run_id IS NOT NULL AND work_snapshot_id IS NOT NULL)),
      CHECK (state IN ('pending', 'computed') OR image_digest IS NOT NULL),
      CHECK (state <> 'computed' OR (image_digest IS NULL AND result_json IS NOT NULL AND work_digest IS NOT NULL)),
      CHECK (state <> 'ready' OR (offer_json IS NOT NULL AND work_digest IS NOT NULL))
    );
    CREATE INDEX amplification_publications_work_run ON amplification_publications(work_run_id);
    CREATE TABLE amplification_run_modes (
      run_id TEXT NOT NULL PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('ultracode', 'superctx')),
      token_cap INTEGER CHECK (token_cap > 0),
      route_revision TEXT,
      route_budget_digest TEXT,
      charged INTEGER NOT NULL DEFAULT 0 CHECK (charged >= 0 AND (token_cap IS NULL OR charged <= token_cap))
    );
    CREATE TABLE amplification_canary_scopes (
      run_id TEXT NOT NULL PRIMARY KEY,
      scope_digest TEXT NOT NULL,
      publication_id TEXT NOT NULL,
      receiver_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      source_plan_digest TEXT NOT NULL
    );
    CREATE TABLE amplification_token_reservations (
      reservation_id TEXT NOT NULL PRIMARY KEY,
      run_id TEXT NOT NULL,
      publication_id TEXT NOT NULL,
      image_digest TEXT NOT NULL,
      reserved INTEGER NOT NULL CHECK (reserved > 0),
      used INTEGER CHECK (used >= 0 AND used <= reserved),
      receipt_context TEXT
    );
    CREATE INDEX amplification_token_reservations_run ON amplification_token_reservations(run_id);
    CREATE TRIGGER amplification_canary_publication_fence BEFORE INSERT ON amplification_publications
      WHEN EXISTS (SELECT 1 FROM amplification_canary_scopes
        WHERE run_id = NEW.work_run_id AND (publication_id IS NOT NEW.publication_id OR receiver_id IS NOT NEW.receiver_id OR
          snapshot_id IS NOT NEW.work_snapshot_id OR source_plan_digest IS NOT NEW.source_plan_digest))
      BEGIN SELECT RAISE(ABORT, 'amplification-canary-publication-fence'); END;
    CREATE TRIGGER amplification_canary_reservation_fence BEFORE INSERT ON amplification_token_reservations
      WHEN EXISTS (SELECT 1 FROM amplification_canary_scopes
        WHERE run_id = NEW.run_id AND publication_id <> NEW.publication_id)
      BEGIN SELECT RAISE(ABORT, 'amplification-canary-reservation-fence'); END;
    CREATE TRIGGER amplification_canary_work_reservation_fence BEFORE INSERT ON amplification_token_reservations
      WHEN EXISTS (SELECT 1 FROM amplification_canary_scopes AS scope
        WHERE scope.run_id = NEW.run_id AND NOT EXISTS (SELECT 1 FROM amplification_publications AS work
          WHERE work.work_run_id = scope.run_id AND work.publication_id = NEW.publication_id AND work.publication_id = scope.publication_id
            AND work.receiver_id = scope.receiver_id AND work.work_snapshot_id = scope.snapshot_id
            AND work.source_plan_digest = scope.source_plan_digest AND work.state = 'pending'
            AND work.work_digest IS NOT NULL AND work.image_digest IS NULL AND work.result_json IS NULL))
      BEGIN SELECT RAISE(ABORT, 'amplification-canary-reservation-fence'); END;
    CREATE TRIGGER amplification_canary_hold_reservation_fence BEFORE INSERT ON amplification_token_reservations
      WHEN EXISTS (SELECT 1 FROM amplification_canary_scopes WHERE run_id = NEW.run_id)
        AND EXISTS (SELECT 1 FROM amplification_token_reservations WHERE run_id = NEW.run_id AND used IS NULL)
      BEGIN SELECT RAISE(ABORT, 'amplification-canary-reservation-fence'); END;
    COMMIT;`;

import type { DatabaseSync as JournalDatabase } from 'node:sqlite';
import {
  initializeLocalAmplificationPublicationJournalSchema,
  migratePublicationJournal,
  readLocalAmplificationPublicationSchemaVersion,
} from './context-amplification-migrations.js';

/** Explicit provisioning only; callers publish a staging file that does not
 * exist yet. An existing journal is never re-created (that would drop rows or
 * leave a half schema): a lagging one is migrated, a current one is refused.
 * The version marker is written last, because it describes a schema: a header
 * written before a failed CREATE would outlive the rollback. */
export function initializeLocalAmplificationPublicationJournal(path: string): void {
  initializeLocalAmplificationPublicationJournalSchema(path, (db: JournalDatabase) => db.exec(localAmplificationPublicationSchemaV1));
}

/** Local journal for an explicitly provisioned, dedicated database file.
 * publicationId must be stable across retries/restarts (host-issued, never
 * minted per attempt). A pending claim is NOT proof of an append or a miss.
 * There is no transaction spanning this database and the appender. Opening
 * brings a lagging journal up to the current schema version; a pre-mode
 * journal still opens and keeps failing closed for amplification. */
export function openLocalAmplificationPublicationJournal(path: string, readOnly = false, waitForSettlementWriter = false) {
  if (!existsSync(path)) throw new Error('publication-journal-unavailable');
  const db = new DatabaseSync(path, { readOnly });
  try {
    // Only the explicit operator settlement path waits for another writer.
    if (waitForSettlementWriter && !readOnly) db.exec('PRAGMA busy_timeout = 750;');
    migratePublicationJournal(db, readOnly);
    return prepareJournal(db);
  }
  catch (error) {
    db.close();
    throw error;
  }
}

function prepareJournal(db: DatabaseSync) {
  // A pre-mode journal can still serve publication history; missing mode
  // schema is not positive authorization and is never created by opening it.
  const readMode = (runId: string) => db.prepare('SELECT workspace_root, mode, token_cap, charged, route_revision, route_budget_digest FROM amplification_run_modes WHERE run_id = ?').get(runId);
  /** A failed pin is still 'pinned' only when every stored column matches. */
  function runModeRowMatches(row: ReturnType<typeof readMode>, expected: { runId: string; workspaceRoot: string;
    mode: LocalT3Mode; tokenCap: number | null; routeRevision: string | null; budgetDigest: string | null }): boolean {
    if (!row) return false;
    return row.workspace_root === expected.workspaceRoot && row.mode === expected.mode && row.token_cap === expected.tokenCap &&
      row.route_revision === expected.routeRevision && row.route_budget_digest === expected.budgetDigest;
  }
  function tokenTransaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = work();
      db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* original failure is authoritative */ }
      throw error;
    }
  }
  const claim = db.prepare(`INSERT INTO amplification_publications(publication_id, image_digest, receiver_id, state)
    VALUES (?, ?, ?, 'pending') ON CONFLICT(publication_id) DO NOTHING`);
  const claimWork = db.prepare(`INSERT INTO amplification_publications(publication_id, work_digest, receiver_id, work_run_id, work_snapshot_id, state)
    VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(publication_id) DO NOTHING`);
  const claimScopedWork = (() => {
    // Existing journals remain readable and keep their legacy non-canary path.
    try {
      return db.prepare(`INSERT INTO amplification_publications(publication_id, work_digest, receiver_id, work_run_id,
        work_snapshot_id, state, source_plan_digest) VALUES (?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT(publication_id) DO NOTHING`);
    } catch { return null; }
  })();
  const canaryTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'amplification_canary_scopes'").get();
  const readCanaryRun = canaryTable ? db.prepare('SELECT 1 FROM amplification_canary_scopes WHERE run_id = ?') : null;
  const claimDelivery = db.prepare(`INSERT INTO amplification_publications(
    publication_id, work_digest, image_digest, receiver_id, work_run_id, work_snapshot_id, state
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(publication_id) DO NOTHING`);
  const read = db.prepare('SELECT image_digest, work_digest, work_run_id, work_snapshot_id, offer_json, result_json, receiver_id, state FROM amplification_publications WHERE publication_id = ?');
  const bindResult = db.prepare(`UPDATE amplification_publications SET image_digest = ?, offer_json = ?, state = 'ready'
    WHERE publication_id = ? AND work_digest = ? AND image_digest IS NULL AND state = 'pending'`);
  const checkpointResult = db.prepare(`UPDATE amplification_publications SET result_json = ?, state = 'computed'
    WHERE publication_id = ? AND work_digest = ? AND receiver_id = ? AND image_digest IS NULL AND state = 'pending'`);
  const bindComputed = db.prepare(`UPDATE amplification_publications SET image_digest = ?, offer_json = ?, state = 'ready'
    WHERE publication_id = ? AND result_json = ? AND receiver_id = ? AND image_digest IS NULL AND state = 'computed'`);
  const claimReady = db.prepare(`UPDATE amplification_publications SET state = 'pending'
    WHERE publication_id = ? AND image_digest = ? AND receiver_id = ? AND state = 'ready'`);
  const returnReady = db.prepare(`UPDATE amplification_publications SET state = 'ready'
    WHERE publication_id = ? AND image_digest = ? AND receiver_id = ? AND offer_json IS NOT NULL AND state = 'pending'`);
  const confirm = db.prepare(`UPDATE amplification_publications SET state = 'appended'
    WHERE publication_id = ? AND image_digest = ? AND state = 'pending'`);
  const settle = db.prepare(`UPDATE amplification_publications SET state = ?
    WHERE publication_id = ? AND image_digest = ? AND receiver_id = ? AND state = 'pending'`);
  const clear = db.prepare(`DELETE FROM amplification_publications
    WHERE publication_id = ? AND image_digest = ? AND state = 'pending'`);
  function confirmAppend(publicationId: string, digest: string): AmplificationPublicationResult {
    try { return Number(confirm.run(publicationId, digest).changes) === 1 ? 'appended' : 'append-outcome-unknown'; }
    catch { return 'append-outcome-unknown'; }
  }
  /** Both direct publications and readback deliveries use this terminal path
   * only after winning an atomic claim. Unknown outcomes are never cleared. */
  function appendClaimed(publicationId: string, digest: string, receiverId: string, reply: Reply,
    owner: AmplificationReplyAppender, signal?: AbortSignal): AmplificationPublicationResult {
    const outcome = appendAmplificationReply(reply, owner, signal, bindingFor(publicationId, digest, receiverId));
    if (outcome === 'appended') return confirmAppend(publicationId, digest);
    if (outcome === 'append-outcome-unknown' || outcome === 'historical') return 'append-outcome-unknown';
    try { return Number(clear.run(publicationId, digest).changes) === 1 ? outcome : 'publication-state-unproved'; }
    catch { return 'publication-state-unproved'; }
  }
  function appendSaved(publicationId: string, digest: string, receiverId: string, reply: Reply,
    owner: AmplificationReplyAppender, signal?: AbortSignal): AmplificationPublicationResult {
    try {
      if (Number(claimReady.run(publicationId, digest, receiverId).changes) !== 1) {
        const prior = read.get(publicationId);
        if (!prior || prior.image_digest !== digest || prior.receiver_id !== receiverId) return 'publication-state-unproved';
        return historic(prior.state) ?? 'append-outcome-unknown';
      }
    } catch { return 'publication-state-unproved'; }
    const outcome = appendAmplificationReply(reply, owner, signal, bindingFor(publicationId, digest, receiverId));
    if (outcome === 'appended') return confirmAppend(publicationId, digest);
    if (outcome === 'historical' || outcome === 'append-outcome-unknown') return 'append-outcome-unknown';
    // A known no-write result allows the exact artifact to be offered again.
    try { return Number(returnReady.run(publicationId, digest, receiverId).changes) === 1 ? outcome : 'publication-state-unproved'; }
    catch { return 'publication-state-unproved'; }
  }
  function settleRunTokens(identity: RunIdentity, id: string, binding: ReservationBinding, used: number): boolean {
    if (!Number.isSafeInteger(used) || used < 0) return false;
    return tokenTransaction(() => {
      const row = db.prepare(`SELECT r.reserved, r.used FROM amplification_token_reservations r
        JOIN amplification_run_modes m ON m.run_id = r.run_id
        WHERE r.reservation_id = ? AND r.run_id = ? AND m.workspace_root = ? AND m.mode = '${AMPLIFIED_T3_MODE}'
          AND r.publication_id = ? AND r.image_digest = ?`)
        .get(id, identity.runId, identity.workspaceRoot, binding.publicationId, binding.imageDigest);
      if (!row || typeof row.reserved !== 'number' || used > row.reserved) return false;
      if (row.used !== null) return row.used === used;
      const slack = row.reserved - used;
      const debit = db.prepare(`UPDATE amplification_run_modes SET charged = charged - ?
        WHERE run_id = ? AND charged >= ?`).run(slack, identity.runId, slack).changes;
      if (Number(debit) !== 1 || Number(db.prepare('UPDATE amplification_token_reservations SET used = ? WHERE reservation_id = ? AND used IS NULL')
        .run(used, id).changes) !== 1) throw new Error('invalid-reservation-balance');
      return true;
    });
  }

  /** Validate the raw reservation row columns and receipt context shape. */
  function provedReservationRow(row: Record<string, unknown>, used: unknown): { reservationId: string; imageDigest: string;
    reserved: number; caps: ReservationCaps | null; receipt: unknown } {
    const { reservation_id: reservationId, image_digest: imageDigest, reserved, receipt_context: receipt } = row;
    if (typeof reservationId !== 'string' || !validId(reservationId) || typeof imageDigest !== 'string' || !/^[a-f0-9]{64}$/.test(imageDigest) ||
        typeof reserved !== 'number' || !natural(reserved) || reserved === 0 ||
        (used !== null && (typeof used !== 'number' || !natural(used) || used > reserved))) throw new Error('unproved-reservation');
    const caps = typeof receipt === 'string' ? JSON.parse(receipt) as ReservationCaps : null;
    if (receipt !== null && (!caps || !validCaps(caps, reserved))) throw new Error('unproved-reservation-context');
    return { reservationId, imageDigest, reserved, caps, receipt };
  }

  function parseRequestBudgetRow(row: Record<string, unknown>, publicationId: string) {
    const { used } = row;
    const proved = provedReservationRow(row, used);
    const { reservationId, imageDigest, reserved, caps } = proved;
    const request = caps?.requestBudget;
    return { reservationId, publicationId, imageDigest, reserved, used, settlement: used === null ? 'held' : 'settled',
      routeRevision: caps?.routeRevision ?? null, guardedInput: caps?.input ?? null, outputCap: caps?.output ?? null,
      extraReasoningCap: caps?.extraReasoning ?? null, inputUpper: request?.inputUpper ?? null, inputGuard: request?.inputGuard ?? null,
      requestDigest: request?.requestDigest ?? null };
  }

  function readPublicationRequestBudget(identity: RunIdentity, publicationId: string, reservationId: string) {
    if (!validId(identity.runId) || !validId(publicationId) || !validId(reservationId)) return null;
    try {
      const row = db.prepare(`SELECT r.reservation_id, r.image_digest, r.reserved, r.used, r.receipt_context
        FROM amplification_token_reservations r JOIN amplification_run_modes m ON m.run_id = r.run_id
        WHERE r.reservation_id = ? AND r.run_id = ? AND r.publication_id = ? AND m.workspace_root = ? AND m.mode = '${AMPLIFIED_T3_MODE}'`)
        .get(reservationId, identity.runId, publicationId, identity.workspaceRoot);
      return row ? parseRequestBudgetRow(row, publicationId) : null;
    } catch { return null; }
  }

  /** Fence the actual host dispatch even if a differently composed adapter
   * returns a synthetic hold or settlement. The generic path is unchanged. */
  function canaryDispatchAdapter(identity: RunIdentity, publicationId: string, adapter: HostArgs[5]): HostArgs[5] {
    type Admitted = { id: string; matches: (row: ReturnType<typeof readPublicationRequestBudget>) => boolean };
    const admitted = new WeakMap<Readonly<FinalAmplificationRequest>, Admitted>();
    const finalize = adapter.finalizeRequest;
    const guarded: AmplificationAdapter<unknown> = {
      ...(finalize ? { finalizeRequest: draft => finalize.call(adapter, draft) } : {}),
      currentRouteRevision: () => adapter.currentRouteRevision(),
      countInput: (image, signal) => adapter.countInput(image, signal),
      async send(image, signal, reservationId, binding) {
        const entry = admitted.get(image);
        admitted.delete(image);
        const row = entry && readPublicationRequestBudget(identity, publicationId, entry.id);
        if (signal?.aborted || !entry || entry.id !== reservationId || !row || row.settlement !== 'held' || !entry.matches(row)) {
          throw new Error('amplification-canary-dispatch-unproved');
        }
        return adapter.send(image, signal, reservationId, binding);
      },
      runLedger: {
        reserve(budget, image) {
          const held = adapter.runLedger?.reserve(budget, image);
          if (!held) return null;
          const { reservationId } = held;
          const imageDigest = amplificationLedgerImageDigest(image), requestDigest = amplificationRequestDigest(image);
          const matches: Admitted['matches'] = row => !!row && row.imageDigest === imageDigest &&
            row.requestDigest === requestDigest && row.routeRevision === image.routeRevision &&
            row.reserved === budget.reservedTokens && row.inputUpper === budget.inputUpperBound && row.guardedInput === budget.guardedInput &&
            row.inputGuard === budget.guardedInput - budget.inputUpperBound && row.outputCap === image.maxOutput &&
            row.extraReasoningCap === budget.reservedTokens - budget.guardedInput - image.maxOutput;
          const row = readPublicationRequestBudget(identity, publicationId, reservationId);
          if (!row || row.settlement !== 'held' || !matches(row)) throw new Error('amplification-canary-reservation-unproved');
          admitted.set(image, { id: reservationId, matches });
          return { reservationId, settle(used) {
            if (!held.settle(used)) return false;
            const settled = readPublicationRequestBudget(identity, publicationId, reservationId);
            return !!settled && matches(settled) && settled.settlement === 'settled' && settled.used === used;
          } };
        },
      },
    };
    return guarded;
  }

  /** Classify the durable row an existing publication can be reconciled from. */
  function reconcilePriorRow(publicationId: string, receiverId: string, expectedScope: { runId: string; snapshotId: string } | null):
    { imageDigest: string } | { status: AmplificationPublicationResult } {
    try {
      const prior = read.get(publicationId);
      if (!prior || prior.receiver_id !== receiverId || (expectedScope &&
          (prior.work_run_id !== expectedScope.runId || prior.work_snapshot_id !== expectedScope.snapshotId))) {
        return { status: 'publication-state-unproved' };
      }
      const done = historic(prior.state);
      if (done) return { status: done };
      // Ready has no in-flight append; a readback here must not race or seal
      // an offer that has not reached the receiver.
      if (prior.state !== 'pending' || typeof prior.image_digest !== 'string') return { status: 'publication-state-unproved' };
      return { imageDigest: prior.image_digest };
    } catch { return { status: 'publication-state-unproved' }; }
  }

  /** Classify a durable publication row as computed or ready for re-offer. */
  function classifyResumablePublication(publicationId: string, receiverId: string, currentScope: { runId: string; snapshotId: string }):
    { status: InvocationResult } |
    { computed?: { json: string; saved: StoredAmplificationResult }; ready?: { saved: StoredAmplificationOffer; digest: string } } {
    try {
      const prior = read.get(publicationId);
      if (!prior || prior.receiver_id !== receiverId || typeof prior.work_digest !== 'string') {
        return { status: { status: 'publication-state-unproved' } };
      }
      if (prior.work_run_id !== currentScope.runId || prior.work_snapshot_id !== currentScope.snapshotId) {
        return { status: { status: 'publication-conflict' } };
      }
      if (prior.state === 'computed' && typeof prior.result_json === 'string') {
        const result = JSON.parse(prior.result_json) as StoredAmplificationResult;
        if (result?.artifact?.runId !== currentScope.runId || result.artifact.snapshotId !== currentScope.snapshotId) {
          return { status: { status: 'publication-conflict' } };
        }
        return { computed: { json: prior.result_json, saved: result } };
      }
      if (typeof prior.offer_json !== 'string' || typeof prior.image_digest !== 'string') {
        return { status: { status: 'invocation-outcome-unknown' } };
      }
      const saved = JSON.parse(prior.offer_json) as StoredAmplificationOffer;
      if (saved?.artifact?.runId !== currentScope.runId || saved.artifact.snapshotId !== currentScope.snapshotId) {
        return { status: { status: 'publication-conflict' } };
      }
      const done = historic(prior.state);
      if (done) return { status: { status: done } };
      if (prior.state !== 'ready') return { status: { status: 'append-outcome-unknown' } };
      return { ready: { saved, digest: prior.image_digest } };
    } catch { return { status: { status: 'publication-state-unproved' } }; }
  }

  /** Re-offer a checkpointed computed result and bind it as the durable image. */
  async function resumeComputedPublication(publicationId: string, receiverId: string, currentScope: { runId: string; snapshotId: string },
    caps: Pick<HostArgs[3], 'maxReplyBytes' | 'maxArtifactBytes'>, computed: { json: string; saved: StoredAmplificationResult },
    owner: AmplificationHostPorts & AmplificationReplyAppender, signal?: AbortSignal): Promise<InvocationResult> {
    const reply = await prepareStoredAmplificationResult(currentScope, computed.saved, caps, owner, signal);
    if (!reply) return { status: 'result-artifact-unproved' };
    if (reply.kind === 'paused') return { status: 'result-paused', reason: reply.reason };
    const image = amplificationPublicationDigest(reply, owner);
    if (!image) return { status: 'unproved-reply' };
    const offer = await storeAmplificationOffer(reply, owner, caps.maxArtifactBytes, signal);
    if (!offer) return { status: signal?.aborted ? 'cancelled' : 'result-artifact-unproved' };
    try {
      if (Number(bindComputed.run(image, JSON.stringify(offer), publicationId, computed.json, receiverId).changes) !== 1) {
        const prior = read.get(publicationId);
        if (prior?.receiver_id !== receiverId || prior.result_json !== computed.json) return { status: 'publication-state-unproved' };
        return { status: historic(prior.state) ?? (prior.state === 'ready' ? 'result-ready' : 'append-outcome-unknown') };
      }
    } catch { return { status: 'publication-state-unproved' }; }
    return { status: appendSaved(publicationId, image, receiverId, reply, owner, signal) };
  }

  /** Atomically claim the publication ID, checking any canary route contract
   * in the same transaction so scope pinning cannot race or drift. */
  function claimPublicationWork(publicationId: string, work: string, receiverId: string,
    request: { runId: string; snapshotId: string }, policy: HostArgs[1], settings: HostArgs[2],
    sourcePlanDigest: string | undefined): { status: InvocationResult } | { canaryIdentity: RunIdentity | undefined } {
    let canaryIdentity: RunIdentity | undefined;
    try {
      const claim = tokenTransaction(() => {
        if (readCanaryRun?.get(request.runId)) {
          const mode = readMode(request.runId);
          const candidate = fingerprintAmplificationRoute(policy, settings.extractOutput, settings.reduceOutput, settings.responseFormat);
          if (mode?.mode !== AMPLIFIED_T3_MODE || typeof mode.workspace_root !== 'string' || !candidate ||
              mode.route_revision !== candidate.routeRevision || mode.route_budget_digest !== candidate.budgetDigest) return null;
          canaryIdentity = { runId: request.runId, workspaceRoot: mode.workspace_root };
        }
        return claimScopedWork
          ? claimScopedWork.run(publicationId, work, receiverId, request.runId, request.snapshotId, sourcePlanDigest ?? null)
          : claimWork.run(publicationId, work, receiverId, request.runId, request.snapshotId);
      });
      if (claim === null) return { status: { status: 'publication-state-unproved', reason: 'canary-route-budget-unproved' } };
      if (Number(claim.changes) !== 1) {
        const prior = read.get(publicationId);
        if (!prior) return { status: { status: 'publication-state-unproved' } };
        if (prior.work_digest !== work || prior.receiver_id !== receiverId) return { status: { status: 'publication-conflict' } };
        const claimed = historic(prior.state) ?? (prior.state === 'ready' || prior.state === 'computed' ? 'result-ready' : 'invocation-outcome-unknown');
        return { status: { status: claimed } };
      }
    } catch { return { status: { status: 'publication-state-unproved' } }; }
    return { canaryIdentity };
  }

  /** Static validation of run settings and host-selected extract ranges. */
  function validatePublicationSettings(settings: HostArgs[2], sources: readonly string[]):
    { failure: InvocationResult } | { runSettings: HostArgs[2]; selectedRanges: ReturnType<typeof snapshotAmplificationRanges> | undefined } {
    if (!validAmplificationResponseFormat(settings.responseFormat)) {
      return { failure: { status: 'publication-state-unproved', reason: 'invalid-response-format' } };
    }
    if (!validAmplificationPageLimit(settings.maxClaimPages, settings.responseFormat)) {
      return { failure: { status: 'publication-state-unproved', reason: 'invalid-claim-page-limit' } };
    }
    if (!validAmplificationSkipLimit(settings.maxSkippedShards, settings.responseFormat)) {
      return { failure: { status: 'publication-state-unproved', reason: 'invalid-shard-skip-limit' } };
    }
    if (settings.objective !== undefined && !validAmplificationObjective(settings.objective)) {
      return { failure: { status: 'publication-state-unproved', reason: 'invalid-objective' } };
    }
    const selectedRanges = settings.extractRanges === undefined ? undefined :
      snapshotAmplificationRanges(settings.extractRanges, sources);
    if (settings.extractRanges !== undefined && (settings.responseFormat !== 'claim-union/v1' || !selectedRanges)) {
      return { failure: { status: 'publication-state-unproved', reason: 'invalid-extract-ranges' } };
    }
    return { runSettings: selectedRanges ? { ...settings, extractRanges: selectedRanges } : settings, selectedRanges };
  }

  /** Prove the supplement lineage pairing, then derive the run lineage metadata. */
  function buildPublicationLineage(publicationId: string, settings: HostArgs[2], request: { runId: string; snapshotId: string; sources: readonly string[] },
    sourcePlanDigest: string | undefined, supplementOf: string | undefined, selectedRanges: ReturnType<typeof snapshotAmplificationRanges> | undefined,
    expectedExtents: readonly AmplificationSourceExtent[] | undefined):
    { failure: InvocationResult } | { lineage: Parameters<typeof runAmplificationHost>[8];
      pinnedExtents: ReturnType<typeof snapshotAmplificationSourceExtents> | undefined } {
    const pinnedExtents = expectedExtents === undefined ? undefined : snapshotAmplificationSourceExtents(expectedExtents);
    if (supplementOf !== undefined && (!validId(supplementOf) || supplementOf === publicationId || !selectedRanges || sourcePlanDigest === undefined ||
        !pinnedExtents || pinnedExtents.length !== request.sources.length || pinnedExtents.some((e, i) => e.id !== request.sources[i]))) {
      return { failure: { status: 'publication-state-unproved', reason: 'unproved-supplement-lineage' } };
    }
    const lineage = sourcePlanDigest === undefined ? undefined : {
      materialsIdentity: amplificationMaterialsIdentity(sourcePlanDigest, request.sources, settings.objective),
      ...(supplementOf === undefined || !pinnedExtents ? {} : { supplementOf, expectedExtents: pinnedExtents }),
    };
    return { lineage, pinnedExtents };
  }

  /** Deterministic execution fingerprint of the exact run inputs. */
  function publicationWorkDigest(receiverId: string, request: { runId: string; snapshotId: string; sources: readonly string[] },
    policy: HostArgs[1], settings: HostArgs[2], caps: HostArgs[3], sourcePlanDigest: string | undefined, supplementOf: string | undefined,
    pinnedExtents: ReturnType<typeof snapshotAmplificationSourceExtents> | undefined,
    selectedRanges: ReturnType<typeof snapshotAmplificationRanges> | undefined): string {
    return createHash('sha256').update(JSON.stringify([
      'local-amplification/v1', receiverId, request.runId, request.snapshotId, request.sources,
      policy.routeRevision, policy.input, policy.total, policy.output, policy.inputGuard, policy.extraReasoning,
      settings.maxShardChars, settings.maxGroupSize, settings.maxSummaryChars, settings.maxCitations,
      settings.maxEvidenceChars, settings.maxTotalTokens, settings.maxChecks, settings.maxCalls,
      settings.extractOutput, settings.reduceOutput, caps.maxSources, caps.maxSourceBytes, caps.maxInputBytes,
      caps.maxReplyBytes, caps.maxArtifactBytes,
      ...(settings.requireUsageReceipt === true ? [['require-usage-receipt/v1']] : []),
      // Keep the prior execution fingerprint for the default disabled policy.
      ...(settings.maxRecoverySplits === undefined || settings.maxRecoverySplits === 0 ? [] : [settings.maxRecoverySplits]),
      ...(sourcePlanDigest === undefined ? [] : [['source-plan/v1', sourcePlanDigest]]),
      ...(settings.objective === undefined ? [] : [['task-objective/v1', settings.objective]]),
      ...(settings.responseFormat ? [['response-format', settings.responseFormat]] : []),
      ...((settings.maxClaimPages ?? 1) > 1 ? [['claim-pages/v1', settings.maxClaimPages]] : []),
      ...(settings.maxSkippedShards ? [['skip-failed-shards/v1', settings.maxSkippedShards]] : []),
      ...(selectedRanges ? [['extract-ranges/v1', selectedRanges.map(r => [r.id, r.start, r.end])]] : []),
      ...(supplementOf === undefined ? [] : [['supplement-of/v2', supplementOf, pinnedExtents]]),
    ], (_, value: unknown) => value === undefined ? { absent: true }
      : typeof value === 'number' && !Number.isFinite(value) ? { invalidNumber: String(value) } : value)).digest('hex');
  }

  /** The final usage receipt must match the reservation binding and caps. */
  function provedFinalUsage(receipt: AmplificationFinalUsage, binding: AmplificationUsageBinding, id: string,
    caps: ReservationCaps): boolean {
    const { final, runId, workspaceRoot, reservationId, publicationId, imageDigest, routeRevision, input, output, extraReasoning } = receipt;
    return final === true && runId === binding.runId && workspaceRoot === binding.workspaceRoot && reservationId === id &&
      publicationId === binding.publicationId && imageDigest === binding.imageDigest && routeRevision === binding.routeRevision &&
      [input, output, extraReasoning].every(natural) && input <= caps.input && output <= caps.output &&
      extraReasoning <= caps.extraReasoning;
  }

  /** Static request checks for a page-delivery publication intent. */
  function pageDeliveryGate(publicationId: string, sourcePublicationId: string, page: number,
    scope: Pick<HostArgs[0], 'runId' | 'snapshotId'>, owner: AmplificationReplyAppender,
    signal: AbortSignal | undefined, sourceVerificationKey: string | undefined):
    { failure: InvocationResult } | { receiverId: string; runId: string; snapshotId: string } {
    if (!validId(publicationId) || !validId(sourcePublicationId) || sourcePublicationId === publicationId) {
      return { failure: { status: 'invalid-publication-id' } };
    }
    if (!Number.isSafeInteger(page) || page < 1 || page > maxAmplificationClaimPages) {
      return { failure: { status: 'published-claim-page-unproved' } };
    }
    if (signal?.aborted) return { failure: { status: 'cancelled' } };
    const receiverId = owner.publicationReceiverId, { runId, snapshotId } = scope;
    if (![receiverId, runId, snapshotId].every(validId)) return { failure: { status: 'unproved-reply' } };
    if (sourceVerificationKey !== undefined && (typeof sourceVerificationKey !== 'string' || !/^[a-f0-9]{64}$/.test(sourceVerificationKey))) {
      return { failure: { status: 'publication-state-unproved' } };
    }
    return { receiverId, runId, snapshotId };
  }

  return {
    canFenceCanary(): boolean {
      try {
        if (!claimScopedWork) return false;
        db.prepare('SELECT run_id, scope_digest, publication_id, receiver_id, snapshot_id, source_plan_digest FROM amplification_canary_scopes LIMIT 0');
        return db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type = 'trigger' AND name IN
          ('amplification_canary_publication_fence', 'amplification_canary_reservation_fence',
           'amplification_canary_work_reservation_fence', 'amplification_canary_hold_reservation_fence')`).get()?.n === 4;
      }
      catch { return false; }
    },
    /** One scope per isolated Run even if the profile is reloaded. Refuse to
     * backfill a missing fence on a Run that already has publication work. */
    canaryScope(identity: RunIdentity, scope: CanaryJournalScope, scopeDigest: string, action: 'inspect' | 'pin' | 'match'): boolean {
      const { publicationId, receiverId, snapshotId, sourcePlanDigest } = scope;
      if (!validId(identity.runId) || !validId(publicationId) || !validId(receiverId) ||
          typeof snapshotId !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshotId) ||
          typeof scopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(scopeDigest) ||
          typeof sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourcePlanDigest)) return false;
      function check() {
        const { runId, workspaceRoot } = identity;
        const mode = readMode(runId);
        if (mode?.mode !== AMPLIFIED_T3_MODE || mode.workspace_root !== workspaceRoot || !mode.route_revision || !mode.route_budget_digest) return false;
        const prior = db.prepare(`SELECT scope_digest, publication_id, receiver_id, snapshot_id, source_plan_digest
          FROM amplification_canary_scopes WHERE run_id = ?`).get(runId);
        if (prior || action === 'match') return prior?.scope_digest === scopeDigest && prior?.publication_id === publicationId &&
          prior.receiver_id === receiverId && prior.snapshot_id === snapshotId && prior.source_plan_digest === sourcePlanDigest;
        if (db.prepare('SELECT 1 FROM amplification_publications WHERE work_run_id = ? LIMIT 1').get(runId) ||
            db.prepare('SELECT 1 FROM amplification_token_reservations WHERE run_id = ? LIMIT 1').get(runId)) return false;
        if (action === 'inspect') return true;
        return Number(db.prepare(`INSERT INTO amplification_canary_scopes
          (run_id, scope_digest, publication_id, receiver_id, snapshot_id, source_plan_digest) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(runId, scopeDigest, publicationId, receiverId, snapshotId, sourcePlanDigest).changes) === 1;
      }
      try { return action === 'pin' ? tokenTransaction(check) : check(); }
      catch { return false; }
    },
    /** Trusted local readback: no binding is disclosed for pending or foreign work. */
    confirmedBinding(publicationId: string, scope: Pick<HostArgs[0], 'runId' | 'snapshotId'>,
      receiverId: string): AmplificationPublicationBinding | null {
      if (!validId(publicationId) || !validId(receiverId)) return null;
      const row = read.get(publicationId);
      if (!row || row.state !== 'appended' || row.receiver_id !== receiverId ||
          row.work_run_id !== scope.runId || row.work_snapshot_id !== scope.snapshotId ||
          typeof row.image_digest !== 'string' || !/^[a-f0-9]{64}$/.test(row.image_digest)) return null;
      return bindingFor(publicationId, row.image_digest, receiverId);
    },
    close(): void { db.close(); },
    canPinNewRunMode(): boolean {
      try {
        readMode('');
        db.prepare('SELECT reservation_id, receipt_context FROM amplification_token_reservations');
        return true;
      } catch { return false; }
    },
    /** Trusted new-Run setup only, before exposing tools. Never called during resume. */
    pinNewRunMode(identity: RunIdentity, mode: LocalT3Mode, tokenCap: number | null = null,
      contract: AmplificationRouteContract | null = null): 'pinned' | 'conflict' | 'unproved' {
      const { runId, workspaceRoot } = identity;
      if (!validId(runId) || typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isT3Mode(mode)) return 'unproved';
      if (tokenCap !== null && (!Number.isSafeInteger(tokenCap) || tokenCap <= 0)) return 'unproved';
      const routeRevision = contract?.routeRevision ?? null, budgetDigest = contract?.budgetDigest ?? null;
      if (contract && (mode !== AMPLIFIED_T3_MODE || typeof routeRevision !== 'string' || !routeRevision.trim() ||
          typeof budgetDigest !== 'string' || !/^[a-f0-9]{64}$/.test(budgetDigest))) return 'unproved';
      try {
        const changes = db.prepare('INSERT INTO amplification_run_modes(run_id, workspace_root, mode, token_cap, route_revision, route_budget_digest) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING')
          .run(runId, workspaceRoot, mode, tokenCap, routeRevision, budgetDigest).changes;
        if (Number(changes) === 1) return 'pinned';
        return runModeRowMatches(readMode(runId), { runId, workspaceRoot, mode, tokenCap, routeRevision, budgetDigest }) ? 'pinned' : 'conflict';
      } catch { return 'unproved'; }
    },
    /** Debit and mint a receipt handle atomically; do not persist request text. */
    reserveRunTokens(identity: RunIdentity, tokens: number, binding: ReservationBinding, caps?: ReservationCaps): string | null {
      if (!Number.isSafeInteger(tokens) || tokens <= 0 || !validId(binding.publicationId) ||
          !/^[a-f0-9]{64}$/.test(binding.imageDigest) || (caps && !validCaps(caps, tokens))) throw new Error('invalid-run-reservation');
      try {
        return tokenTransaction(() => {
          const changes = db.prepare(`UPDATE amplification_run_modes SET charged = charged + ?
            WHERE run_id = ? AND workspace_root = ? AND mode = '${AMPLIFIED_T3_MODE}' AND ? <= token_cap - charged
              AND (route_revision IS NULL OR route_revision = ?)`)
            .run(tokens, identity.runId, identity.workspaceRoot, tokens, caps?.routeRevision ?? null).changes;
          if (Number(changes) !== 1) return null;
          const id = randomUUID();
          db.prepare('INSERT INTO amplification_token_reservations VALUES (?, ?, ?, ?, ?, NULL, ?)')
            .run(id, identity.runId, binding.publicationId, binding.imageDigest, tokens, caps ? JSON.stringify(caps) : null);
          return id;
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'amplification-canary-reservation-fence') return null;
        throw error;
      }
    },
    /** A validated receipt may only settle its original allocation, once. */
    settleRunTokens,
    async reconcileRunTokens(identity: RunIdentity, id: string, authority: AmplificationUsageAuthority,
      signal?: AbortSignal): Promise<'settled' | 'held' | 'unproved' | 'cancelled'> {
      if (signal?.aborted) return 'cancelled';
      const expected = Object.freeze({ runId: identity.runId, workspaceRoot: identity.workspaceRoot });
      let binding: AmplificationUsageBinding, caps: ReservationCaps;
      try {
        const row = db.prepare(`SELECT r.publication_id, r.image_digest, r.reserved, r.receipt_context
          FROM amplification_token_reservations r JOIN amplification_run_modes m ON m.run_id = r.run_id
          WHERE r.reservation_id = ? AND r.run_id = ? AND m.workspace_root = ? AND m.mode = '${AMPLIFIED_T3_MODE}'`)
          .get(id, expected.runId, expected.workspaceRoot);
        if (!row || typeof row.publication_id !== 'string' || typeof row.image_digest !== 'string' ||
            typeof row.reserved !== 'number' || typeof row.receipt_context !== 'string') return 'unproved';
        caps = JSON.parse(row.receipt_context) as ReservationCaps;
        if (!caps || !validCaps(caps, row.reserved) || authority.routeRevision !== caps.routeRevision) return 'unproved';
        binding = Object.freeze({ ...expected, reservationId: id, publicationId: row.publication_id,
          imageDigest: row.image_digest, routeRevision: caps.routeRevision });
      } catch { return 'unproved'; }
      let receipt: AmplificationFinalUsage | null;
      try { receipt = await authority.readFinalUsage(binding, signal); }
      catch { return signal?.aborted ? 'cancelled' : 'held'; }
      if (signal?.aborted) return 'cancelled';
      if (!receipt) return 'held';
      if (!provedFinalUsage(receipt, binding, id, caps)) return 'unproved';
      try { return settleRunTokens(expected, id, binding, receipt.input + receipt.output + receipt.extraReasoning) ? 'settled' : 'unproved'; }
      catch { return 'unproved'; }
    },
    readPublicationRequestBudget,
    /** Local reservation evidence only; does not attest that the transport
     * sent a request, supply provider costs, or fill missing historical data. */
    listPublicationRequestBudgets(identity: RunIdentity, publicationId: string, after?: string, limit = 50) {
      if (!validId(identity.runId) || !validId(publicationId) || (after !== undefined && !validId(after)) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
      try {
        const mode = readMode(identity.runId);
        if (!mode || mode.workspace_root !== identity.workspaceRoot || mode.mode !== AMPLIFIED_T3_MODE) return null;
        const rows = db.prepare(`SELECT reservation_id, image_digest, reserved, used, receipt_context
          FROM amplification_token_reservations WHERE run_id = ? AND publication_id = ? AND reservation_id > ?
          ORDER BY reservation_id LIMIT ?`).all(identity.runId, publicationId, after ?? '', limit + 1);
        const reservations = rows.slice(0, limit).map(row => parseRequestBudgetRow(row, publicationId));
        return { reservations, next: rows.length > limit ? reservations[reservations.length - 1]!.reservationId : null };
      } catch { return null; }
    },
    /** Operator-only metadata. Cursor is exclusive; restart from the first
     * page to discover new holds added while paging. No request body is stored. */
    listHeldRunTokens(identity: RunIdentity, after?: string, limit = 50) {
      if (!validId(identity.runId) || (after !== undefined && !validId(after)) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
      try {
        const mode = readMode(identity.runId);
        if (!mode || mode.workspace_root !== identity.workspaceRoot || mode.mode !== AMPLIFIED_T3_MODE) return null;
        const rows = db.prepare(`SELECT reservation_id, publication_id, image_digest, reserved, receipt_context
          FROM amplification_token_reservations
          WHERE run_id = ? AND used IS NULL AND reservation_id > ? ORDER BY reservation_id LIMIT ?`)
          .all(identity.runId, after ?? '', limit + 1);
        const holds = rows.slice(0, limit).map(row => {
          const { reservation_id: reservationId, publication_id: publicationId, image_digest: imageDigest, reserved } = row;
          if (typeof reservationId !== 'string' || !validId(reservationId) || typeof publicationId !== 'string' || !validId(publicationId) ||
              typeof imageDigest !== 'string' || !/^[a-f0-9]{64}$/.test(imageDigest) || typeof reserved !== 'number' ||
              !Number.isSafeInteger(reserved) || reserved <= 0) throw new Error('unproved-reservation');
          const caps = typeof row.receipt_context === 'string' ? JSON.parse(row.receipt_context) as ReservationCaps : null;
          const routeRevision = caps && validCaps(caps, reserved) ? caps.routeRevision : null;
          return { reservationId, publicationId, imageDigest, reserved, routeRevision };
        });
        return { holds, next: rows.length > limit ? holds[holds.length - 1]!.reservationId : null };
      } catch { return null; }
    },
    readRunBudget(identity: RunIdentity) {
      try {
        const row = db.prepare(`SELECT m.token_cap, m.charged,
          coalesce(sum(r.used), 0) AS settled,
          coalesce(sum(CASE WHEN r.used IS NULL THEN r.reserved ELSE 0 END), 0) AS held
          FROM amplification_run_modes m LEFT JOIN amplification_token_reservations r ON r.run_id = m.run_id
          WHERE m.run_id = ? AND m.workspace_root = ? AND m.mode = '${AMPLIFIED_T3_MODE}' GROUP BY m.run_id`)
          .get(identity.runId, identity.workspaceRoot);
        if (!row) return null;
        const { token_cap: cap, charged, settled, held } = row;
        if (typeof cap !== 'number' || typeof charged !== 'number' || typeof settled !== 'number' || typeof held !== 'number' ||
            ![cap, charged, settled, held].every(n => Number.isSafeInteger(n) && n >= 0) || charged !== settled + held || charged > cap) return null;
        return { cap, charged, settled, held, remaining: cap - charged };
      } catch { return null; }
    },
    readPinnedRoute(identity: RunIdentity): AmplificationRouteContract | null {
      try {
        const row = readMode(identity.runId);
        return row && row.workspace_root === identity.workspaceRoot && row.mode === AMPLIFIED_T3_MODE &&
          typeof row.route_revision === 'string' && row.route_revision.trim() && typeof row.route_budget_digest === 'string' &&
          /^[a-f0-9]{64}$/.test(row.route_budget_digest) ? { routeRevision: row.route_revision, budgetDigest: row.route_budget_digest } : null;
      } catch { return null; }
    },
    readRunMode(identity: RunIdentity): LocalT3Mode | null {
      try {
        const row = db.prepare('SELECT workspace_root, mode FROM amplification_run_modes WHERE run_id = ?').get(identity.runId);
        return row && row.workspace_root === identity.workspaceRoot && isT3Mode(row.mode) ? row.mode : null;
      } catch { return null; }
    },
    publish(publicationId: string, reply: Reply, owner: AmplificationReplyAppender,
      signal?: AbortSignal): AmplificationPublicationResult {
      if (!validId(publicationId)) return 'invalid-publication-id';
      const digest = amplificationPublicationDigest(reply, owner), receiverId = owner.publicationReceiverId;
      if (!digest || !validId(receiverId)) return 'unproved-reply';
      if (signal?.aborted) return 'cancelled';
      try {
        // A single write claims the ID before invoking the effect boundary.
        if (Number(claim.run(publicationId, digest, receiverId).changes) !== 1) {
          const prior = read.get(publicationId);
          if (!prior) return 'publication-state-unproved';
          if (prior.work_digest !== null || prior.image_digest !== digest || prior.receiver_id !== receiverId) return 'publication-conflict';
          const done = historic(prior.state);
          if (done) return done;
          return prior.state === 'pending' ? 'append-outcome-unknown' : 'publication-state-unproved';
        }
      } catch { return 'publication-state-unproved'; }

      return appendClaimed(publicationId, digest, receiverId, reply, owner, signal);
    },

    /** Check a stable page delivery intent before measuring or loading it.
     * Preparation must be read-only and already scoped by the host. */
    async publishPageDelivery(publicationId: string, sourcePublicationId: string, page: number,
      scope: Pick<HostArgs[0], 'runId' | 'snapshotId'>, owner: AmplificationReplyAppender,
      prepare: () => Promise<Reply | null>, signal?: AbortSignal, sourceVerificationKey?: string): Promise<InvocationResult> {
      const gate = pageDeliveryGate(publicationId, sourcePublicationId, page, scope, owner, signal, sourceVerificationKey);
      if ('failure' in gate) return gate.failure;
      const { receiverId, runId, snapshotId } = gate;
      const work = createHash('sha256').update(JSON.stringify(['page-delivery/v1', receiverId, runId, snapshotId, sourcePublicationId, page,
        ...(sourceVerificationKey === undefined ? [] : [['source-verification/v1', sourceVerificationKey]]),
      ])).digest('hex');
      function historical(): AmplificationPublicationResult | null {
        const prior = read.get(publicationId);
        if (!prior) return null;
        if (prior.work_digest !== work || prior.receiver_id !== receiverId || prior.work_run_id !== runId ||
            prior.work_snapshot_id !== snapshotId) return 'publication-conflict';
        return historic(prior.state) ?? (prior.state === 'pending' ? 'append-outcome-unknown' : 'publication-state-unproved');
      }
      try {
        const prior = historical();
        if (prior) return { status: prior };
      } catch { return { status: 'publication-state-unproved' }; }

      let offer: Reply | null;
      try { offer = await prepare(); } catch { return { status: 'published-claim-page-unproved' }; }
      if (signal?.aborted) return { status: 'cancelled' };
      // A competing caller may have completed delivery while we were reading
      // or counting. Return its durable outcome even if this offer no longer fits.
      try {
        const prior = historical();
        if (prior) return { status: prior };
        if (!offer) return { status: 'published-claim-page-unproved' };
        if (offer.kind === 'paused') return { status: 'result-paused', reason: offer.reason };
        const digest = amplificationPublicationDigest(offer, owner);
        if (!digest) return { status: 'unproved-reply' };
        if (Number(claimDelivery.run(publicationId, work, digest, receiverId, runId, snapshotId).changes) !== 1) {
          return { status: historical() ?? 'publication-state-unproved' };
        }
        return { status: appendClaimed(publicationId, digest, receiverId, offer, owner, signal) };
      } catch { return { status: 'publication-state-unproved' }; }
    },

    /** Reconcile an existing entry without running or appending. */
    async reconcile(publicationId: string, authority: AmplificationPublicationAuthority,
      signal?: AbortSignal, scope?: Pick<HostArgs[0], 'runId' | 'snapshotId'>): Promise<AmplificationPublicationResult> {
      if (!validId(publicationId)) return 'invalid-publication-id';
      if (signal?.aborted) return 'cancelled';
      const receiverId = authority.receiverId;
      const expectedScope = scope ? { runId: scope.runId, snapshotId: scope.snapshotId } : null;
      const prior = reconcilePriorRow(publicationId, receiverId, expectedScope);
      if ('status' in prior) return prior.status;
      const { imageDigest } = prior;
      const binding = bindingFor(publicationId, imageDigest, receiverId);
      let evidence: AmplificationPublicationEvidence | null;
      try { evidence = await authority.readOutcome(binding, signal); }
      catch { return signal?.aborted ? 'cancelled' : 'append-outcome-unknown'; }
      if (signal?.aborted) return 'cancelled';
      if (!evidence || evidence.receiverId !== receiverId || evidence.publicationId !== publicationId ||
          evidence.imageDigest !== imageDigest) return 'append-outcome-unknown';
      const state = evidence.outcome === 'appended' ? 'appended'
        : evidence.outcome === 'sealed-not-written' ? 'not-appended' : null;
      if (!state) return 'append-outcome-unknown';
      try {
        if (Number(settle.run(state, publicationId, imageDigest, receiverId).changes) === 1) return historic(state)!;
        const now = read.get(publicationId);
        if (now?.image_digest !== imageDigest || now.receiver_id !== receiverId) return 'publication-state-unproved';
        if (now.state !== state) return 'publication-conflict';
        return historic(now.state)!;
      } catch { return 'publication-state-unproved'; }
    },

    /** Local orchestration only. A surviving pending row is not permission to
     * rerun, even if nothing was ultimately appended. Reconciliation is separate. */
    async runAndPublish(publicationId: string, input: HostArgs[0], limits: HostArgs[1], options: HostArgs[2],
      bounds: HostArgs[3], owner: AmplificationHostPorts & AmplificationReplyAppender,
      adapter: HostArgs[5], signal?: AbortSignal, sourcePlanDigest?: string, supplementOf?: string,
      expectedExtents?: readonly AmplificationSourceExtent[]): Promise<InvocationResult> {
      if (!validId(publicationId)) return { status: 'invalid-publication-id' };
      if (signal?.aborted) return { status: 'cancelled' };
      if (sourcePlanDigest !== undefined && (typeof sourcePlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(sourcePlanDigest))) {
        return { status: 'publication-state-unproved' };
      }
      const receiverId = owner.publicationReceiverId;
      if (!validId(receiverId)) return { status: 'unproved-reply' };
      const request = { runId: input.runId, snapshotId: input.snapshotId, sources: [...input.sources] };
      const policy = { ...limits }, settings = { ...options }, caps = { ...bounds };
      const settingsGate = validatePublicationSettings(settings, request.sources);
      if ('failure' in settingsGate) return settingsGate.failure;
      const { runSettings, selectedRanges } = settingsGate;
      const lineage = buildPublicationLineage(publicationId, settings, request, sourcePlanDigest, supplementOf, selectedRanges, expectedExtents);
      if ('failure' in lineage) return lineage.failure;
      // Select fields in fixed order; insertion order of option objects is immaterial.
      const work = publicationWorkDigest(receiverId, request, policy, settings, caps, sourcePlanDigest, supplementOf, lineage.pinnedExtents, selectedRanges);
      const claimed = claimPublicationWork(publicationId, work, receiverId, request, policy, settings, sourcePlanDigest);
      if ('status' in claimed) return claimed.status;
      const canaryIdentity = claimed.canaryIdentity;

      let reply: Reply;
      try {
        // Inherit the policy from the durable scope, not the current entry point.
        const dispatch = canaryIdentity ? canaryDispatchAdapter(canaryIdentity, publicationId, adapter) : adapter;
        const requireUsageReceipt = !!canaryIdentity || runSettings.requireUsageReceipt === true;
        reply = await runAmplificationHost(request, policy, { ...runSettings, requireUsageReceipt }, caps, owner, dispatch, signal, saved => {
          try { return Number(checkpointResult.run(JSON.stringify(saved), publicationId, work, receiverId).changes) === 1; }
          catch { return false; }
        }, lineage.lineage);
      } catch { return { status: 'invocation-outcome-unknown' }; }
      if (reply.kind === 'paused') return { status: 'result-paused', reason: reply.reason };
      const digest = amplificationPublicationDigest(reply, owner);
      if (!digest) return { status: 'unproved-reply' };
      const saved = await storeAmplificationOffer(reply, owner, caps.maxArtifactBytes, signal);
      if (!saved) return { status: signal?.aborted ? 'cancelled' : 'result-artifact-unproved' };
      try {
        if (Number(bindResult.run(digest, JSON.stringify(saved), publicationId, work).changes) !== 1) {
          return { status: 'publication-state-unproved' };
        }
      } catch { return { status: 'publication-state-unproved' }; }
      return { status: appendSaved(publicationId, digest, receiverId, reply, owner, signal) };
    },

    /** Explicit retry of a saved reply, never a retry of the amplification run. */
    async resumePublication(publicationId: string, scope: Pick<HostArgs[0], 'runId' | 'snapshotId'>,
      bounds: Pick<HostArgs[3], 'maxReplyBytes' | 'maxArtifactBytes'>,
      owner: AmplificationHostPorts & AmplificationReplyAppender, signal?: AbortSignal): Promise<InvocationResult> {
      if (!validId(publicationId)) return { status: 'invalid-publication-id' };
      if (signal?.aborted) return { status: 'cancelled' };
      const receiverId = owner.publicationReceiverId;
      const currentScope = { runId: scope.runId, snapshotId: scope.snapshotId };
      const caps = { maxReplyBytes: bounds.maxReplyBytes, maxArtifactBytes: bounds.maxArtifactBytes };
      const classified = classifyResumablePublication(publicationId, receiverId, currentScope);
      if ('status' in classified) return classified.status;
      if (classified.computed) {
        return resumeComputedPublication(publicationId, receiverId, currentScope, caps, classified.computed, owner, signal);
      }
      const { ready } = classified;
      if (!ready) return { status: 'publication-state-unproved' };
      const reply = await reofferAmplificationReply(currentScope, ready.saved, caps, owner, signal);
      if (!reply) return { status: 'result-artifact-unproved' };
      if (reply.kind === 'paused') return { status: 'result-paused', reason: reply.reason };
      if (amplificationPublicationDigest(reply, owner) !== ready.digest) return { status: 'publication-conflict' };
      return { status: appendSaved(publicationId, ready.digest, receiverId, reply, owner, signal) };
    },
  };
}
