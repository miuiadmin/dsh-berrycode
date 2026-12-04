import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { verifyEventHashChain, type LedgerNote } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFtsOrQuery,
  ControlPlaneTamperedError,
  MAX_LEASE_MS,
  resolveExternalDbPath,
  RunLockedError,
  SqliteStateStore,
  type CreateRunInput,
} from '../src/sqlite-store.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix = 'berrycode-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackStore(store: SqliteStateStore): SqliteStateStore {
  openStores.push(store);
  return store;
}

/** V2-R3 S1: a reopened store requires every non-IDLE run to carry a matching transition event. */
function seedStartTransition(store: SqliteStateStore, runId: string, to = 'SCOPING'): void {
  store.runInShortTx((tx) => tx.appendEvent(runId, 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to })));
}

function sampleRunInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    runId: 'run-1',
    workspaceRoot: '/tmp/fake-workspace',
    ownerSessionId: 'sess-1',
    ownerPid: 1001,
    leaseMs: 60_000,
    tier: 3,
    originalObjective: 'Build tamper-proof SQLite store',
    baseCommitSha: 'abcdef0123456789',
    ...overrides,
  };
}

afterEach(() => {
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* already closed */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('sqlite-store', () => {
  it('resolves external DB path outside repo, handles symlinks, and enforces 0700/0600 permissions', () => {
    const root = makeTempDir();
    const fakeRepo = join(root, 'fake-repo');
    const gitCommonDir = join(fakeRepo, '.git');
    const symlinkGitDir = join(root, 'git-link');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(gitCommonDir, { recursive: true });
    symlinkSync(gitCommonDir, symlinkGitDir);

    const resolvedDirect = resolveExternalDbPath(gitCommonDir, dshHome);
    const resolvedLink = resolveExternalDbPath(symlinkGitDir, dshHome);
    const expectedHash = createHash('sha256').update(realpathSync(gitCommonDir)).digest('hex').slice(0, 16);

    expect(resolvedDirect.repoHash).toBe(expectedHash);
    expect(resolvedLink).toEqual(resolvedDirect);
    expect(resolvedDirect.dir).toBe(join(dshHome, 'berrycode', 'repos', expectedHash));
    expect(resolvedDirect.dbPath).toBe(join(resolvedDirect.dir, 'state.db'));

    const store = trackStore(SqliteStateStore.open({ gitCommonDir, dshHome }));
    expect(store.dbPath).toBe(resolvedDirect.dbPath);
    expect(statSync(resolvedDirect.dir).mode & 0o777).toBe(0o700);
    expect(statSync(resolvedDirect.dbPath).mode & 0o777).toBe(0o600);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Zero files created inside fake repo
    expect(readdirSync(fakeRepo)).toEqual(['.git']);
    expect(readdirSync(gitCommonDir)).toEqual([]);

    // Respects DSH_HOME env var when dshHome argument is omitted
    const prevDshHome = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = join(root, 'env-dsh-home');
      const fromEnv = resolveExternalDbPath(gitCommonDir);
      expect(fromEnv.dir).toBe(join(root, 'env-dsh-home', 'berrycode', 'repos', expectedHash));
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
    }
  });

  it('catches external second-connection tampering on runs/oracles and fails closed on write', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput());
    store.upsertOracles('run-1', [{
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'],
      proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
    }]);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Tamper runs via external SQLite handle
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = 'run-1'").run();
    } finally {
      attacker.close();
    }

    const check = store.assertIntegritySentinel();
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(check.detail).toContain('data_version');
      expect(check.detail).toContain('criticalTableSha256');
    }

    // Mutations must fail closed immediately
    expect(() => store.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);
    let caught: unknown;
    try {
      store.runInShortTx((tx) => tx.bumpWorkspaceEpoch('run-1'));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ControlPlaneTamperedError);
    expect((caught as ControlPlaneTamperedError).code).toBe('CONTROL_PLANE_TAMPERED');

    // Also test external tamper on oracles table on a fresh DB
    const dbPath2 = join(dir, 'state2.db');
    const store2 = trackStore(SqliteStateStore.open({ dbPath: dbPath2 }));
    store2.createRun(sampleRunInput({ runId: 'run-2' }));
    store2.upsertOracles('run-2', [{
      oracleId: 'O-2', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'],
      proofStatus: 'failed', dirtyEpoch: 1, provenEpoch: null, lastExitCode: 1,
    }]);
    const attacker2 = new DatabaseSync(dbPath2);
    try {
      attacker2.prepare("UPDATE oracles SET proof_status = 'proven', proven_epoch = 1 WHERE oracle_id = 'O-2'").run();
    } finally {
      attacker2.close();
    }
    const check2 = store2.assertIntegritySentinel();
    expect(check2.ok).toBe(false);
    if (!check2.ok) expect(check2.code).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('catches state.db file replacement (ino change) and deletion via RAM sentinel', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput());
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Replace state.db with an exact byte copy at a new inode
    const clonePath = join(dir, 'state.clone.db');
    copyFileSync(dbPath, clonePath);
    renameSync(clonePath, dbPath);

    const check = store.assertIntegritySentinel();
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(check.detail).toContain('ino');
    }
    expect(() => store.runInShortTx((tx) => tx.updateRunState('run-1', 'PAUSED', null))).toThrow(ControlPlaneTamperedError);

    // Deleting state.db also fails closed
    unlinkSync(dbPath);
    const missingCheck = store.assertIntegritySentinel();
    expect(missingCheck.ok).toBe(false);
    if (!missingCheck.ok) expect(missingCheck.code).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('rejects async callbacks and thenables in runInShortTx and rolls back partial writes', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    store.createRun(sampleRunInput({ state: 'SCOPING' }));

    expect(() =>
      store.runInShortTx(async (tx) => {
        tx.updateRunState('run-1', 'EXECUTING', null);
        return 'forbidden';
      }),
    ).toThrow(/synchronous/i);

    // Partial write before async return must be rolled back
    const afterAsync = store.runInShortTx((tx) => tx.getRun('run-1'));
    expect(afterAsync?.state).toBe('SCOPING');

    // Custom thenable is also rejected and rolled back
    expect(() =>
      store.runInShortTx((tx) => {
        tx.bumpWorkspaceEpoch('run-1');
        return { then: (resolve: (v: number) => void) => resolve(42) };
      }),
    ).toThrow(/synchronous/i);

    expect(store.runInShortTx((tx) => tx.getRun('run-1')?.workspaceTreeEpoch)).toBe(0);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Nested runInShortTx is rejected
    expect(() => store.runInShortTx(() => store.runInShortTx(() => 1))).toThrow(/Nested/);
  });

  it('enforces single active Run lease lock with live PID rejection and dead-PID / expired-lease atomic takeover', () => {
    let clock = 10_000;
    const alivePids = new Set<number>([1001, 2002, 3003]);
    const store = trackStore(
      SqliteStateStore.open({
        dbPath: ':memory:',
        now: () => clock,
        isPidAlive: (pid) => alivePids.has(pid),
      }),
    );

    const run = store.createRun(sampleRunInput({ ownerSessionId: 'sess-1', ownerPid: 1001, leaseMs: 30_000 }));
    expect(run.leaseExpiresAt).toBe(40_000);
    expect(store.getActiveRun(run.workspaceRoot)?.runId).toBe('run-1');

    // Live other session cannot createRun, acquireRunLease, or takeoverRunLease
    for (const attempt of [
      () => store.createRun(sampleRunInput({ runId: 'run-2', ownerSessionId: 'sess-2', ownerPid: 2002 })),
      () => store.acquireRunLease('run-1', 'sess-2', 2002, 30_000),
      () => store.takeoverRunLease('run-1', 'sess-2', 2002, 30_000),
    ]) {
      let caught: unknown;
      try { attempt(); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(RunLockedError);
      expect((caught as RunLockedError).code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
      expect((caught as RunLockedError).ownerSessionId).toBe('sess-1');
    }

    // Same session can renew its own lease
    clock = 20_000;
    const renewed = store.acquireRunLease('run-1', 'sess-1', 1001, 30_000);
    expect(renewed.leaseExpiresAt).toBe(50_000);

    // Dead PID allows atomic takeover
    alivePids.delete(1001);
    const takenByDeadPid = store.takeoverRunLease('run-1', 'sess-2', 2002, 30_000);
    expect(takenByDeadPid.ownerSessionId).toBe('sess-2');
    expect(takenByDeadPid.ownerPid).toBe(2002);
    expect(takenByDeadPid.leaseExpiresAt).toBe(50_000);

    // Expired lease allows atomic takeover even if previous PID is still alive
    clock = 50_001;
    const takenByExpiry = store.takeoverRunLease('run-1', 'sess-3', 3003, 30_000);
    expect(takenByExpiry.ownerSessionId).toBe('sess-3');
    expect(takenByExpiry.ownerPid).toBe(3003);
    expect(takenByExpiry.leaseExpiresAt).toBe(80_001);

    // Closing to IDLE releases active workspace slot
    store.runInShortTx((tx) => tx.updateRunState('run-1', 'IDLE', 'completed'));
    expect(store.getActiveRun(run.workspaceRoot)).toBeNull();
    const run2 = store.createRun(sampleRunInput({ runId: 'run-2', ownerSessionId: 'sess-4', ownerPid: 4004 }));
    expect(run2.runId).toBe('run-2');

    // Default process.kill(pid, 0) liveness check detects live current process.pid
    const realPidStore = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    realPidStore.createRun(sampleRunInput({ ownerSessionId: 'real-owner', ownerPid: process.pid, leaseMs: 60_000 }));
    expect(() => realPidStore.acquireRunLease('run-1', 'other-session', process.pid, 60_000)).toThrow(RunLockedError);
  });

  it('reconciles amendments atomically: retires reqs/units/exclusive oracles, physically deletes dep_index, and appends hash-chained event', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'state.db');
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput());

    store.runInShortTx((tx) => {
      tx.appendEvent('run-1', 'transition', JSON.stringify({ from: 'IDLE', to: 'SCOPING' }));
    });
    store.upsertRequirements('run-1', [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Legacy XML export', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'Core JSON export', revisionIntroduced: 1 },
    ]);
    store.upsertUnits('run-1', [
      {
        unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'XML exporter',
        reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/xml.ts'], retryRung: 0, status: 'pending', commitSha: null,
      },
      {
        unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'JSON exporter',
        reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/json.ts'], retryRung: 0, status: 'pending', commitSha: null,
      },
    ]);
    store.upsertOracles('run-1', [
      { oracleId: 'O-xml', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'xml'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      { oracleId: 'O-both', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'both'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      { oracleId: 'O-json', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'json'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex('run-1', 'O-xml', [
      { repoPath: 'src/xml.ts', fileSha256: 'aaa' },
      { repoPath: 'src/shared.ts', fileSha256: 'bbb' },
    ]);
    store.replaceOracleDepIndex('run-1', 'O-both', [{ repoPath: 'src/shared.ts', fileSha256: 'bbb' }]);
    store.replaceOracleDepIndex('run-1', 'O-json', [{ repoPath: 'src/json.ts', fileSha256: 'ccc' }]);

    const res = store.reconcileAmendment({
      runId: 'run-1',
      newObjective: 'Ship JSON + YAML export instead of XML',
      supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Add YAML export', forbiddenGlobs: ['secrets/**'] }],
      impactedUnitIds: ['U-1'],
    });

    expect(res).toEqual({
      objectiveRevision: 2,
      retiredReqIds: ['REQ-1'],
      retiredUnitIds: ['U-1'],
      retiredOracleIds: ['O-xml'],
      deletedDepIndexCount: 2,
    });

    const snapshot = store.runInShortTx((tx) => ({
      run: tx.getRun('run-1'),
      reqs: tx.listRequirements('run-1'),
      units: tx.listUnits('run-1'),
      oracles: tx.listOracles('run-1'),
    }));
    expect(snapshot.run?.objectiveRevision).toBe(2);
    expect(snapshot.run?.currentObjective).toBe('Ship JSON + YAML export instead of XML');
    expect(snapshot.reqs.find((r) => r.reqId === 'REQ-1')?.status).toBe('superseded');
    expect(snapshot.reqs.find((r) => r.reqId === 'AMD-1')).toMatchObject({ status: 'active', revisionIntroduced: 2, forbiddenGlobs: ['secrets/**'] });
    expect(snapshot.units.find((u) => u.unitId === 'U-1')?.status).toBe('retired');
    expect(snapshot.units.find((u) => u.unitId === 'U-2')?.status).toBe('pending');
    expect(snapshot.oracles.find((o) => o.oracleId === 'O-xml')?.proofStatus).toBe('retired');
    expect(snapshot.oracles.find((o) => o.oracleId === 'O-both')?.proofStatus).toBe('proven');
    expect(snapshot.oracles.find((o) => o.oracleId === 'O-json')?.proofStatus).toBe('proven');

    // Physically deleted dep_index rows for O-xml, preserved for O-both and O-json
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remaining = ro.prepare('SELECT source_id, repo_path FROM dep_index ORDER BY source_id, repo_path').all();
      expect(remaining).toEqual([
        { source_id: 'O-both', repo_path: 'src/shared.ts' },
        { source_id: 'O-json', repo_path: 'src/json.ts' },
      ]);
    } finally {
      ro.close();
    }

    // Hash-chained events verify cleanly
    const events = store.listEvents('run-1');
    expect(events.map((e) => e.kind)).toEqual(['transition', 'amendment']);
    // R15：三态结论新增 `status: 'valid'`，断言的链头契约保持不变。
    expect(verifyEventHashChain(events)).toMatchObject({ ok: true, headHash: events[1]!.eventHash });
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('invalidates matching live oracles by path ripple with bumped dirtyEpoch', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    store.createRun(sampleRunInput());
    store.upsertOracles('run-1', [
      { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'a'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'b'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
      { oracleId: 'O-retired', reqIds: ['REQ-0'], kind: 'unit', argv: ['vitest', 'r'], proofStatus: 'retired', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 },
    ]);
    store.replaceOracleDepIndex('run-1', 'O-1', [
      { repoPath: 'src/core.ts', fileSha256: '111' },
      { repoPath: 'src/util.ts', fileSha256: '222' },
    ]);
    store.replaceOracleDepIndex('run-1', 'O-2', [{ repoPath: 'src/other.ts', fileSha256: '333' }]);
    store.replaceOracleDepIndex('run-1', 'O-retired', [{ repoPath: 'src/core.ts', fileSha256: '111' }]);

    const affected = store.invalidateOraclesByPaths('run-1', ['src/core.ts', 'src/core.ts']);
    expect(affected).toEqual(['O-1']);

    const { run, oracles } = store.runInShortTx((tx) => ({ run: tx.getRun('run-1'), oracles: tx.listOracles('run-1') }));
    expect(run?.workspaceTreeEpoch).toBe(1);
    expect(oracles.find((o) => o.oracleId === 'O-1')).toMatchObject({ proofStatus: 'stale_by_ripple', dirtyEpoch: 1, provenEpoch: 0 });
    expect(oracles.find((o) => o.oracleId === 'O-2')).toMatchObject({ proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0 });
    expect(oracles.find((o) => o.oracleId === 'O-retired')).toMatchObject({ proofStatus: 'retired', dirtyEpoch: 0 });

    // updateRunFields updates typed fields cleanly
    store.updateRunFields('run-1', { ultracodeClarified: true, spentUsd: 1.25, spentTokens: 4200, lastAssessVerdict: 'CONTINUE' });
    const updated = store.runInShortTx((tx) => tx.getRun('run-1'));
    expect(updated).toMatchObject({ ultracodeClarified: true, spentUsd: 1.25, spentTokens: 4200, lastAssessVerdict: 'CONTINUE' });
  });

  it('syncs ledger_notes FTS5 triggers on insert/update/delete, filters scopePath, caps limitBytes, and sanitizes FTS queries', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    const ws = '/tmp/repo';
    const mkNote = (noteId: string, scopePath: string, title: string, summary: string): LedgerNote => ({
      noteId, kind: 'decision', scopePath, title, summary, status: 'active',
    });

    store.upsertLedgerNote(ws, mkNote('n-1', 'packages/engines/src', 'WAL sentinel', 'Keep short synchronous transactions for sqlite reliability'));
    store.upsertLedgerNote(ws, mkNote('n-2', 'packages/engines-extra/src', 'Extra sentinel', 'Keep short synchronous transactions for extra module'));
    store.upsertLedgerNote(ws, mkNote('n-3', 'packages/core/src', 'Pure kernel', 'Keep short synchronous transactions outside core layer'));

    // Insert reflected immediately
    expect(store.searchLedgerNotes('synchronous transactions').map((n) => n.noteId).sort()).toEqual(['n-1', 'n-2', 'n-3']);

    // Scope prefix filter matches exact / subdirectory only (not sibling prefix)
    expect(store.searchLedgerNotes('synchronous', 'packages/engines').map((n) => n.noteId)).toEqual(['n-1']);
    expect(store.searchLedgerNotes('synchronous', 'packages/engines/').map((n) => n.noteId)).toEqual(['n-1']);

    // Update reflected immediately via ledger_notes_au trigger
    store.upsertLedgerNote(ws, mkNote('n-1', 'packages/engines/src', 'WAL sentinel', 'Use incremental checkpoints with tamper detection'));
    expect(store.searchLedgerNotes('synchronous', 'packages/engines')).toEqual([]);
    expect(store.searchLedgerNotes('tamper detection', 'packages/engines').map((n) => n.noteId)).toEqual(['n-1']);

    // Delete reflected immediately via ledger_notes_ad trigger
    expect(store.deleteLedgerNote('n-1')).toBe(true);
    expect(store.searchLedgerNotes('tamper detection')).toEqual([]);

    // limitBytes caps total serialized output bytes
    store.upsertLedgerNote(ws, mkNote('b-1', 'packages/engines', 'Budget test one', 'sharedkeyword '.repeat(12).trim()));
    store.upsertLedgerNote(ws, mkNote('b-2', 'packages/engines', 'Budget test two', 'sharedkeyword '.repeat(12).trim()));
    store.upsertLedgerNote(ws, mkNote('b-3', 'packages/engines', 'Budget test three', 'sharedkeyword '.repeat(12).trim()));
    const singleSize = Buffer.byteLength(JSON.stringify(store.searchLedgerNotes('sharedkeyword', undefined, 10_000)[0]), 'utf8');
    const capped = store.searchLedgerNotes('sharedkeyword', undefined, singleSize + 20);
    expect(capped).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(capped[0]), 'utf8')).toBeLessThanOrEqual(singleSize + 20);

    // Adversarial FTS5 syntax queries never throw
    for (const q of ['', '   ', '***', '---', 'NOT (foo:bar) * "unclosed ^ + -', 'packages/engines:src', 'OR AND NEAR']) {
      expect(() => store.searchLedgerNotes(q)).not.toThrow();
    }
  });

  it('M6.2: rankLedgerNotesByRelevance ORs sanitized path tokens with bm25 ordering, and resists FTS5 syntax injection', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    const ws = '/tmp/repo';
    const mk = (noteId: string, scopePath: string, title: string, summary: string, kind: LedgerNote['kind'] = 'shared_primitive'): LedgerNote => ({
      noteId, kind, scopePath, title, summary, status: 'active',
    });
    store.upsertLedgerNote(ws, mk('p-1', 'src/billing/invoice.ts', 'issueInvoice', 'export function issueInvoice(): void'));
    store.upsertLedgerNote(ws, mk('p-2', 'src/billing/tax.ts', 'computeTax', 'export function computeTax(): number'));
    store.upsertLedgerNote(ws, mk('p-3', 'lib/unrelated/zeta.rb', 'zeta', 'def zeta'));
    store.upsertLedgerNote(ws, mk('d-1', 'src/billing/invoice.ts', 'Invoice decision', 'billing invoice ruling', 'decision'));

    // A single path shares only some tokens with each note: AND search finds nothing, OR relevance finds partial matches.
    expect(store.searchLedgerNotes('src/billing/invoice-v2.ts')).toEqual([]);
    const scores = store.rankLedgerNotesByRelevance(['src/billing/invoice-v2.ts'], ws, 'shared_primitive');
    expect([...scores.keys()]).toEqual(['p-1', 'p-2']);
    expect(scores.get('p-1')!).toBeLessThan(scores.get('p-2')!);
    expect(scores.has('p-3')).toBe(false);
    expect(scores.has('d-1')).toBe(false);
    expect(store.rankLedgerNotesByRelevance(['src/billing/invoice.ts'], ws).has('d-1')).toBe(true);
    expect(store.rankLedgerNotesByRelevance(['src/billing/invoice.ts'], '/tmp/other-repo').size).toBe(0);

    // Sanitizer: quoted OR of word tokens only, capped in count and length.
    expect(buildFtsOrQuery(['src/billing/invoice.ts'])).toBe('"src" OR "billing" OR "invoice" OR "ts"');
    expect(buildFtsOrQuery(['', '  ', '***', '"', 'a'])).toBeNull();
    const many = buildFtsOrQuery([Array.from({ length: 40 }, (_, i) => `tok${i}`).join('/')]) ?? '';
    expect(many.split(' OR ')).toHaveLength(16);
    expect(buildFtsOrQuery(['x'.repeat(500)])).toBe(`"${'x'.repeat(48)}"`);

    // Injection: operators are stripped and keywords become quoted literals, so semantics stay a plain OR of words.
    const hostile = [
      'title:zeta', 'NEAR(src billing, 1)', 'src* OR NOT billing', '"unclosed ^ + - ( )', "'; SELECT 1; --",
      '{title scope_path}: zeta', 'AND OR NOT NEAR', '\0\x07zeta\x1f',
    ];
    for (const q of hostile) {
      const built = buildFtsOrQuery([q]) ?? '';
      expect(built).toMatch(/^("[\p{L}\p{M}\p{N}]+")( OR "[\p{L}\p{M}\p{N}]+")*$|^$/u);
      expect(() => store.rankLedgerNotesByRelevance([q], ws)).not.toThrow();
    }
    // `title:zeta` must not act as a column filter: it is "title" OR "zeta", matching zeta in any column.
    expect([...store.rankLedgerNotesByRelevance(['title:zeta'], ws).keys()]).toEqual(['p-3']);
    // NOT is a literal: `src NOT billing` still matches billing notes instead of excluding them.
    expect(store.rankLedgerNotesByRelevance(['src NOT billing'], ws, 'shared_primitive').has('p-1')).toBe(true);
    expect(store.rankLedgerNotesByRelevance([], ws).size).toBe(0);
    expect(store.listLedgerNotes(ws)).toHaveLength(4);
  });

  it('detects external tampering of dep_index and ledger_notes, and guards mid-tx file replacement', () => {
    const dir = makeTempDir();
    const depDbPath = join(dir, 'dep.db');
    const depStore = trackStore(SqliteStateStore.open({ dbPath: depDbPath }));
    depStore.createRun(sampleRunInput());
    depStore.upsertOracles('run-1', [{
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'],
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    }]);
    depStore.replaceOracleDepIndex('run-1', 'O-1', [{ repoPath: 'src/a.ts', fileSha256: 'aaa' }]);
    expect(depStore.assertIntegritySentinel()).toEqual({ ok: true });

    const depAttacker = new DatabaseSync(depDbPath);
    try {
      depAttacker.prepare("DELETE FROM dep_index WHERE source_id = 'O-1'").run();
    } finally {
      depAttacker.close();
    }
    const depCheck = depStore.assertIntegritySentinel();
    expect(depCheck.ok).toBe(false);
    if (!depCheck.ok) {
      expect(depCheck.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(depCheck.detail).toContain('criticalTableSha256');
    }
    expect(() => depStore.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);

    const noteDbPath = join(dir, 'notes.db');
    const noteStore = trackStore(SqliteStateStore.open({ dbPath: noteDbPath }));
    noteStore.upsertLedgerNote('/ws', {
      noteId: 'N-1', kind: 'decision', scopePath: 'src/', title: 'T', summary: 'Clean summary', status: 'active',
    });
    expect(noteStore.assertIntegritySentinel()).toEqual({ ok: true });

    const noteAttacker = new DatabaseSync(noteDbPath);
    try {
      noteAttacker.prepare("UPDATE ledger_notes SET summary = 'Poisoned summary' WHERE note_id = 'N-1'").run();
    } finally {
      noteAttacker.close();
    }
    const noteCheck = noteStore.assertIntegritySentinel();
    expect(noteCheck.ok).toBe(false);
    if (!noteCheck.ok) {
      expect(noteCheck.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(noteCheck.detail).toContain('criticalTableSha256');
    }
    expect(() => noteStore.listLedgerNotes('/ws')).toThrow(ControlPlaneTamperedError);

    // Replacing state.db inode mid-transaction must fail before COMMIT instead of adopting the new inode
    const swapDbPath = join(dir, 'swap.db');
    const swapStore = trackStore(SqliteStateStore.open({ dbPath: swapDbPath }));
    swapStore.createRun(sampleRunInput({ state: 'SCOPING' }));
    expect(() =>
      swapStore.runInShortTx((tx) => {
        tx.updateRunState('run-1', 'EXECUTING', null);
        const clonePath = join(dir, 'swap.clone.db');
        copyFileSync(swapDbPath, clonePath);
        renameSync(clonePath, swapDbPath);
      }),
    ).toThrow(ControlPlaneTamperedError);
  });

  it('lists ledger notes with sentinel check, workspace/kind filtering, and :memory: support', () => {
    let clock = 1000;
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:', now: () => ++clock }));
    store.upsertLedgerNote('/ws-a', { noteId: 'n-1', kind: 'decision', scopePath: 'src/a', title: 'D1', summary: 'Decision 1', status: 'active' });
    store.upsertLedgerNote('/ws-a', { noteId: 'n-2', kind: 'shared_primitive', scopePath: 'src/p', title: 'P1', summary: 'Primitive 1', status: 'active' });
    store.upsertLedgerNote('/ws-b', { noteId: 'n-3', kind: 'shared_primitive', scopePath: 'src/p', title: 'P2', summary: 'Other workspace', status: 'active' });

    expect(store.listLedgerNotes('/ws-a').map((n) => n.noteId)).toEqual(['n-2', 'n-1']);
    expect(store.listLedgerNotes('/ws-a', 'shared_primitive').map((n) => n.noteId)).toEqual(['n-2']);
    expect(store.listLedgerNotes('/ws-a', 'debt')).toEqual([]);
    expect(store.runInShortTx(() => store.listLedgerNotes('/ws-a', 'decision').map((n) => n.noteId))).toEqual(['n-1']);
  });

  it('prevents cross-run PK collision overwrites in upsertRequirements, upsertUnits, and upsertOracles', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    store.createRun(sampleRunInput({ runId: 'run-1', state: 'SCOPING' }));
    store.upsertRequirements('run-1', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Run 1 req', revisionIntroduced: 1 }]);
    store.upsertUnits('run-1', [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Run 1 unit',
      reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'done', commitSha: 'abc',
    }]);
    store.upsertOracles('run-1', [{
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run-1'],
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    }]);

    // Same-run upsert still updates cleanly
    store.upsertRequirements('run-1', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Run 1 req updated', revisionIntroduced: 1 }]);
    expect(store.runInShortTx((tx) => tx.listRequirements('run-1'))[0]?.statement).toBe('Run 1 req updated');

    // Close run-1 and start run-2
    store.runInShortTx((tx) => tx.updateRunState('run-1', 'IDLE', 'completed'));
    store.createRun(sampleRunInput({ runId: 'run-2', ownerSessionId: 'sess-2' }));

    // Reusing REQ-1 / U-1 / O-1 from run-2 throws and rolls back batch atomically without mutating run-1
    expect(() =>
      store.upsertRequirements('run-2', [
        { reqId: 'REQ-2-NEW', kind: 'REQ', status: 'active', statement: 'Should roll back', revisionIntroduced: 1 },
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Hijacked', revisionIntroduced: 1 },
      ]),
    ).toThrow(/belongs to another run/);
    expect(() =>
      store.upsertUnits('run-2', [{
        unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Hijacked unit',
        reqIds: [], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'pending', commitSha: null,
      }]),
    ).toThrow(/belongs to another run/);
    expect(() =>
      store.upsertOracles('run-2', [{
        oracleId: 'O-1', reqIds: [], kind: 'unit', argv: ['vitest', 'hijack'],
        proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
      }]),
    ).toThrow(/belongs to another run/);

    const after = store.runInShortTx((tx) => ({
      run1Reqs: tx.listRequirements('run-1'),
      run2Reqs: tx.listRequirements('run-2'),
      run1Units: tx.listUnits('run-1'),
      run1Oracles: tx.listOracles('run-1'),
    }));
    expect(after.run1Reqs[0]?.statement).toBe('Run 1 req updated');
    expect(after.run2Reqs).toEqual([]);
    expect(after.run1Units[0]?.title).toBe('Run 1 unit');
    expect(after.run1Oracles[0]?.argv).toEqual(['vitest', 'run-1']);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('HOST-04: reads DB-backed oracle metadata across store restarts and fails closed on tamper', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'oracle-meta.db');
    const store1 = trackStore(SqliteStateStore.open({ dbPath }));
    store1.createRun(sampleRunInput({ runId: 'run-meta' }));
    seedStartTransition(store1, 'run-meta');
    store1.upsertOracles('run-meta', [{
      oracleId: 'O-meta', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'],
      lockedTestPaths: ['tests/a.test.mjs'], lockedClosureHashes: { 'tests/a.test.mjs': 'abc123', 'src/helper.mjs': 'def456' },
      timeoutTier: 'integration_300s', redReceiptSha: '9'.repeat(64),
      proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
    }]);
    store1.close();

    const store2 = trackStore(SqliteStateStore.open({ dbPath }));
    const metaMap = store2.getOracleMetaMap('run-meta');
    expect(metaMap.size).toBe(1);
    expect(metaMap.get('O-meta')).toEqual({
      lockedTestPaths: ['tests/a.test.mjs'],
      lockedClosureHashes: { 'tests/a.test.mjs': 'abc123', 'src/helper.mjs': 'def456' },
      timeoutTier: 'integration_300s',
      redReceiptSha: '9'.repeat(64),
    });
    expect(store2.getOracleMetaMap('other-run').size).toBe(0);

    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare("UPDATE oracles SET locked_closure_hashes_json = '{}' WHERE oracle_id = 'O-meta'").run();
    } finally {
      attacker.close();
    }
    expect(() => store2.getOracleMetaMap('run-meta')).toThrow(ControlPlaneTamperedError);
  });

  it('DC-13: hydrates lastFailureSig in listUnits across reopen and preserves it on re-upsert', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'dc13.db');
    const s1 = trackStore(SqliteStateStore.open({ dbPath }));
    s1.createRun(sampleRunInput({ runId: 'run-dc13' }));
    seedStartTransition(s1, 'run-dc13');
    s1.upsertUnits('run-dc13', [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'],
      retryRung: 1, status: 'in_progress', commitSha: null, lastFailureSig: 'sig-abc',
    }]);
    s1.close();

    const s2 = trackStore(SqliteStateStore.open({ dbPath }));
    // W101 F-01：新句柄不继承内存所有权，写前必须显式重新取得租约（同会话原子续租）。
    s2.acquireRunLease('run-dc13', 'sess-1', 1001, 60_000);
    const [u1] = s2.runInShortTx((tx) => tx.listUnits('run-dc13'));
    expect(u1?.lastFailureSig).toBe('sig-abc');

    s2.upsertUnits('run-dc13', [{ ...u1!, status: 'verifying' }]);
    const [u2] = s2.runInShortTx((tx) => tx.listUnits('run-dc13'));
    expect(u2?.lastFailureSig).toBe('sig-abc');
  });

  it('CRASH-01: strips NUL bytes and ASCII control characters in searchLedgerNotes in < 20ms without SQLite error', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    store.upsertLedgerNote('/repo', {
      noteId: 'N-nul', kind: 'decision', scopePath: 'src', title: 'hello world',
      summary: 'safe fts entry', ceiling: null, dueAt: null, maxFileLoc: null, upgradePlan: null, status: 'active',
    });

    const start = performance.now();
    const res1 = store.searchLedgerNotes('hello\0world');
    const res2 = store.searchLedgerNotes('a\0');
    const res3 = store.searchLedgerNotes('\x00\x07\x1f');
    expect(performance.now() - start).toBeLessThan(20);
    expect(res1.map((n) => n.noteId)).toEqual(['N-nul']);
    expect(res2).toEqual([]);
    expect(res3).toEqual([]);
  });

  it('SS-01: enforces RAM sentinel fail-closed checks on searchLedgerNotes, getActiveRun, and listEvents', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'ss01.db');
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput({ runId: 'run-ss01', workspaceRoot: '/ws-ss01' }));
    store.runInShortTx((tx) => tx.appendEvent('run-ss01', 'transition', JSON.stringify({ to: 'SCOPING' })));
    store.upsertLedgerNote('/ws-ss01', {
      noteId: 'N-ss01', kind: 'decision', scopePath: 'src/', title: 'clean', summary: 'trusted note', status: 'active',
    });
    expect(store.getActiveRun('/ws-ss01')?.runId).toBe('run-ss01');
    expect(store.listEvents('run-ss01')).toHaveLength(1);
    expect(store.searchLedgerNotes('trusted')).toHaveLength(1);

    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare("UPDATE ledger_notes SET summary = 'poisoned note' WHERE note_id = 'N-ss01'").run();
    } finally {
      attacker.close();
    }
    expect(() => store.searchLedgerNotes('poisoned')).toThrow(ControlPlaneTamperedError);
    expect(() => store.searchLedgerNotes('')).toThrow(ControlPlaneTamperedError);
    expect(() => store.getActiveRun('/ws-ss01')).toThrow(ControlPlaneTamperedError);
    expect(() => store.listEvents('run-ss01')).toThrow(ControlPlaneTamperedError);
  });

  it('SS-02: bounds FTS5 query length and token count to prevent quadratic CPU DoS', () => {
    const store = trackStore(SqliteStateStore.open({ dbPath: ':memory:' }));
    store.upsertLedgerNote('/repo', {
      noteId: 'N-ss02', kind: 'decision', scopePath: 'src', title: 'alpha beta',
      summary: 'fast fts bound test', status: 'active',
    });
    const hugeQuery = Array.from({ length: 50_000 }, (_, i) => `tok${i}`).join(' ');
    const t0 = performance.now();
    expect(store.searchLedgerNotes(hugeQuery)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(store.searchLedgerNotes('alpha ' + 'beta '.repeat(40))).toHaveLength(1);
  });

  it('W68-SQLITE-01: readOnly runInShortTx catches on-disk inode replacement while staying stable across concurrent writer commits', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'ro-sentinel.db');
    const writer = trackStore(SqliteStateStore.open({ dbPath }));
    writer.createRun(sampleRunInput({ runId: 'run-ro-1', workspaceRoot: '/ws-ro' }));
    seedStartTransition(writer, 'run-ro-1');
    writer.upsertLedgerNote('/ws-ro', { noteId: 'd-1', kind: 'debt', scopePath: 'src', title: 'Item', summary: 'No keyword', status: 'active' });

    const reader = trackStore(SqliteStateStore.open({ dbPath, readOnly: true }));
    writer.createRun(sampleRunInput({ runId: 'run-ro-2', workspaceRoot: '/ws-ro-2' }));
    // Pinned WAL snapshot stays valid across concurrent writer commits
    expect(reader.runInShortTx((tx) => tx.getRun('run-ro-1')?.runId)).toBe('run-ro-1');
    expect(reader.listRuns(true).map((r) => r.runId)).toEqual(['run-ro-1']);
    expect(reader.listLedgerNotes(undefined, 'debt').map((n) => n.noteId)).toEqual(['d-1']);

    // Replacing state.db inode on disk must cause readOnly runInShortTx to fail closed
    const clonePath = join(dir, 'ro-sentinel.clone.db');
    copyFileSync(dbPath, clonePath);
    renameSync(clonePath, dbPath);
    expect(() => reader.runInShortTx((tx) => tx.getRun('run-ro-1'))).toThrow(ControlPlaneTamperedError);
    expect(() => reader.listRuns()).toThrow(ControlPlaneTamperedError);
  });

  // W116: these three invariants used to live only in the heavy evals tier
  // (evals/wave101-sqlite-fencing, evals/wave102-trust-p2,
  // evals/sqlite-sentinel-and-forensics-adversarial). They are module
  // invariants of the store, so they belong in its own suite: the evals tier
  // may be skipped in the inner loop, deleted during a slimming pass, or point
  // its failure at the eval instead of at the store.
  it('W116: fencing rejects a run-scoped write whose lease is stale beyond the renewal window', () => {
    let clock = 1_000_000;
    const dir = makeTempDir();
    const dbPath = join(dir, 'fenced-expiry.db');
    const store = trackStore(SqliteStateStore.open({ dbPath, now: () => clock }));
    store.createRun(sampleRunInput({ runId: 'run-exp', workspaceRoot: '/tmp/fake-expired', leaseMs: 100 }));
    // R14: an owner-expired lease still inside MAX_LEASE_MS is renewable by its OWNER (the anti-self-lock fix), so only
    // a row whose expiry lies before `now - MAX_LEASE_MS` is fenced. Keep the owner's PID alive: only the lease-window
    // predicate (not PID death) can authorise the write.
    clock += 2 * MAX_LEASE_MS + 10_000;
    let caught: unknown;
    try { store.updateRunFields('run-exp', { spentTokens: 1 }); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(RunLockedError);
    expect((caught as RunLockedError).code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
    // The rejected write must not have silently extended the stale lease.
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((raw.prepare('SELECT lease_expires_at FROM runs WHERE run_id=?').get('run-exp') as { lease_expires_at: number }).lease_expires_at).toBe(1_000_100);
    } finally { raw.close(); }
  });

  it('W116: sentinel reacts to a trigger/view schema projection tamper on an owned run', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'aux-projection.db');
    // A run makes the projection owner-scoped: run/ledger hashes are unchanged
    // by this DDL, so only the sqlite_master aux projection can see the tamper.
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput({ runId: 'run-aux', workspaceRoot: '/tmp/fake-aux' }));
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.exec("CREATE TRIGGER w116_wedge BEFORE INSERT ON events BEGIN SELECT 1; END;");
    } finally { attacker.close(); }
    const check = store.assertIntegritySentinel();
    expect(check).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
    expect((check as { detail: string }).detail).toContain('schema trigger/view projection mismatch');
  });

  it('W116: per-run sentinel projection hashes events so a non-head payload rewrite is tamper', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'events-projection.db');
    const store = trackStore(SqliteStateStore.open({ dbPath }));
    store.createRun(sampleRunInput({ runId: 'run-evt', workspaceRoot: '/tmp/fake-evt' }));
    store.runInShortTx((tx) => { tx.appendEvent('run-evt', 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' })); });
    store.runInShortTx((tx) => { tx.appendEvent('run-evt', 'checkpoint', JSON.stringify({ step: 1 })); });
    const eventsBefore = store.listEvents('run-evt');
    expect(eventsBefore).toHaveLength(2);
    // Rewrite the first (non-head) event payload out-of-band. seq/sqlite_sequence
    // and every other table stay identical, so only hashing `events` in the
    // per-run projection can notice this.
    const attacker = new DatabaseSync(dbPath);
    try {
      attacker.prepare('UPDATE events SET payload_json = ? WHERE run_id = ? AND seq = ?')
        .run(JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', forged: true }), 'run-evt', eventsBefore[0]!.seq);
    } finally { attacker.close(); }
    const check = store.assertIntegritySentinel();
    expect(check).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
    expect(() => store.listEvents('run-evt')).toThrow(ControlPlaneTamperedError);
  });
});
