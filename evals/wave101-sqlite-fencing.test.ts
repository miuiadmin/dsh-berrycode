/**
 * Wave 101 — run-scoped write fencing and sentinel scope (F-01..F-04).
 *
 * F-01: every run-scoped writer fails closed for a store that never claimed the run, and an expired
 * lease is rejected instead of silently renewed. F-02: dep-index rewrites are lease-fenced and may
 * only attach to an oracle of the same run. F-03: the forced-pause fallback carries the caller's
 * owner so a stale host cannot pause a run legitimately taken over by another session. F-04: the
 * sentinel is scoped per owned run/workspace (legitimate takeover of a sibling is not tamper; a
 * sibling worktree's debt note does not flip it; an unscoped store gets a workspace scope on create).
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneTamperedError, MAX_LEASE_MS, RunLockedError, SqliteStateStore, type CreateRunInput } from '../packages/engines/src/index.js';
import { BerrycodeRuntimeState, pauseRunInStore } from '../packages/dsh-host/src/service.js';

const dirs: string[] = [];
const stores: SqliteStateStore[] = [];
function temp(): string { const d = realpathSync(mkdtempSync(join(tmpdir(), 'w101-probe-'))); dirs.push(d); return d; }
function track<T extends SqliteStateStore>(s: T): T { stores.push(s); return s; }
function input(over: Partial<CreateRunInput>): CreateRunInput {
  return { runId: 'run-a', workspaceRoot: '/tmp/w101-a', ownerSessionId: 'sess-a', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'probe', baseCommitSha: 'a'.repeat(40), ...over };
}
afterEach(() => { while (stores.length) try { stores.pop()!.close(); } catch { /* already closed */ } while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('W101 F-01 foreign store fencing', () => {
  it('rejects every run-scoped writer from a store that never claimed the run', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-a' }));
    a.upsertOracles('run-a', [{ oracleId: 'O-1', reqIds: [], kind: 'unit', argv: ['x'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    const b = track(SqliteStateStore.open({ dbPath }));
    const attempts: Array<() => unknown> = [
      () => b.updateRunFields('run-a', { spentTokens: 1 }),
      () => b.runInShortTx((tx) => tx.updateRunState('run-a', 'PAUSED', null)),
      () => b.runInShortTx((tx) => tx.appendEvent('run-a', 'transition', '{}')),
      () => b.upsertRequirements('run-a', [{ reqId: 'R-1', kind: 'REQ', status: 'active', statement: 'x', revisionIntroduced: 1 }]),
      () => b.invalidateOraclesByPaths('run-a', ['src/a.ts']),
      () => b.replaceOracleDepIndex('run-a', 'O-1', [{ repoPath: 'src/a.ts', fileSha256: 'x' }]),
      () => b.reconcileAmendment({ runId: 'run-a', newObjective: 'n', supersededReqIds: [], addedReqs: [], impactedUnitIds: [] }),
    ];
    for (const attempt of attempts) expect(attempt).toThrow(RunLockedError);
  });
  it('rejects a lease stale beyond its renewal window instead of silently extending it', () => {
    let clock = 1_000_000;
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath, now: () => clock }));
    a.createRun(input({ runId: 'run-exp', workspaceRoot: '/tmp/w101-exp', leaseMs: 100 }));
    // R14: an owner-expired lease whose expiry is still inside MAX_LEASE_MS is renewable by its OWNER (the anti-self-lock
    // fix), so fencing now bites for a row whose expiry lies before `now - MAX_LEASE_MS` (a row from an older release,
    // or a step that outlived the window). The security intent — an expired lease must not be silently revived — holds.
    clock += 2 * MAX_LEASE_MS + 10_000;
    expect(() => a.updateRunFields('run-exp', { spentTokens: 1 })).toThrow(RunLockedError);
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try { expect((raw.prepare('SELECT lease_expires_at FROM runs WHERE run_id=?').get('run-exp') as { lease_expires_at: number }).lease_expires_at).toBe(1_000_100); } finally { raw.close(); }
  });
});

