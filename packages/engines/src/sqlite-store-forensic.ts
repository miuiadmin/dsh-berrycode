/**
 * R15: a forensic read-only open skips open-time verification on purpose (so a tampered DB stays exportable for
 * inspection), but that must never be reported as "verified". This module owns the explicit open-integrity state plus a
 * read-only observer that re-uses the same three checks `#assertOpenIntegrity` runs — run/event consistency, the event
 * hash chain, and the rollback/truncation anchor. It never writes to the DB.
 */
import { verifyEventHashChain } from '@berrycode/core';
import { StateAnchorTracker, type AnchorReadResult } from './sqlite-store-anchor.js';
import { consistencyDetail } from './sqlite-store-consistency.js';
import type { EventRow, RunConsistencyRow } from './sqlite-store-consistency.js';

const TAMPERED = 'CONTROL_PLANE_TAMPERED' as const;
const UNVERIFIED = 'FORENSIC_UNVERIFIED' as const;

/** `verified` = open-time checks ran and passed; `skipped-forensic` = a forensic open deliberately skipped them. */
export type OpenIntegrityStatus = 'verified' | 'skipped-forensic';

/** What an open observed. `no-anomaly` still means "not verified": the open-time check never ran. */
export type ForensicObservation = { readonly status: 'anomaly' | 'no-anomaly' | 'unobservable'; readonly detail: string };

/** The checks a forensic open deliberately does not run (surfaced so callers can name what is unverified). */
export const FORENSIC_SKIPPED_CHECKS: readonly string[] = ['run/event consistency', 'event hash chain', 'rollback/truncation anchor'];

export type OpenIntegrityState =
  | { readonly openIntegrity: 'verified'; readonly skippedChecks: readonly [] }
  | { readonly openIntegrity: 'skipped-forensic'; readonly skippedChecks: readonly string[] };

/** Read-only accessors a store handle exposes about its open-time verification (installed at open). */
export interface OpenIntegrityAccessors {
  /** `verified` = open-time checks ran and passed; `skipped-forensic` = forensic open deliberately skipped them. */
  readonly openIntegrity: 'verified' | 'skipped-forensic';
  /** The checks a forensic open did not run (empty when verified). */
  readonly openIntegrityState: OpenIntegrityState;
}

export const VERIFIED_OPEN_STATE: OpenIntegrityState = { openIntegrity: 'verified', skippedChecks: [] };
export const FORENSIC_OPEN_STATE: OpenIntegrityState = { openIntegrity: 'skipped-forensic', skippedChecks: FORENSIC_SKIPPED_CHECKS };

/** Forensic handles answer this instead of `{ ok: true }`: the check they skipped cannot count as passed. */
export const FORENSIC_UNVERIFIED = {
  ok: false as const,
  code: UNVERIFIED,
  detail: 'forensic open skipped open-time verification',
};

/** Sentinel verdict shape (structurally `IntegritySentinelResult`). */
export type SentinelResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'CONTROL_PLANE_TAMPERED' | 'FORENSIC_UNVERIFIED'; readonly detail: string };

type ObserveDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

const NO_ANOMALY = 'No offline tamper signature observed; open-time verification was nonetheless SKIPPED (not verified).';

const observe = (fn: () => string | null): ForensicObservation => {
  try {
    const detail = fn();
    return detail === null ? { status: 'no-anomaly', detail: NO_ANOMALY } : { status: 'anomaly', detail };
  } catch (err) {
    // 观察失败（例如只读连接被 SQLite 自身拦下）不是篡改证据，但它同样**不是通过**：单独归类 `unobservable`。
    return { status: 'unobservable', detail: `Unable to inspect state DB: ${err instanceof Error ? err.message : String(err)}` };
  }
};

/** 与 `#assertOpenIntegrity` 同源的三项检查，但只报告、不抛错。 */
export function observeForensicIntegrity(db: ObserveDb, anchorOnDisk: AnchorReadResult, anchorPath: string | null): ForensicObservation {
  return observe(() => {
    const runs = db.prepare('SELECT run_id,state,outcome,pause_reason FROM runs ORDER BY rowid ASC').all() as RunConsistencyRow[];
    for (const run of runs) {
      const events = db.prepare('SELECT kind,event_hash,payload_json FROM events WHERE run_id = ? ORDER BY seq ASC').all(run.run_id) as EventRow[];
      // 空链没有可复算内容（交给 run 行一致性兜底，不单列为篡改）；断链直接报，与开启期同一条判据。
      const chain = verifyEventHashChain(events.map((e) => ({ kind: e.kind, eventHash: e.event_hash, payloadJson: e.payload_json })));
      if (chain.status === 'broken') return `Offline event hash chain tamper detected on open for ${run.run_id} at index ${chain.brokenAtIndex}`;
      const detail = consistencyDetail(run, events);
      if (detail !== null) return detail;
    }
    if (anchorOnDisk.kind === 'corrupt') return `${anchorOnDisk.detail} (${anchorPath ?? '<:memory:>'})`;
    return StateAnchorTracker.check(db, anchorOnDisk, runs.map((r) => r.run_id));
  });
}

/** 观察到的篡改仍报 `CONTROL_PLANE_TAMPERED`；其余一律 `FORENSIC_UNVERIFIED`——取证句柄永不 `ok:true`。 */
export function forensicSentinelResult(
  observed: ForensicObservation,
): { readonly ok: false; readonly code: typeof TAMPERED; readonly detail: string } | typeof FORENSIC_UNVERIFIED {
  return observed.status === 'anomaly' ? { ok: false, code: TAMPERED, detail: observed.detail } : FORENSIC_UNVERIFIED;
}

/** 句柄的开启期核验状态；没有该标记的对象按未核验对待（fail-closed）。 */
export function openIntegrityOf(store: object): OpenIntegrityStatus {
  return (store as { readonly openIntegrity?: unknown }).openIntegrity === 'verified' ? 'verified' : 'skipped-forensic';
}

export const isForensicOpen = (store: object): boolean => openIntegrityOf(store) === 'skipped-forensic';

/**
 * 「无法检查」也是篡改信号（失败关闭）：把快照探测的异常转成失败结论，不抛给调用方。
 */
export function inspected<T extends object>(capture: () => T): T | { readonly ok: false; readonly detail: string } {
  try {
    return capture();
  } catch (err) {
    return { ok: false, detail: `Unable to inspect state DB: ${err instanceof Error ? err.message : String(err)}` };
  }
}