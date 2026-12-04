/**
 * V2-R3 S1(c): rollback / truncation anchor for the external SQLite state DB.
 *
 * `state.db.anchor` (0600, atomic rename) records, per run, the max event seq, the last event hash and a digest over
 * the non-hash-chained event columns (seq, unit_id, created_at). It is rewritten after every successful write
 * transaction and on close, so it is always a (possibly slightly stale) prefix of the DB: the DB may legitimately be
 * *ahead* of it, never *behind*. A DB that is behind the anchor, or differs at the same seq, was rolled back,
 * truncated or edited offline -> ControlPlaneTamperedError on open.
 *
 * Cost: the digest is sha256 over `seq\0unit_id\0created_at\n` rows in seq order. It is computed from the DB once at
 * open and afterwards folded forward incrementally (only rows newer than the tracker's seq are read), so a write
 * transaction pays O(new rows), never O(all events).
 *
 * Residual (documented): a DB that predates the anchor has no anchor yet; the first open creates one, so an attacker
 * who edits the DB *before* that first open, or who deletes the anchor AND rolls the DB back, is not caught by (c).
 */
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { GENESIS_HASH } from '@berrycode/core';

export interface AnchorRunEntry {
  /** Max event seq of the run (0 = run has no events). */
  readonly s: number;
  /** event_hash of the last event (GENESIS when the run has no events). */
  readonly h: string;
  /** sha256 over `\`${seq}\0${unit_id}\0${created_at}\n\` of every event of the run, in seq order. */
  readonly d: string;
}

export interface StateAnchor {
  readonly v: 1;
  readonly runs: Readonly<Record<string, AnchorRunEntry>>;
}

export type AnchorReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly anchor: StateAnchor }
  | { readonly kind: 'corrupt'; readonly detail: string };

type QueryDb = { prepare(sql: string): { all(...params: unknown[]): unknown[] } };

interface EventRow {
  readonly run_id: string;
  readonly seq: number;
  readonly unit_id: string | null;
  readonly created_at: number;
  readonly event_hash: string;
}

interface Entry {
  s: number;
  h: string;
  hash: Hash;
}

const ANCHOR_VERSION = 1 as const;
const EMPTY_DIGEST = createHash('sha256').digest('hex');

export const anchorPathFor = (dbPath: string): string => `${dbPath}.anchor`;

const rowLine = (r: { readonly seq: number; readonly unit_id: string | null; readonly created_at: number }): string =>
  `${Number(r.seq)}\0${r.unit_id ?? ''}\0${Number(r.created_at)}\n`;

function freshEntry(): Entry {
  return { s: 0, h: GENESIS_HASH, hash: createHash('sha256') };
}

function toRunEntry(e: Entry): AnchorRunEntry {
  return { s: e.s, h: e.h, d: e.hash.copy().digest('hex') };
}