describe('W101 F-02 dep index fence', () => {
  it('refuses cross-run oracle dep rows even inside an owned run', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-a2' }));
    a.createRun(input({ runId: 'run-b', workspaceRoot: '/tmp/w101-b2' }));
    a.upsertOracles('run-b', [{ oracleId: 'O-b', reqIds: [], kind: 'unit', argv: ['x'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    a.replaceOracleDepIndex('run-a', 'O-b', [{ repoPath: 'src/a.ts', fileSha256: 'x' }]);
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try { expect(raw.prepare('SELECT COUNT(*) AS c FROM dep_index WHERE run_id=?').get('run-a')).toEqual({ c: 0 }); } finally { raw.close(); }
  });
});

describe('W101 F-03 forced pause ownership', () => {
  it('does not force-pause a run legitimately taken over by another session', () => {
    let clock = 1_000_000;
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-a3', ownerSessionId: 's-a', ownerPid: 41_001, leaseMs: 100 }));
    const b = track(SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true }));
    clock += 10_000;
    b.takeoverRunLease('run-a', 's-b', 42_002, 60_000);
    // W101 F-04：合法接管不算篡改，A 只是失去所有权（不再声称该 Run）。
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });
    expect(a.ownerSessionOf('run-a')).toBeNull();
    const state = new BerrycodeRuntimeState();
    expect(pauseRunInStore(state, a, 'run-a', 'CONTROL_PLANE_TAMPERED', {}, true)).toBe(false);
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try { expect(raw.prepare('SELECT state,owner_session_id FROM runs WHERE run_id=?').get('run-a')).toMatchObject({ state: 'EXECUTING', owner_session_id: 's-b' }); } finally { raw.close(); }
  });
  it('still force-pauses a tampered run it owns', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-own', workspaceRoot: '/tmp/w101-a4' }));
    const raw = new DatabaseSync(dbPath); try { raw.prepare("UPDATE runs SET state='IDLE', outcome='completed' WHERE run_id='run-own'").run(); } finally { raw.close(); }
    const state = new BerrycodeRuntimeState();
    expect(pauseRunInStore(state, a, 'run-own', 'CONTROL_PLANE_TAMPERED', {}, true)).toBe(true);
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try { expect(ro.prepare("SELECT state,outcome FROM runs WHERE run_id='run-own'").get()).toEqual({ state: 'PAUSED', outcome: null }); } finally { ro.close(); }
  });
});

describe('W101 F-04 sentinel scope', () => {
  it('does not false-tamper when a sibling run is legitimately taken over', () => {
    let clock = 1_000_000;
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-wt1', ownerSessionId: 's-a', ownerPid: 41_001 }));
    a.createRun(input({ runId: 'run-b', workspaceRoot: '/tmp/w101-wt2', ownerSessionId: 's-b', ownerPid: 41_002, leaseMs: 100 }));
    clock += 10_000;
    const b = track(SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true }));
    b.takeoverRunLease('run-b', 's-b2', 42_003, 60_000);
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });
    expect(() => a.updateRunFields('run-a', { spentTokens: 7 })).not.toThrow();
  });
  it('does not widen ledger scope to sibling worktrees', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-ws1' }));
    a.addWorkspaceScope('/tmp/w101-ws2');
    const other = track(SqliteStateStore.open({ dbPath }));
    other.upsertLedgerNote('/tmp/w101-ws2', { noteId: 'debt-sib', kind: 'debt', scopePath: 'src', title: 'sib', summary: 'legit sibling debt', status: 'active' });
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });
  });
  it('initializes workspace scope for an unscoped store that creates a run', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-unscoped' }));
    const other = track(SqliteStateStore.open({ dbPath }));
    other.createRun(input({ runId: 'run-other', workspaceRoot: '/tmp/w101-elsewhere', ownerSessionId: 's-o', ownerPid: 55_555 }));
    expect(a.assertIntegritySentinel()).toEqual({ ok: true });
  });
  it('still detects tampering of an owned run', () => {
    const dbPath = join(temp(), 'state.db');
    const a = track(SqliteStateStore.open({ dbPath }));
    a.createRun(input({ runId: 'run-a', workspaceRoot: '/tmp/w101-tamper' }));
    const raw = new DatabaseSync(dbPath); try { raw.prepare("UPDATE runs SET current_objective='HACKED' WHERE run_id='run-a'").run(); } finally { raw.close(); }
    expect(() => a.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);
  });
});
