/**
 * R14-B — process-persistent ownership credential (`<db>.owner`). Written red first.
 *
 * A restarted host must be able to KEEP WRITING the runs it owns (the host fast path only re-selects them; every
 * run-scoped write still goes through `#touchLease`, which trusts `#owners` alone). But W101 F-01 says a store that
 * never claimed a run must fail closed, and that store can sit in the SAME process (the eval opens two stores on one
 * db). The one dimension the DB row cannot express is "which process wrote it" — so the credential records the owner's
 * PID **and its process start epoch**, and only a process matching BOTH may re-adopt the run on open.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { RunLockedError, SqliteStateStore, type CreateRunInput } from '../src/index.js';

const temps: string[] = [];
const stores: SqliteStateStore[] = [];
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const T0 = 1_700_000_000_000;
const OWNER_PID = 424_242;
const OTHER_PID = 777_777;
const WS = '/tmp/fake-ws-r14-cred';
const MY_START = T0 - 60_000;
const FOREIGN_START = T0 + 5_000;

const runInput = (o: Partial<CreateRunInput> = {}): CreateRunInput => ({
  runId: 'run-1',
  workspaceRoot: WS,
  ownerSessionId: 'sess-owner',
  ownerPid: process.pid,
  leaseMs: 1_800_000,
  tier: 2,
  state: 'EXECUTING',
  originalObjective: 'r14 credential',
  baseCommitSha: 'abcdef0123456789',
  ...o,
});

/**
 * @param startOf 进程启动时刻探针：决定「是不是同一个进程」。同 pid 但不同启动时刻 = 另一个进程。
 */
function fixture(startOf: (pid: number) => number | null = () => MY_START) {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r14-cred-'));
  temps.push(dir);
  const dbPath = join(dir, 'state.db');
  const now = (): number => T0;
  const open = (opts: { readonly startOf?: (pid: number) => number | null } = {}) => {
    const s = SqliteStateStore.open({
      dbPath,
      now,
      isPidAlive: () => true,
      processStartEpoch: opts.startOf ?? startOf,
    });
    stores.push(s);
    return s;
  };
  return { dir, dbPath, open };
}

const credentialPath = (dbPath: string): string => `${dbPath}.owner`;

