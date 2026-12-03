/**
 * V2-R6 red-team probes on the ledger FTS5 surface (`ledger_notes_fts` MATCH + bm25 tiebreak) reached through
 * `store.searchLedgerNotes` and the `berry_recall` tool handler, against a real temp SQLite database:
 * FTS5 syntax (`"`, `*`, `NEAR(`, `^`, `-term`, `col:`), match-everything / match-nothing, very long queries,
 * null bytes, multibyte, parameter binding (never string-concatenated), result bounding.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ControlPlaneTamperedError, SqliteStateStore, buildFtsOrQuery } from '@berrycode/engines';
import type { LedgerNote } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolResult } from '../src/dsh-types.js';
import { RECALL_CAP_BYTES, executeRecallAction, searchLedgerWithFallback } from '../src/v2-tool-gates.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const NOTE_SQL = `INSERT INTO ledger_notes(note_id,workspace_root,kind,scope_path,title,summary,ceiling,due_at,max_file_loc,upgrade_plan,status,updated_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`;

/** Real on-disk SQLite file (not `:memory:`) so the FTS5 shadow tables / triggers are the shipped DDL. */
function makeDb(): { readonly dbPath: string; readonly ws: string } {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r6-fts-'));
  tempDirs.push(ws);
  return { dbPath: path.join(ws, 'state.db'), ws };
}

const note = (noteId: string, title: string, summary: string, scopePath = 'packages/core/src/a.ts', kind = 'debt'): LedgerNote => ({
  noteId, kind: kind as LedgerNote['kind'], scopePath, title, summary, ceiling: 'x', upgradePlan: 'y', status: 'active',
});

function seed(store: SqliteStateStore, ws: string): void {
  store.upsertLedgerNote(ws, note('debt-alpha', 'Alpha closure too big', 'The closure helper in coverage-graph is too wide'));
  store.upsertLedgerNote(ws, note('debt-beta', 'Beta flaky oracle', 'ORACLE_FAILED twice on tests/flaky.test.ts'));
  store.upsertLedgerNote(ws, note('debt-gamma', 'Gamma NEAR syntax', 'Title contains the word NEAR and a star * and a colon: here'));
  store.upsertLedgerNote(ws, note('debt-unicode', '中文 债务 记录', '多字节 摘要 café naïve', 'packages/engines/src/sqlite-store.ts'));
}

const ATTACK_QUERIES: readonly string[] = [
  'NEAR(alpha beta, 2)',
  '"unclosed phrase',
  'alpha OR',
  'title: alpha',
  'scope_path:packages',
  '^alpha',
  '-alpha',
  'alpha NOT beta',
  'alpha*',
  '*',
  '**',
  '()',
  'alpha AND',
  'col:*',
  '{alpha}',
  "alpha'--",
  'alpha"; DROP TABLE ledger_notes; --',
  'a\u0000b',
  '\u0000',
  'alpha \u0000 OR 1=1',
  '🦀'.repeat(3000),
  'x'.repeat(100_000),
  '中文 债务',
  'café',
  'café',
  '`backtick`',
  'a\tb\nc',
];