export function readStateAnchor(anchorPath: string): AnchorReadResult {
  if (!existsSync(anchorPath)) return { kind: 'missing' };
  let raw: string;
  try {
    const st = statSync(anchorPath);
    if (!st.isFile()) return { kind: 'corrupt', detail: `state anchor is not a regular file: ${anchorPath}` };
    raw = readFileSync(anchorPath, 'utf8');
  } catch (err) {
    return { kind: 'corrupt', detail: `state anchor unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; runs?: unknown };
    if (parsed.v !== ANCHOR_VERSION || !parsed.runs || typeof parsed.runs !== 'object' || Array.isArray(parsed.runs)) {
      return { kind: 'corrupt', detail: 'state anchor has an unsupported shape/version' };
    }
    const runs: Record<string, AnchorRunEntry> = {};
    for (const [runId, e] of Object.entries(parsed.runs as Record<string, Partial<AnchorRunEntry>>)) {
      if (!e || !Number.isSafeInteger(e.s) || Number(e.s) < 0 || typeof e.h !== 'string' || typeof e.d !== 'string') {
        return { kind: 'corrupt', detail: `state anchor entry for ${runId} is malformed` };
      }
      runs[runId] = { s: Number(e.s), h: e.h, d: e.d };
    }
    return { kind: 'ok', anchor: { v: ANCHOR_VERSION, runs } };
  } catch (err) {
    return { kind: 'corrupt', detail: `state anchor unparseable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Atomic (write to a 0600 temp file in the same dir, then rename) so a crash never leaves a half-written anchor. */
export function writeStateAnchor(anchorPath: string, anchor: StateAnchor): void {
  const dir = dirname(anchorPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${anchorPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(anchor)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, anchorPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
  chmodSync(anchorPath, 0o600);
}

/**
 * Per-run digest state. Built from the DB once (open), then folded forward with only the rows appended since, so a
 * write transaction pays O(new rows). A Hash object is copied+finalised only when the anchor is serialised.
 */
export class StateAnchorTracker {
  readonly #entries = new Map<string, Entry>();

  constructor(db: QueryDb) {
    const rows = db
      .prepare('SELECT run_id,seq,unit_id,created_at,event_hash FROM events ORDER BY run_id ASC,seq ASC')
      .all() as EventRow[];
    let cur: Entry | undefined;
    let curId = '';
    let buf = '';
    for (const row of rows) {
      if (curId !== row.run_id) {
      if (cur) cur.hash.update(buf);
      curId = row.run_id;
      cur = freshEntry();
      this.#entries.set(curId, cur);
      buf = '';
    }
    const entry = cur as Entry;
    buf += rowLine(row);
    entry.s = Number(row.seq);
    entry.h = String(row.event_hash);
  }
    if (cur) cur.hash.update(buf);
  }

  /** 单次 (c) 校验：开启期核验与取证只读观察共用同一份实现。 */
  static check(db: QueryDb, anchor: AnchorReadResult, runIds: readonly string[]): string | null {
    if (anchor.kind === 'corrupt') return anchor.detail;
    return anchor.kind === 'ok' ? new StateAnchorTracker(db).verify(anchor.anchor, runIds) : null;
  }

  /** (c) Returns a tamper detail when the DB is behind / diverged from the anchor, else null. */
  verify(anchor: StateAnchor, runIds: readonly string[]): string | null {
    const present = new Set(runIds);
    for (const runId of Object.keys(anchor.runs).sort()) {
      const a = anchor.runs[runId]!;
      const c = this.#entries.get(runId);
      if (!present.has(runId)) {
        return `Rollback/truncation detected on open: run ${runId} recorded in the state anchor is missing from the DB`;
      }
      const cs = c?.s ?? 0;
      if (cs < a.s) {
        return `Rollback/truncation detected on open: run ${runId} events max seq ${cs} is behind the state anchor seq ${a.s}`;
      }
      if (cs === a.s) {
        const cd = c ? toRunEntry(c).d : EMPTY_DIGEST;
        const ch = c?.h ?? GENESIS_HASH;
        if (ch !== a.h || cd !== a.d) {
          return `State anchor mismatch on open for run ${runId} at seq ${cs}: events were edited offline (tail hash / unit_id / created_at)`;
        }
      }
    }
    return null;
  }

  /** Folds in rows appended since the tracker's seq (own tx or another host's) and registers event-less runs. */
  sync(db: QueryDb, runIds: readonly string[]): void {
    const tails = db
      .prepare(
        'SELECT e.run_id,e.seq,e.event_hash FROM events e ' +
          'INNER JOIN (SELECT run_id,MAX(seq) AS m FROM events GROUP BY run_id) x ON x.run_id=e.run_id AND x.m=e.seq',
      )
      .all() as { readonly run_id: string; readonly seq: number; readonly event_hash: string }[];
    const deltaStmt = db.prepare('SELECT seq,unit_id,created_at FROM events WHERE run_id=? AND seq>? ORDER BY seq ASC');
    for (const tail of tails) {
      const entry = this.#entries.get(tail.run_id) ?? this.#entries.set(tail.run_id, freshEntry()).get(tail.run_id)!;
      const seq = Number(tail.seq);
      if (seq <= entry.s) continue;
      const delta = deltaStmt.all(tail.run_id, entry.s) as EventRow[];
      entry.hash.update(delta.map(rowLine).join(''));
      entry.s = seq;
      entry.h = String(tail.event_hash);
    }
    for (const runId of runIds) {
      if (!this.#entries.has(runId)) this.#entries.set(runId, freshEntry());
    }
  }

  toJSON(): StateAnchor {
    const runs: Record<string, AnchorRunEntry> = {};
    for (const runId of [...this.#entries.keys()].sort()) runs[runId] = toRunEntry(this.#entries.get(runId)!);
    return { v: ANCHOR_VERSION, runs };
  }
}