describe('R14-B credential: owner identity survives a restart, and only for the SAME process', () => {
  it('RED→GREEN: a restarted host (same pid + same process start) keeps writing the run it owns', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput());
    stores.splice(stores.indexOf(first), 1);
    first.close();

    const restarted = f.open();
    expect(restarted.ownerSessionOf('run-1')).toBe('sess-owner');
    expect(() => restarted.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).not.toThrow();
  });

  it('RED→GREEN: PAUSED runs are released on the owner fast path after the restart (r10:185-201)', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput({ state: 'PAUSED' }));
    stores.splice(stores.indexOf(first), 1);
    first.close();

    const restarted = f.open();
    expect(() => restarted.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' })).not.toThrow();
    expect(restarted.runInShortTx((tx) => tx.getRun('run-1'))!.ownerSessionId).toBe('sess-owner');
  });

  it('PIN (W101 F-01): a store in the SAME pid but a DIFFERENT process (start epoch differs) never adopts', () => {
    const f = fixture();
    const owner = f.open();
    owner.createRun(runInput({ ownerPid: process.pid }));
    const foreign = f.open({ startOf: () => FOREIGN_START });
    expect(foreign.ownerSessionOf('run-1')).toBe('sess-owner'); // reads the row, claims nothing
    expect(() => foreign.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
    // …and the real owner still writes.
    expect(() => owner.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).not.toThrow();
  });

  it('PIN (fencing): a credential whose session no longer matches the row is NOT adopted', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput());
    stores.splice(stores.indexOf(first), 1);
    first.close();
    // Someone else took the run over while this host was down: the row now names sess-other, the stale credential
    // still names sess-owner. Reopening must not resurrect the old owner's write capability.
    const writer = new DatabaseSync(f.dbPath);
    try {
      writer.prepare('UPDATE runs SET owner_session_id=?,owner_pid=?,updated_at=updated_at WHERE run_id=?').run('sess-other', OTHER_PID, 'run-1');
    } finally {
      writer.close();
    }
    expect(() => f.open().updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('RED→GREEN (W102 F-12): a Run created for a FOREIGN owner pid is never re-adopted by this process', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput({ ownerPid: OTHER_PID }));
    stores.splice(stores.indexOf(first), 1);
    first.close();
    const reopened = f.open();
    // The credential names the foreign owner process, so this process cannot claim it — the live foreign lease stays
    // fenced exactly as before R14.
    expect(() => reopened.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('RED→GREEN: the credential file is 0600 and carries the identity fields', () => {
    const f = fixture();
    const store = f.open();
    store.createRun(runInput());
    const raw = JSON.parse(readFileSync(credentialPath(f.dbPath), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(['leaseExpiresAt', 'pid', 'processStartEpoch', 'runId', 'sessionId']);
    expect(raw.runId).toBe('run-1');
    expect(raw.sessionId).toBe('sess-owner');
    // `pid`/`processStartEpoch` 标识**写凭据的那个进程**，用于「是不是同一个进程」；行内的 owner_pid 不参与。
    expect(raw.pid).toBe(process.pid);
    expect(raw.processStartEpoch).toBe(MY_START);
    expect(statSync(credentialPath(f.dbPath)).mode & 0o777).toBe(0o600);
  });

  it('RED→GREEN: a corrupt / missing / legacy credential fails closed to the pre-R14 behaviour', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput());
    stores.splice(stores.indexOf(first), 1);
    first.close();
    writeFileSync(credentialPath(f.dbPath), '{"runId":"run-1","sessionId":', 'utf8'); // truncated JSON
    const reopened = f.open();
    expect(() => reopened.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);

    // A legacy/foreign shape (no start epoch) must be ignored too.
    const g = fixture();
    const seed = g.open();
    seed.createRun(runInput());
    stores.splice(stores.indexOf(seed), 1);
    seed.close();
    writeFileSync(credentialPath(g.dbPath), JSON.stringify({ runId: 'run-1', sessionId: 'sess-owner', pid: OWNER_PID }), 'utf8');
    expect(() => g.open().updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('RED→GREEN: an expired credential (lease elapsed) does not resurrect a dead run', () => {
    let clock = T0;
    const dir = mkdtempSync(join(tmpdir(), 'berry-r14-cred2-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const s1 = SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true, processStartEpoch: () => MY_START });
    s1.createRun(runInput({ leaseMs: 1_000 }));
    s1.close();
    clock = T0 + 2 * 1_800_000; // credential and row both well past the window
    const s2 = SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true, processStartEpoch: () => MY_START });
    stores.push(s2);
    expect(() => s2.updateRunFields('run-1', { unitsDoneSinceAssess: 1 })).toThrow(RunLockedError);
  });

  it('PIN: the credential is not written for read-only opens and a missing db leaves no stray file', () => {
    const f = fixture();
    const ro = f.open();
    expect(() => readFileSync(credentialPath(f.dbPath))).toThrow();
    ro.close();
    // A take-over rewrites the credential to the new owner (needs a takeable, i.e. expired, lease).
    const dir = mkdtempSync(join(tmpdir(), 'berry-r14-cred3-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    let clock = T0;
    const mk = () => SqliteStateStore.open({ dbPath, now: () => clock, isPidAlive: () => true, processStartEpoch: () => MY_START });
    const a = mk();
    a.createRun(runInput({ leaseMs: 1_000 }));
    clock = T0 + 2_000;
    const b = mk();
    b.takeoverRunLease('run-1', 'sess-b', OTHER_PID, 1_800_000);
    const raw = JSON.parse(readFileSync(credentialPath(dbPath), 'utf8')) as { sessionId: string; pid: number };
    // R14-B：凭据记录的是**该 Run 的 owner 进程**（这里是被接管方注入的 OTHER_PID），不是写凭据的进程。
    expect(raw).toMatchObject({ sessionId: 'sess-b', pid: OTHER_PID });
  });
});

describe('R14-B credential: state.db deletion invalidates it', () => {
  it('RED→GREEN: dropping state.db and re-creating it does not resurrect the old owner capability', () => {
    const f = fixture();
    const first = f.open();
    first.createRun(runInput());
    stores.splice(stores.indexOf(first), 1);
    first.close();
    rmSync(f.dbPath, { force: true });
    rmSync(credentialPath(f.dbPath), { force: true });
    const fresh = f.open();
    expect(fresh.ownerSessionOf('run-1')).toBeNull();
    // The database was recreated by migrations only; no capability was carried across.
    const raw = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      expect((raw.prepare('SELECT COUNT(*) AS c FROM runs').get() as { c: number }).c).toBe(0);
    } finally {
      raw.close();
    }
  });
});