describe('R6-3 ledger FTS5 query injection (real temp SQLite DB)', () => {
  it('never throws for FTS5 / SQL / control-char payloads and keeps the ledger table intact', () => {
    const { dbPath, ws } = makeDb();
    const store = SqliteStateStore.open({ dbPath });
    seed(store, ws);
    for (const q of ATTACK_QUERIES) {
      let notes: readonly LedgerNote[] | undefined;
      expect(() => {
        notes = store.searchLedgerNotes(q, undefined, RECALL_CAP_BYTES, ws);
      }, `query ${JSON.stringify(q.slice(0, 40))}`).not.toThrow();
      expect(Array.isArray(notes), `query ${JSON.stringify(q.slice(0, 40))}`).toBe(true);
    }
    expect(store.listLedgerNotes(ws, 'debt')).toHaveLength(4);
    store.close();
  });

  it('binds the query as a SQL parameter (never concatenated) — a quote payload cannot change the statement', () => {
    const { dbPath, ws } = makeDb();
    const store = SqliteStateStore.open({ dbPath });
    seed(store, ws);
    const rows = store.searchLedgerNotes('alpha"; DROP TABLE ledger_notes; --', undefined, RECALL_CAP_BYTES, ws);
    // The payload is tokenised into phrase words; no row carries all of them, so nothing matches (and nothing is dropped).
    expect(rows).toEqual([]);
    expect(store.listLedgerNotes(ws, 'debt')).toHaveLength(4);
    store.close();
  });

  it('an operator-only or empty query matches nothing (no match-everything), a plain word matches its note', () => {
    const { dbPath, ws } = makeDb();
    const store = SqliteStateStore.open({ dbPath });
    seed(store, ws);
    for (const q of ['', '   ', '*', '()', '"', '(', ')', '^', ':', '\u0000', 'NOT', 'AND OR', 'OR']) {
      expect(store.searchLedgerNotes(q, undefined, RECALL_CAP_BYTES, ws), JSON.stringify(q)).toEqual([]);
    }
    // `NEAR(` is a phrase literal (the word NEAR), not an FTS operator: it can only match a note that literally contains NEAR.
    expect(store.searchLedgerNotes('NEAR(', undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-gamma']);
    // A leading `-` / `NOT` is a phrase literal after sanitising, never an exclusion or a bare operator.
    expect(store.searchLedgerNotes('-alpha', undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-alpha']);
    expect(store.searchLedgerNotes('NOT beta', undefined, RECALL_CAP_BYTES, ws)).toEqual([]);
    expect(store.searchLedgerNotes('NEAR(beta gamma)', undefined, RECALL_CAP_BYTES, ws)).toEqual([]);
    expect(store.searchLedgerNotes('alpha', undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-alpha']);
    expect(store.searchLedgerNotes('中文', undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-unicode']);
    expect(store.searchLedgerNotes('flaky', undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-beta']);
    store.close();
  });

  it('bounds the sanitised query (≤32 tokens, ≤64 chars each, ≤4 KiB scanned) and the result payload (≤ limitBytes)', () => {
    const { dbPath, ws } = makeDb();
    const store = SqliteStateStore.open({ dbPath });
    seed(store, ws);
    // 100 tokens after the first are cut to the 32-token cap; the first token is truncated at 64 chars (its `y` tail is dropped).
    expect(store.searchLedgerNotes(`${'x'.repeat(64)}y`, undefined, RECALL_CAP_BYTES, ws)).toEqual([]);
    expect(store.searchLedgerNotes(`${'x'.repeat(64)}`, undefined, RECALL_CAP_BYTES, ws)).toEqual([]);
    // A 100 KiB query is scanned only up to the first 4 KiB: tokens beyond it never reach SQLite.
    expect(store.searchLedgerNotes(`${'zzz '.repeat(900)}alpha`, undefined, RECALL_CAP_BYTES, ws)).toEqual([]);
    expect(store.searchLedgerNotes(`${'closure '.repeat(3)}alpha`, undefined, RECALL_CAP_BYTES, ws).map((n) => n.noteId)).toEqual(['debt-alpha']);
    const many = Array.from({ length: 60 }, (_, i) => note(`debt-many-${i}`, `Many ${i} alpha`, 'alpha alpha alpha'));
    for (const n of many) store.upsertLedgerNote(ws, n);
    const all = store.searchLedgerNotes('alpha', undefined, RECALL_CAP_BYTES, ws);
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThan(64);
    const bytes = all.reduce((s, n) => s + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0);
    expect(bytes).toBeLessThanOrEqual(RECALL_CAP_BYTES);
    store.close();
  });

  it('rankLedgerNotesByRelevance (OR query, bm25 tiebreak) survives the same payloads and returns bounded maps', () => {
    const { dbPath, ws } = makeDb();
    const store = SqliteStateStore.open({ dbPath });
    seed(store, ws);
    for (const texts of [[...ATTACK_QUERIES], ATTACK_QUERIES.slice(0, 20)]) {
      let scores: Map<string, number> | undefined;
      expect(() => {
        scores = store.rankLedgerNotesByRelevance(texts, ws);
      }).not.toThrow();
      expect(scores!.size).toBeLessThanOrEqual(4);
    }
    const orQuery = buildFtsOrQuery(['a".*', 'beta', 'gamma'])!;
    expect(orQuery).toBe('"beta" OR "gamma"');
    expect(orQuery.includes('*')).toBe(false);
    store.close();
  });
});

describe('R6-3 berry_recall handler (T3, real DB)', () => {
  function makeRecall(ws: string) {
    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store = SqliteStateStore.open({ dbPath: path.join(ws, 'recall.db') });
    state.stores.set(ws, store);
    const runId = 'run-r6-recall';
    const sessionId = 'sess-r6-recall';
    state.latchSessionRun(sessionId, runId, ws, 3);
    store.createRun({
      runId, workspaceRoot: ws, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
      tier: 3, state: 'EXECUTING', originalObjective: 'recall', baseCommitSha: '0'.repeat(40),
    });
    seed(store, ws);
    const defs = createBerryToolDefinitions(service, state);
    const call = async (args: Record<string, unknown>): Promise<DshToolResult> =>
      defs.find((d) => d.name === 'berry_recall')!.execute(args, { token: `p-${Math.random()}`, name: 'berry_recall', arguments: args, sessionId });
    return { call, store };
  }
  const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;

  it('returns ok (never a thrown 500) for every attack payload and keeps results bounded', async () => {
    const { ws } = makeDb();
    const { call } = makeRecall(ws);
    for (const q of ATTACK_QUERIES) {
      let res: DshToolResult | undefined;
      try {
        res = await call({ action: 'search', query: q });
      } catch (e) {
        res = undefined;
        expect(e, `query ${JSON.stringify(q.slice(0, 40))} threw`).toBeUndefined();
      }
      expect(res, `query ${JSON.stringify(q.slice(0, 40))}`).toBeDefined();
      expect(res!.isError, JSON.stringify(q.slice(0, 40))).toBe(false);
      const notes = body(res!).notes as LedgerNote[];
      expect(Array.isArray(notes)).toBe(true);
      expect(notes.length).toBeLessThanOrEqual(4);
    }
    const ok = body(await call({ action: 'search', query: 'alpha' }));
    expect((ok.notes as LedgerNote[]).map((n) => n.noteId)).toEqual(['debt-alpha']);
    expect(ok.limitBytes).toBe(RECALL_CAP_BYTES);
    const huge = body(await call({ action: 'search', query: 'alpha', maxBytes: 10 ** 9 }));
    expect(huge.limitBytes).toBe(RECALL_CAP_BYTES);
  });

  it('degrades an FTS store failure to a bounded plain substring scan (flagged), never a thrown error', async () => {
    const { ws } = makeDb();
    const { call, store } = makeRecall(ws);
    store.searchLedgerNotes = () => {
      throw new Error('fts5: syntax error near NEAR');
    };
    const res = body(await call({ action: 'search', query: 'NEAR(beta) "x"' }));
    expect(res.degraded).toBe('fts_unavailable_like_scan');
    // The degraded scan is OR over plain words (`near`, `beta`), bounded by limitBytes and ordered as the ledger lists them.
    expect((res.notes as LedgerNote[]).map((n) => n.noteId)).toEqual(['debt-gamma', 'debt-beta']);
    const scoped = body(await call({ action: 'search', query: 'café', scopePath: 'packages/engines' }));
    expect((scoped.notes as LedgerNote[]).map((n) => n.noteId)).toEqual(['debt-unicode']);
    const nothing = body(await call({ action: 'search', query: '"*"' }));
    expect(nothing.notes).toEqual([]);
    expect(store.listLedgerNotes(ws, 'debt')).toHaveLength(4);
  });

  it('executeRecallAction surfaces a non-FTS store failure as an isError result instead of throwing', () => {
    const { ws } = makeDb();
    const { store } = makeRecall(ws);
    store.searchLedgerNotes = () => {
      throw new Error('disk I/O error');
    };
    store.listLedgerNotes = () => {
      throw new Error('disk I/O error');
    };
    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    openStates.push(state);
    const rc = { run: { runId: 'r', tier: 3 } as never, store, binding: { workspaceRoot: ws } as never };
    const deps = {
      okRes: (d: Record<string, unknown>) => ({ isError: false, content: JSON.stringify({ ok: true, ...d }) }),
      errRes: (code: string, detail: string) => ({ isError: true, content: JSON.stringify({ ok: false, code, detail }) }),
      inspectLocFile: () => ({ ok: true as const, loc: 0 }),
      logEv: () => undefined,
    };
    let res: { readonly isError: boolean } | undefined;
    expect(() => {
      res = executeRecallAction({ action: 'search', query: 'beta' }, rc as never, state, deps as never) as never;
    }).not.toThrow();
    expect(res?.isError).toBe(true);
    expect(String(res!.content)).toMatch(/GUARD_BLOCKED/);
  });

  it('a control-plane tamper signal is never swallowed into the degraded scan', () => {
    const { ws } = makeDb();
    const { store } = makeRecall(ws);
    const tamper = new ControlPlaneTamperedError('ledger_notes_fts row count mismatch');
    store.searchLedgerNotes = () => {
      throw tamper;
    };
    expect(() => searchLedgerWithFallback(store, 'beta', undefined, RECALL_CAP_BYTES, ws)).toThrow(tamper);
  });
});
