/**
 * R20: deterministic unit coverage for the R15 forensic sentinel contract — `verifyOpenIntegrity` / `observeHandle` /
 * `toSentinel` / `throwing` (`sqlite-store-forensic-verify.ts`) plus the `consistencyDetail` verdicts they rely on
 * (`sqlite-store-consistency.ts`).
 *
 * The invariant under test: a forensic (read-only, verification-skipped) handle may never answer `{ ok: true }`. It
 * answers `FORENSIC_UNVERIFIED`, or an observed `CONTROL_PLANE_TAMPERED`; a verified handle keeps answering exactly
 * what it answered before.
 *
 * Every case is pure in-process: plain objects with getters / arrow methods as handles, and hash-chained event rows
 * computed with the production `computeEventHash` — no network, no large files, no SQLite engine or CLI version
 * dependence (the two end-to-end cases use Node's built-in `node:sqlite`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeEventHash, GENESIS_HASH } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';

import { ControlPlaneTamperedError } from '../src/sqlite-store-codec.js';
import {
  consistencyDetail,
  runIntegrityDetail,
  verifyRunsEventConsistency,
  type EventRow,
  type RunConsistencyRow,
} from '../src/sqlite-store-consistency.js';
import {
  FORENSIC_OPEN_STATE,
  forensicSentinelResult,
  openIntegrityOf,
  VERIFIED_OPEN_STATE,
  type ForensicObservation,
} from '../src/sqlite-store-forensic.js';
import {
  observeHandle,
  throwing,
  toSentinel,
  verifyOpenIntegrity,
} from '../src/sqlite-store-forensic-verify.js';

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------

/** A handle that exposes the `forensicObserve` arrow method (the shape `sqlite-store.ts` installs). */
const handleObserving = (observed: ForensicObservation | (() => ForensicObservation)): object => ({
  forensicObserve: typeof observed === 'function' ? observed : () => observed,
});

const ANOMALY: ForensicObservation = { status: 'anomaly', detail: 'Offline event hash chain tamper detected on open for run-1 at index 1' };
const NO_ANOMALY: ForensicObservation = {
  status: 'no-anomaly',
  detail: 'No offline tamper signature observed; open-time verification was nonetheless SKIPPED (not verified).',
};
const UNOBSERVABLE: ForensicObservation = { status: 'unobservable', detail: 'Unable to inspect state DB: handle exposes no state DB' };

/**
 * A plain "verified" handle: already carries the frozen `verified` accessors (so re-running `verifyOpenIntegrity` keeps
 * the verified verdict) and records whether its sentinel was replaced.
 */
function verifiedHandle(sentinel: () => { ok: boolean }): { handle: Record<string, unknown>; sentinelCalls: () => number } {
  let calls = 0;
  const handle: Record<string, unknown> = {
    openIntegrity: 'verified',
    openIntegrityState: VERIFIED_OPEN_STATE,
    assertIntegritySentinel: () => {
      calls += 1;
      return sentinel();
    },
  };
  return { handle, sentinelCalls: () => calls };
}

