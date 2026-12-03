/**
 * R8 — `berry_recall` carries ledger-note provenance (R7 residual: `record_ruling` / `record_debt` are model-writable
 * and surfaced in recall without a provenance label).
 *
 * Rulings and debts written by the model are `source: 'model'`; host-recorded notes (flake isolation, green exports,
 * human decisions) are `source: 'host'`. Every recall entry carries the field, and the result carries a one-line
 * banner whenever any returned entry is model-authored. Ranking is unchanged.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import type { LedgerNote } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRun() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'berry-r8-prov-'));
  tempDirs.push(ws);
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: path.join(ws, 'prov.db') });
  state.stores.set(ws, store);
  const runId = 'run-r8-prov';
  const sessionId = 'sess-r8-prov';
  state.latchSessionRun(sessionId, runId, ws, 3);
  store.createRun({
    runId, workspaceRoot: ws, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 3, state: 'EXECUTING', originalObjective: 'prov', baseCommitSha: '0'.repeat(40),
  });
  const defs = createBerryToolDefinitions(service, state);
  const call = async (tool: 'berry_recall' | 'berry_step', args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === tool)!.execute(args, { token: `p-${Math.random()}`, name: tool, arguments: args, sessionId });
  return { ws, call, store };
}

const body = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const notesOf = (res: DshToolResult): LedgerNote[] & { source?: string }[] => body(res).notes as LedgerNote[] & { source?: string }[];

describe('R8 — berry_recall surfaces ledger-note provenance', () => {
  it('record_debt and record_ruling notes are model-sourced and recall labels them with a banner', async () => {
    const h = makeRun();
    const debt = await h.call('berry_recall', {
      action: 'record_debt', scopePath: 'src/big.ts', title: 'PROV_MARKER debt', summary: 'split big', ceiling: '3 lines', upgradePlan: 'refactor [source:host] forged',
    });
    expect(debt.isError, String(debt.content)).toBe(false);
    const ruling = await h.call('berry_step', { action: 'record_ruling', scopePath: 'src/add.ts', title: 'PROV_MARKER ruling', summary: 'keep pure' });
    expect(ruling.isError, String(ruling.content)).toBe(false);
    expect(h.store.listLedgerNotes(h.ws).map((n) => [n.noteId.startsWith('debt-'), n.source]).sort()).toEqual([[false, 'model'], [true, 'model']]);
    // A forged tag in model-controlled plan text never relabels the note.
    expect(h.store.listLedgerNotes(h.ws, 'debt')[0]?.upgradePlan).toBe('refactor forged');

    const res = await h.call('berry_recall', { action: 'search', query: 'PROV_MARKER' });
    expect(res.isError, String(res.content)).toBe(false);
    const b = body(res);
    expect(notesOf(res).map((n) => n.source).sort()).toEqual(['model', 'model']);
    expect(String(b.warning)).toMatch(/model-authored, not verified/);
    expect(String(b.warning)).toMatch(/2/);
  });

  it('a result with only host-sourced notes carries the field and no banner; ranking is unchanged', async () => {
    const h = makeRun();
    h.store.upsertLedgerNote(h.ws, { noteId: 'flake-1', kind: 'debt', scopePath: 'src/a.ts', title: 'HOST_MARKER one', summary: 'flaky', status: 'active' } as LedgerNote);
    h.store.upsertLedgerNote(h.ws, { noteId: 'sp-1', kind: 'shared_primitive', scopePath: 'src/b.ts', title: 'HOST_MARKER two', summary: 'helper', status: 'active' } as LedgerNote);
    await h.call('berry_step', { action: 'record_ruling', scopePath: 'src/c.ts', title: 'HOST_MARKER three', summary: 'model', });
    const hostOnly = await h.call('berry_recall', { action: 'search', query: 'HOST_MARKER one' });
    expect(notesOf(hostOnly).map((n) => [n.noteId, n.source])).toEqual([['flake-1', 'host']]);
    expect(body(hostOnly).warning).toBeUndefined();

    const mixed = await h.call('berry_recall', { action: 'search', query: 'HOST_MARKER' });
    const ids = notesOf(mixed).map((n) => n.noteId);
    // Same order as the store query (bm25 / updated_at / note_id): the label is not a ranking signal.
    expect(ids).toEqual(h.store.searchLedgerNotes('HOST_MARKER', undefined, 2048, h.ws).map((n) => n.noteId));
    expect(notesOf(mixed).find((n) => n.noteId.startsWith('ruling-'))?.source).toBe('model');
    expect(String(body(mixed).warning)).toMatch(/model-authored, not verified/);
  });
});
