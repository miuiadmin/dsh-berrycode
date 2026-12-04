/**
 * R15: an empty events table verifies trivially (`head = GENESIS`), so `verifyEventHashChain([])` used to answer
 * `ok: true` and the flight exporter printed `chain=VALID` for a run with no events at all. "Nothing to check" is not
 * "checked and passed": both must report UNVERIFIED.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeEventHash, GENESIS_HASH, verifyEventHashChain, type EventHashEntry } from '@berrycode/core';
import { SqliteStateStore } from '../src/sqlite-store.js';
import { exportFlightReport } from '../src/flight-exporter.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function chain(entries: readonly { kind: string; payloadJson: string }[]): EventHashEntry[] {
  let prev = GENESIS_HASH;
  return entries.map((e) => {
    const eventHash = computeEventHash(prev, e.kind, e.payloadJson);
    prev = eventHash;
    return { ...e, eventHash };
  });
}

describe('R15 event hash chain: empty is unverified, never valid', () => {
  it('returns unverified (not ok) for an empty chain', () => {
    const check = verifyEventHashChain([]);
    expect(check.ok).toBe(false);
    expect(check.status).toBe('unverified');
  });

  it('keeps a non-empty consistent chain valid and a broken chain broken', () => {
    const ok = chain([{ kind: 'transition', payloadJson: '{"from":"IDLE"}' }]);
    const valid = verifyEventHashChain(ok);
    expect(valid).toMatchObject({ ok: true, status: 'valid', headHash: ok[0]!.eventHash });
    const broken = verifyEventHashChain([{ ...ok[0]!, eventHash: 'f'.repeat(64) }]);
    expect(broken).toMatchObject({ ok: false, status: 'broken', brokenAtIndex: 0 });
  });

  it('reports an event-less run as UNVERIFIED in the export instead of VALID', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-r15-empty-chain-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const store = SqliteStateStore.open({ dbPath });
    try {
      store.createRun({
        runId: 'run-empty',
        workspaceRoot: dir,
        ownerSessionId: 'sess-r15',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'empty chain export',
        baseCommitSha: 'a'.repeat(40),
      });
      const res = exportFlightReport({ store, runId: 'run-empty', exportDir: join(dir, 'exports'), date: '2026-12-03' });
      expect(res.eventChainValid).toBe(false);
      expect(res.eventChainStatus).toBe('unverified');
      const json = JSON.parse(readFileSync(res.jsonPath, 'utf8')) as { eventChain: { valid: boolean; status: string; count: number } };
      expect(json.eventChain).toMatchObject({ valid: false, status: 'unverified', count: 0 });
      const md = readFileSync(res.mdPath, 'utf8');
      expect(md).toContain('UNVERIFIED');
      expect(md).not.toContain('VALID（');
    } finally {
      store.close();
    }
  });

  it('still reports VALID for a run with a real, consistent chain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-r15-valid-chain-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const store = SqliteStateStore.open({ dbPath });
    try {
      store.createRun({
        runId: 'run-valid',
        workspaceRoot: dir,
        ownerSessionId: 'sess-r15',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'valid chain export',
        baseCommitSha: 'a'.repeat(40),
      });
      store.runInShortTx((tx) => tx.appendEvent('run-valid', 'transition', JSON.stringify({ from: 'IDLE', to: 'SCOPING' })));
      const res = exportFlightReport({ store, runId: 'run-valid', exportDir: join(dir, 'exports'), date: '2026-12-03' });
      expect(res.eventChainValid).toBe(true);
      expect(res.eventChainStatus).toBe('valid');
    } finally {
      store.close();
    }
  });
});