/** A plain "forensic" handle: no accessors yet, carries the live observer. */
function forensicHandle(observed: ForensicObservation | (() => ForensicObservation)): Record<string, unknown> {
  return { ...handleObserving(observed) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Event hash chains (production hash function, so the chain is genuinely valid / genuinely broken)
// ---------------------------------------------------------------------------------------------------------------------

interface ChainItem {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}

/** Hash-chain `items` exactly as the store does: `event_hash = sha256(prev + kind + payload_json)`. */
function chain(items: readonly ChainItem[], unitId: string | null = null): EventRow[] {
  let prev = GENESIS_HASH;
  return items.map((item) => {
    const payloadJson = JSON.stringify(item.payload);
    const eventHash = computeEventHash(prev, item.kind, payloadJson);
    prev = eventHash;
    return { kind: item.kind, unit_id: unitId, event_hash: eventHash, payload_json: payloadJson };
  });
}

const transition = (from: string, to: string, extra: Record<string, unknown> = {}): ChainItem => ({
  kind: 'transition',
  payload: { event: 'step', from, to, ...extra },
});

const row = (state: string, outcome: string | null, pauseReason: string | null = null): RunConsistencyRow => ({
  run_id: 'run-1',
  state,
  outcome,
  pause_reason: pauseReason,
});

const tamper = (id: string, what: string): string => `Run/event consistency tamper detected on open for ${id}: ${what}`;

// ---------------------------------------------------------------------------------------------------------------------

describe('R20 forensics: verifyOpenIntegrity installs the open-integrity verdicts', () => {
  it('a skipped (forensic) handle gets `skipped-forensic` + the forensic state, as NON-enumerable accessors', () => {
    const handle = forensicHandle(NO_ANOMALY);
    const returned = verifyOpenIntegrity(handle, true);
    expect(returned).toBe(handle);
    expect(handle.openIntegrity).toBe('skipped-forensic');
    expect(handle.openIntegrityState).toBe(FORENSIC_OPEN_STATE);
    expect(Object.keys(handle)).toEqual(['forensicObserve']);
    const desc = Object.getOwnPropertyDescriptor(handle, 'openIntegrity')!;
    expect(desc.enumerable).toBe(false);
    expect(desc.value).toBe('skipped-forensic');
    expect(Object.getOwnPropertyDescriptor(handle, 'openIntegrityState')!.enumerable).toBe(false);
  });

  it('a verified handle gets `verified` + the verified (empty) state and keeps its own sentinel', () => {
    const { handle, sentinelCalls } = verifiedHandle(() => ({ ok: true }));
    const own = handle.assertIntegritySentinel;
    const returned = verifyOpenIntegrity(handle, false);
    expect(returned).toBe(handle);
    expect(handle.openIntegrity).toBe('verified');
    expect(handle.openIntegrityState).toBe(VERIFIED_OPEN_STATE);
    expect(handle.assertIntegritySentinel).toBe(own);
    // The two accessors were re-defined non-enumerable (the fixture's own enumerable copies are replaced in place).
    expect(Object.getOwnPropertyDescriptor(handle, 'openIntegrity')!.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(handle, 'openIntegrityState')!.enumerable).toBe(false);
    expect(Object.keys(handle)).toEqual(['assertIntegritySentinel']);
    expect((handle.assertIntegritySentinel as () => unknown)()).toEqual({ ok: true });
    expect(sentinelCalls()).toBe(1);
  });

  it('the default verdict is `openIntegrityOf(store) === \'skipped-forensic\'`: only a prior `verified` marker is trusted', () => {
    const markedVerified = verifiedHandle(() => ({ ok: true })).handle;
    verifyOpenIntegrity(markedVerified);
    expect(markedVerified.openIntegrity).toBe('verified');

    for (const marker of [undefined, null, 'skipped-forensic', 'VERIFIED', true, 1]) {
      const handle: Record<string, unknown> = { ...forensicHandle(NO_ANOMALY), openIntegrity: marker };
      verifyOpenIntegrity(handle);
      expect(handle.openIntegrity, `marker=${String(marker)}`).toBe('skipped-forensic');
    }
  });

  it('a forensic handle\'s sentinel is `forensicSentinelOf(store)`: evaluated per call against the live observer', () => {
    let observation: ForensicObservation = NO_ANOMALY;
    const handle = forensicHandle(() => observation);
    verifyOpenIntegrity(handle, true);
    const sentinel = handle.assertIntegritySentinel as () => unknown;
    expect(Object.getOwnPropertyDescriptor(handle, 'assertIntegritySentinel')!.enumerable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(handle, 'assertIntegritySentinel')!.configurable).toBe(true);

    expect(sentinel()).toEqual({ ok: false, code: 'FORENSIC_UNVERIFIED', detail: 'forensic open skipped open-time verification' });
    observation = ANOMALY;
    expect(sentinel()).toEqual({ ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: ANOMALY.detail });
    observation = NO_ANOMALY;
    expect(sentinel()).toEqual({ ok: false, code: 'FORENSIC_UNVERIFIED', detail: 'forensic open skipped open-time verification' });
  });

  it('a forensic handle NEVER answers `{ ok: true }`, whatever it observes (anomaly, no-anomaly, unobservable)', () => {
    for (const observation of [ANOMALY, NO_ANOMALY, UNOBSERVABLE]) {
      const handle = forensicHandle(observation);
      verifyOpenIntegrity(handle, true);
      const answer = (handle.assertIntegritySentinel as () => { ok: boolean })();
      expect(answer.ok, observation.status).toBe(false);
    }
  });
});

describe('R20 forensics: observeHandle reads the handle or refuses to guess', () => {
  it('invokes `forensicObserve` with the handle as `this` and returns exactly its observation', () => {
    const seen: unknown[] = [];
    const handle = {
      tag: 'self',
      forensicObserve(this: { tag: string }): ForensicObservation {
        seen.push(this);
        return ANOMALY;
      },
    };
    expect(observeHandle(handle)).toBe(ANOMALY);
    expect(seen).toEqual([handle]);
  });

  it('a handle without a state DB is `unobservable` — never "no anomaly", never a pass', () => {
    for (const handle of [{}, { forensicObserve: 'nope' }, { forensicObserve: 42 }, { forensicObserve: null }]) {
      expect(observeHandle(handle)).toEqual({ status: 'unobservable', detail: 'handle exposes no state DB' });
    }
  });

  it('the sentinel installed by verifyOpenIntegrity routes an observer-less handle to the unobservable refusal', () => {
    const handle: Record<string, unknown> = {};
    verifyOpenIntegrity(handle, true);
    expect((handle.assertIntegritySentinel as () => unknown)()).toEqual({
      ok: false,
      code: 'FORENSIC_UNVERIFIED',
      detail: 'forensic open skipped open-time verification',
    });
  });
});

describe('R20 forensics: toSentinel projects a snapshot verdict onto the sentinel', () => {
  it('any object carrying `ok` (failure shape) becomes a CONTROL_PLANE_TAMPERED refusal with the same detail', () => {
    expect(toSentinel({ ok: false, detail: 'rollback detected' })).toEqual({
      ok: false,
      code: 'CONTROL_PLANE_TAMPERED',
      detail: 'rollback detected',
    });
    // Even an `ok: true` snapshot is projected to a refusal: the snapshot success shape is the triple, not `{ ok }`.
    expect(toSentinel({ ok: true, detail: 'x' })).toEqual({ ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: 'x' });
    expect(toSentinel({ ok: 0 })).toEqual({ ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: 'undefined' });
    // `ok` must be an own/inherited key of the object.
    expect(toSentinel({ detail: 'not ok in' })).toEqual({ ok: true });
  });

  it('a success snapshot (no `ok` key, the PINNED/OK triple) becomes `{ ok: true }` and nothing else', () => {
    const sentinel = toSentinel({ sentinel: 'PINNED', chain: 'OK', anchor: 'OK' });
    expect(sentinel).toEqual({ ok: true });
    expect(Object.keys(sentinel)).toEqual(['ok']);
  });
});

describe('R20 forensics: throwing fails closed on any refusal', () => {
  it('throws ControlPlaneTamperedError carrying the snapshot detail when the capture answers `ok`', () => {
    const call = (detail: string): (() => unknown) => () => throwing(() => ({ ok: false, detail }));
    expect(call('rollback detected')).toThrow(ControlPlaneTamperedError);
    expect(call('rollback detected')).toThrow(/^rollback detected$/);
    try {
      throwing(() => ({ ok: false, detail: 'anchor truncated' }));
      throw new Error('unreachable');
    } catch (err) {
      expect(err).toBeInstanceOf(ControlPlaneTamperedError);
      expect((err as ControlPlaneTamperedError).code).toBe('CONTROL_PLANE_TAMPERED');
      expect((err as ControlPlaneTamperedError).name).toBe('ControlPlaneTamperedError');
      expect((err as Error).message).toBe('anchor truncated');
    }
  });

  it('returns the captured value untouched when it carries no `ok` key', () => {
    const triple = { sentinel: 'PINNED', chain: 'OK', anchor: 'OK' };
    expect(throwing(() => triple)).toBe(triple);
    let calls = 0;
    const value = throwing(() => {
      calls += 1;
      return { detail: 'no ok here' };
    });
    expect(value).toEqual({ detail: 'no ok here' });
    expect(calls).toBe(1);
  });
});

describe('R20 forensics: consistencyDetail verdicts feeding the sentinel', () => {
  it('accepts a run whose last transition agrees on `to` and `outcome`', () => {
    expect(consistencyDetail(row('EXECUTING', null), chain([transition('SCOPING', 'EXECUTING')]))).toBeNull();
    expect(
      consistencyDetail(row('IDLE', 'completed'), chain([transition('SCOPING', 'EXECUTING'), transition('EXECUTING', 'IDLE', { outcome: 'completed' })])),
    ).toBeNull();
  });

  it('rejects a state that disagrees with the last transition', () => {
    expect(consistencyDetail(row('IDLE', null), chain([transition('SCOPING', 'EXECUTING')]))).toBe(
      tamper('run-1', 'runs.state=IDLE but the last transition event says to=EXECUTING'),
    );
  });

  it('rejects an outcome that disagrees with the last transition (NULL is reported as NULL / none)', () => {
    const events = chain([transition('EXECUTING', 'IDLE', { outcome: 'completed' })]);
    expect(consistencyDetail(row('IDLE', 'failed'), events)).toBe(
      tamper('run-1', 'runs.outcome=failed but the last transition event says outcome=completed'),
    );
    expect(consistencyDetail(row('IDLE', null), events)).toBe(
      tamper('run-1', 'runs.outcome=NULL but the last transition event says outcome=completed'),
    );
  });

  it('a last transition payload that is not a JSON object is a tamper verdict, not a pass', () => {
    for (const payload of ['not json', '[]', 'null', '"str"', '{}']) {
      const events: EventRow[] = [{ kind: 'transition', unit_id: null, event_hash: 'x', payload_json: payload }];
      const verdict = consistencyDetail(row('IDLE', null), events);
      if (payload === '{}') {
        // `{}` parses to an object with no `to`: reported as `to=?`.
        expect(verdict).toBe(tamper('run-1', 'runs.state=IDLE but the last transition event says to=?'));
      } else {
        expect(verdict, payload).toBe(tamper('run-1', 'last transition payload is not a JSON object'));
      }
    }
  });

  it('PAUSED requires the pause reason to match, and the CONTROL_PLANE_TAMPERED fallback pause is always accepted', () => {
    const paused = chain([transition('SCOPING', 'PAUSED', { pauseReason: 'user asked' })]);
    expect(consistencyDetail(row('PAUSED', null, 'user asked'), paused)).toBeNull();
    expect(consistencyDetail(row('PAUSED', null, 'other'), paused)).toBe(
      tamper('run-1', 'runs.pause_reason=other but the pause transition event says user asked'),
    );
    // A legacy pause transition that records no reason leaves the row as the only source.
    const legacyPause = chain([transition('SCOPING', 'PAUSED')]);
    expect(consistencyDetail(row('PAUSED', null, 'anything'), legacyPause)).toBeNull();
    // The direct-SQL fallback pause is accepted regardless of the last transition.
    expect(consistencyDetail(row('PAUSED', null, 'CONTROL_PLANE_TAMPERED'), paused)).toBeNull();
    expect(consistencyDetail(row('PAUSED', null, 'CONTROL_PLANE_TAMPERED'), [])).toBeNull();
  });

  it('a run with no transition may only have its createRun shape (pause_reason NULL)', () => {
    expect(consistencyDetail(row('EXECUTING', null), [])).toBeNull();
    expect(consistencyDetail(row('IDLE', 'completed'), [])).toBeNull();
    expect(consistencyDetail(row('IDLE', null, 'paused by user'), [])).toBe(
      tamper('run-1', 'runs.pause_reason=paused by user on a run without any transition event'),
    );
    // Non-transition events do not count as a transition history.
    expect(consistencyDetail(row('IDLE', null, 'why'), chain([{ kind: 'checkpoint', payload: { tail: true } }]))).toBe(
      tamper('run-1', 'runs.pause_reason=why on a run without any transition event'),
    );
  });
});

describe('R20 forensics: hash chain + multi-run verification', () => {
  it('runIntegrityDetail reports a broken chain at its index before any row consistency verdict', () => {
    const events = chain([transition('SCOPING', 'EXECUTING'), transition('EXECUTING', 'IDLE', { outcome: 'completed' })]);
    // Corrupt the payload of event #1: its stored hash no longer matches.
    events[1] = { ...events[1]!, payload_json: JSON.stringify({ event: 'step', from: 'EXECUTING', to: 'IDLE', outcome: 'failed' }) };
    expect(runIntegrityDetail(row('IDLE', 'completed'), events)).toBe(
      'Offline event hash chain tamper detected on open for run-1 at index 1',
    );
    // An empty chain is `unverified`, not "broken": the row consistency verdict is what surfaces.
    expect(runIntegrityDetail(row('IDLE', null), [])).toBeNull();
  });

  it('verifyRunsEventConsistency checks every run, and an empty database is consistent', () => {
    const db = (runs: RunConsistencyRow[], eventsByRun: Record<string, EventRow[]>) => ({
      prepare(sql: string) {
        return {
          all(...params: unknown[]): unknown[] {
            if (sql.startsWith('SELECT run_id,state,outcome,pause_reason FROM runs')) return runs;
            return eventsByRun[String(params[0])] ?? [];
          },
        };
      },
    });
    expect(verifyRunsEventConsistency(db([], {}))).toBeNull();

    const goodEvents = chain([transition('SCOPING', 'EXECUTING')]);
    const badEvents = chain([transition('SCOPING', 'EXECUTING')]);
    badEvents[0] = { ...badEvents[0]!, event_hash: 'f'.repeat(64) };
    const runs = [
      row('EXECUTING', null),
      { ...row('EXECUTING', null), run_id: 'run-2' },
    ];
    expect(verifyRunsEventConsistency(db(runs, { 'run-1': goodEvents, 'run-2': badEvents }))).toBe(
      'Offline event hash chain tamper detected on open for run-2 at index 0',
    );
    const inconsistent = [{ ...row('IDLE', null), run_id: 'run-2' }];
    expect(verifyRunsEventConsistency(db(runs.slice(0, 1).concat(inconsistent), { 'run-1': goodEvents, 'run-2': goodEvents }))).toBe(
      tamper('run-2', 'runs.state=IDLE but the last transition event says to=EXECUTING'),
    );
  });

  it('a refusal observed by the handle is reported verbatim, and only `anomaly` becomes CONTROL_PLANE_TAMPERED', () => {
    const detail = 'state anchor has an unsupported shape/version';
    expect(forensicSentinelResult({ status: 'anomaly', detail })).toEqual({ ok: false, code: 'CONTROL_PLANE_TAMPERED', detail });
    // `no-anomaly` / `unobservable` are NOT tamper evidence, but they are never a pass either.
    for (const status of ['no-anomaly', 'unobservable'] as const) {
      expect(forensicSentinelResult({ status, detail })).toEqual({
        ok: false,
        code: 'FORENSIC_UNVERIFIED',
        detail: 'forensic open skipped open-time verification',
      });
    }
  });
});

describe('R20 forensics: end-to-end on the real store (node:sqlite, no CLI)', () => {
  it('a forensic reopen of an intact DB answers FORENSIC_UNVERIFIED, a plain reopen answers { ok: true }', async () => {
    const { SqliteStateStore } = await import('../src/sqlite-store.js');
    const dir = makeTemp('berry-r20-forensic-');
    const dbPath = join(dir, 'state.db');
    const s = SqliteStateStore.open({ dbPath, now: () => 1_000 });
    s.createRun({
      runId: 'run-1',
      workspaceRoot: join(dir, 'ws'),
      ownerSessionId: 'sess-r20',
      ownerPid: 1001,
      leaseMs: 60_000,
      tier: 2,
      originalObjective: 'r20 forensic',
      baseCommitSha: 'a'.repeat(40),
    });
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
    s.close();

    const forensic = SqliteStateStore.open({ dbPath, readOnly: true, forensic: true });
    try {
      expect(forensic.openIntegrity).toBe('skipped-forensic');
      // The handle's own observer runs the production three-check pass and finds nothing: still "skipped", not "passed".
      expect(observeHandle(forensic)).toEqual(NO_ANOMALY);
      const sentinel = forensic.assertIntegritySentinel();
      expect(sentinel).toEqual({ ok: false, code: 'FORENSIC_UNVERIFIED', detail: 'forensic open skipped open-time verification' });
      expect(toSentinel(sentinel)).toEqual({ ok: false, code: 'CONTROL_PLANE_TAMPERED', detail: 'forensic open skipped open-time verification' });
    } finally {
      forensic.close();
    }

    const verified = SqliteStateStore.open({ dbPath, readOnly: true });
    try {
      expect(verified.openIntegrity).toBe('verified');
      expect(verified.assertIntegritySentinel()).toEqual({ ok: true });
    } finally {
      verified.close();
    }
  });
});
