import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEventHashChain, type LedgerNote } from '../packages/core/src/index.js';
import {
  ControlPlaneTamperedError,
  RECOVERY_BRIEFING_MAX_BYTES,
  RunLockedError,
  SqliteStateStore,
  clearStaleGitLocks,
  recoverCrashNonDestructively,
  writeRingLog,
  type CreateRunInput,
} from '../packages/engines/src/index.js';

const tempRoots: string[] = [];
const openStores: SqliteStateStore[] = [];
const openRawDbs: DatabaseSync[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function trackStore(store: SqliteStateStore): SqliteStateStore {
  openStores.push(store);
  return store;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function initTempGitRepo(prefix: string, files: Record<string, string>): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly headSha: string;
} {
  const root = makeTempDir(prefix);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Adversarial Harness']);
  gitSync(repoRoot, ['config', 'user.email', 'adversarial@berrycode.local']);

  for (const [rel, content] of Object.entries(files)) {
    writeRepoFile(repoRoot, rel, content);
  }
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  const headSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeRunInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    runId: 'run-adv-1',
    workspaceRoot: '/tmp/berry-adv-workspace',
    ownerSessionId: 'sess-owner-a',
    ownerPid: 424242,
    leaseMs: 60_000,
    tier: 3,
    state: 'EXECUTING',
    originalObjective: 'Adversarial SQLite sentinel & forensics verification',
    baseCommitSha: 'a'.repeat(40),
    ...overrides,
  };
}

function expectTamperedError(fn: () => unknown, label: string): ControlPlaneTamperedError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `${label} must throw ControlPlaneTamperedError`).toBeInstanceOf(ControlPlaneTamperedError);
  const err = caught as ControlPlaneTamperedError;
  expect(err.code, `${label} error code`).toBe('CONTROL_PLANE_TAMPERED');
  return err;
}

function expectRunLockedError(fn: () => unknown, label: string): RunLockedError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `${label} must throw RunLockedError`).toBeInstanceOf(RunLockedError);
  const err = caught as RunLockedError;
  expect(err.code, `${label} error code`).toBe('RUN_LOCKED_BY_OTHER_SESSION');
  return err;
}

afterEach(() => {
  while (openRawDbs.length > 0) {
    try {
      openRawDbs.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

// =============================================================================
// 1. Adversarial FTS5 Query Injection Corpus (25 nasty inputs)
// =============================================================================

describe('1. Adversarial FTS5 Query Injection Corpus (25 nasty inputs)', () => {
  const ADVERSARIAL_FTS5_CORPUS: readonly { readonly label: string; readonly query: string }[] = [
    { label: '01-near-zero', query: 'NEAR/0' },
    { label: '02-open-parens', query: '((' },
    { label: '03-close-parens', query: ')))' },
    { label: '04-wildcard-or-star', query: 'foo* OR *' },
    { label: '05-boolean-operators-only', query: 'NOT AND OR' },
    { label: '06-column-filter-title-secret', query: 'title:secret' },
    { label: '07-caret-prefix', query: '^prefix' },
    { label: '08-mixed-quotes', query: 'a"b\'c' },
    { label: '09-nul-and-ctrl-chars', query: 'a\0b\x01\x1f' },
    { label: '10-whitespace-ctrl-only', query: '\n\r\t' },
    { label: '11-10kb-repeated-single-token', query: 'token'.repeat(2048) }, // 10,240 bytes
    { label: '12-pure-cjk', query: '数据库事务安全隔离与税率计算' },
    { label: '13-emoji-only', query: '🚀🔥🛡️💥🧨' },
    { label: '14-functional-near-zero', query: 'NEAR(foo secret, 0)' },
    { label: '15-negative-and-huge-near', query: 'NEAR(secret prefix, -1) OR NEAR/999999' },
    { label: '16-fts5-column-set-syntax', query: '{title summary} : secret' },
    { label: '17-column-negation-and-plus', query: '-title:secret +summary:foo' },
    { label: '18-unbalanced-double-quotes', query: '""""""secret"""' },
    { label: '19-sqli-drop-table', query: "foo' OR 1=1; DROP TABLE ledger_notes; --" },
    { label: '20-bare-star', query: '*' },
    { label: '21-punctuation-storm', query: '*** ??? +++ --- ~~~ ::: ^^^' },
    { label: '22-empty-string', query: '' },
    { label: '23-nested-boolean-column-prefix', query: 'title:secret AND (summary:foo OR NOT scope_path:bar*)' },
    { label: '24-ansi-escape-nul-bel', query: 'secret\u0000foo\u0007prefix\u001b[31mred\u001b[0m' },
    { label: '25-unicode-bidi-bom-zwsp', query: 'secret\u202efoo\uFEFFprefix\u200Btoken' },
  ];

  it('handles all 25 adversarial FTS5 inputs with zero uncaught exceptions and exact UTF-8 byte-cap compliance', () => {
    expect(ADVERSARIAL_FTS5_CORPUS).toHaveLength(25);
    expect(Buffer.byteLength(ADVERSARIAL_FTS5_CORPUS[10]!.query, 'utf8')).toBe(10_240);

    const dir = makeTempDir('berry-adv-fts5-');
    const dbPath = join(dir, 'state.db');
    const workspaceRoot = join(dir, 'ws');
    const store = trackStore(SqliteStateStore.open({ dbPath }));

    const seededNotes: LedgerNote[] = [];
    const kinds: readonly LedgerNote['kind'][] = ['decision', 'debt', 'ruling_precedent', 'shared_primitive'];
    for (let i = 0; i < 16; i += 1) {
      const pad = String(i).padStart(2, '0');
      const note: LedgerNote = {
        noteId: `adv-note-${pad}`,
        kind: kinds[i % kinds.length]!,
        scopePath: i % 2 === 0 ? `packages/engines/mod-${pad}.ts` : `packages/core/mod-${pad}.ts`,
        title: `Secret Prefix Foo Token Note ${pad}`,
        summary: `secret prefix foo token 数据库事务安全隔离与税率计算 🚀 record #${pad} payload=${'x'.repeat(180)}`,
        ...(kinds[i % kinds.length] === 'debt' ? { ceiling: 'max 50 LOC', upgradePlan: 'Refactor cleanly' } : {}),
        status: 'active',
      };
      seededNotes.push(note);
      store.upsertLedgerNote(workspaceRoot, note);
    }

    const byteCaps = [-1, 0, 1, 200, 450, 900, 1536, 2048] as const;
    for (const tc of ADVERSARIAL_FTS5_CORPUS) {
      for (const limitBytes of byteCaps) {
        let notes: readonly LedgerNote[] = [];
        expect(
          () => {
            notes = store.searchLedgerNotes(tc.query, undefined, limitBytes);
          },
          `searchLedgerNotes threw on corpus case ${tc.label} (limitBytes=${limitBytes})`,
        ).not.toThrow();

        expect(Array.isArray(notes)).toBe(true);
        const totalBytes = notes.reduce((sum, n) => sum + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0);
        if (limitBytes <= 0) {
          expect(notes, `${tc.label} with limitBytes=${limitBytes} must return []`).toEqual([]);
        } else {
          expect(totalBytes, `${tc.label} exceeded limitBytes=${limitBytes}`).toBeLessThanOrEqual(limitBytes);
        }
      }

      // Also exercise scopePath prefix filtering with every adversarial input
      expect(() => store.searchLedgerNotes(tc.query, 'packages/engines', 1024)).not.toThrow();
    }

    // Exact byte-cap boundary proof on live matching queries (ASCII + pure CJK)
    const allSecretHits = store.searchLedgerNotes('secret', undefined, 64_000);
    expect(allSecretHits.length).toBe(seededNotes.length);
    const firstNoteBytes = Buffer.byteLength(JSON.stringify(allSecretHits[0]), 'utf8');
    const firstTwoBytes = firstNoteBytes + Buffer.byteLength(JSON.stringify(allSecretHits[1]), 'utf8');

    expect(store.searchLedgerNotes('secret', undefined, firstNoteBytes - 1)).toEqual([]);
    const exactOne = store.searchLedgerNotes('secret', undefined, firstNoteBytes);
    expect(exactOne).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(exactOne[0]), 'utf8')).toBe(firstNoteBytes);

    const justBelowTwo = store.searchLedgerNotes('secret', undefined, firstTwoBytes - 1);
    expect(justBelowTwo).toHaveLength(1);

    const exactTwo = store.searchLedgerNotes('secret', undefined, firstTwoBytes);
    expect(exactTwo).toHaveLength(2);
    expect(exactTwo.reduce((sum, n) => sum + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0)).toBe(firstTwoBytes);

    // Pure CJK query matches seeded CJK notes and obeys exact byte cap
    const cjkHits = store.searchLedgerNotes('数据库事务安全隔离与税率计算', undefined, firstTwoBytes);
    expect(cjkHits.length).toBeGreaterThanOrEqual(1);
    expect(cjkHits.reduce((sum, n) => sum + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0)).toBeLessThanOrEqual(firstTwoBytes);

    // Verify SQLi input never dropped or corrupted ledger_notes and RAM sentinel remains clean
    expect(store.listLedgerNotes(workspaceRoot)).toHaveLength(seededNotes.length);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });
});

// =============================================================================
// 2. Live-PID vs Dead-PID Atomic Lease Takeover & Stale .git/index.lock Boundary
// =============================================================================

describe('2. Live-PID vs Dead-PID Atomic Lease Takeover & Stale .git/index.lock Boundary', () => {
  it('blocks conflicting createRun while owner PID is live, allows atomic dead-PID takeover, and enforces fresh vs expired .git/index.lock boundary', async () => {
    const { repoRoot, dshHome, headSha } = initTempGitRepo('berry-adv-lease-lock-', {
      'src/service.ts': 'export const rev = 1;\n',
      'src/wip.ts': 'export const draft = 0;\n',
    });

    // -------------------------------------------------------------------------
    // Part A: Live-PID blocks conflicting createRun -> Dead-PID atomic takeover
    // -------------------------------------------------------------------------
    let nowMs = 1_700_000_000_000;
    const alivePids = new Set<number>([41001, 42002, 43003]);

    const storeA = trackStore(
      SqliteStateStore.open({
        gitCommonDir: join(repoRoot, '.git'),
        dshHome,
        now: () => nowMs,
        isPidAlive: (pid) => alivePids.has(pid),
      }),
    );

    const initialRun = storeA.createRun(
      makeRunInput({
        runId: 'run-lease-live',
        workspaceRoot: repoRoot,
        ownerSessionId: 'sess-owner-live',
        ownerPid: 41001,
        leaseMs: 60_000,
        baseCommitSha: headSha,
      }),
    );
    expect(initialRun.ownerSessionId).toBe('sess-owner-live');
    expect(initialRun.ownerPid).toBe(41001);
    expect(initialRun.leaseExpiresAt).toBe(nowMs + 60_000);

    // 1) Live active owner blocks conflicting createRun, acquireRunLease, and takeoverRunLease (same store)
    const createLockErr = expectRunLockedError(
      () =>
        storeA.createRun(
          makeRunInput({
            runId: 'run-lease-conflict',
            workspaceRoot: repoRoot,
            ownerSessionId: 'sess-challenger-b',
            ownerPid: 42002,
            leaseMs: 60_000,
            baseCommitSha: headSha,
          }),
        ),
      'conflicting createRun against live owner',
    );
    expect(createLockErr.activeRunId).toBe('run-lease-live');
    expect(createLockErr.ownerSessionId).toBe('sess-owner-live');
    expect(createLockErr.ownerPid).toBe(41001);
    expect(createLockErr.leaseExpiresAt).toBe(initialRun.leaseExpiresAt);

    expectRunLockedError(
      () => storeA.acquireRunLease('run-lease-live', 'sess-challenger-b', 42002, 60_000),
      'conflicting acquireRunLease against live owner',
    );
    expectRunLockedError(
      () => storeA.takeoverRunLease('run-lease-live', 'sess-challenger-b', 42002, 60_000),
      'conflicting takeoverRunLease against live owner',
    );

    // 2) Independent second process handle also blocks conflicting createRun while owner PID is alive
    const storeB = trackStore(
      SqliteStateStore.open({
        gitCommonDir: join(repoRoot, '.git'),
        dshHome,
        now: () => nowMs,
        isPidAlive: (pid) => alivePids.has(pid),
      }),
    );
    expectRunLockedError(
      () =>
        storeB.createRun(
          makeRunInput({
            runId: 'run-lease-conflict-b',
            workspaceRoot: repoRoot,
            ownerSessionId: 'sess-challenger-b',
            ownerPid: 42002,
            leaseMs: 60_000,
            baseCommitSha: headSha,
          }),
        ),
      'cross-handle conflicting createRun against live owner',
    );

    // 3) Lease boundary: 1ms before expiry is STILL locked while owner PID is alive
    nowMs = initialRun.leaseExpiresAt - 1;
    expectRunLockedError(
      () => storeB.takeoverRunLease('run-lease-live', 'sess-challenger-b', 42002, 60_000),
      'takeover 1ms before lease expiry with live PID',
    );

    // 4) Dead PID (`isPidAlive: () => false`) allows atomic takeover BEFORE lease expiry
    const deadPidProbes: number[] = [];
    const takenOver = storeB.takeoverRunLease('run-lease-live', 'sess-challenger-b', 42002, 60_000, (pid) => {
      deadPidProbes.push(pid);
      return false;
    });
    expect(deadPidProbes).toEqual([41001]);
    expect(takenOver.runId).toBe('run-lease-live');
    expect(takenOver.ownerSessionId).toBe('sess-challenger-b');
    expect(takenOver.ownerPid).toBe(42002);
    expect(takenOver.leaseExpiresAt).toBe(nowMs + 60_000);

    // Also verify createRun with dead PID passes #assertLeaseFree (does NOT throw RUN_LOCKED_BY_OTHER_SESSION)
    // and enforces single-active-run invariant instead of silently creating a duplicate active run
    let dupErr: unknown;
    try {
      storeB.createRun(
        makeRunInput({
          runId: 'run-duplicate-should-not-orphan',
          workspaceRoot: repoRoot,
          ownerSessionId: 'sess-challenger-c',
          ownerPid: 43003,
          leaseMs: 60_000,
          baseCommitSha: headSha,
          isPidAlive: () => false,
        }),
      );
    } catch (err) {
      dupErr = err;
    }
    expect(dupErr).toBeInstanceOf(Error);
    expect(dupErr).not.toBeInstanceOf(RunLockedError);
    // W110：面向用户的指引（/berry resume | abort），不再暴露内部 API 名。
    expect((dupErr as Error).message).toContain('already exists');
    expect((dupErr as Error).message).toContain('/berry resume');

    // Once Session B owns the run with live PID 42002, Session A is now blocked with RUN_LOCKED_BY_OTHER_SESSION
    expectRunLockedError(
      () =>
        storeB.createRun(
          makeRunInput({
            runId: 'run-a-reclaim',
            workspaceRoot: repoRoot,
            ownerSessionId: 'sess-owner-live',
            ownerPid: 41001,
            leaseMs: 60_000,
            baseCommitSha: headSha,
          }),
        ),
      'former owner blocked after atomic takeover',
    );

    // At exact lease expiry timestamp (nowMs === leaseExpiresAt), takeover succeeds even with live PID
    nowMs = takenOver.leaseExpiresAt;
    const expiredTakeover = storeB.takeoverRunLease('run-lease-live', 'sess-challenger-c', 43003, 30_000);
    expect(expiredTakeover.ownerSessionId).toBe('sess-challenger-c');
    expect(expiredTakeover.ownerPid).toBe(43003);
    expect(expiredTakeover.leaseExpiresAt).toBe(nowMs + 30_000);

    // -------------------------------------------------------------------------
    // Part B: Fresh ownerless .git/index.lock preserved vs expired lock cleared
    // -------------------------------------------------------------------------
    const indexLockPath = join(repoRoot, '.git', 'index.lock');
    const livePidLockPath = join(repoRoot, '.git', 'packed-refs.lock');
    const deadPidLockPath = join(repoRoot, '.git', 'HEAD.lock');

    // Create fresh ownerless .git/index.lock (0 bytes), live-PID lock, and dead-PID lock
    writeFileSync(indexLockPath, '', 'utf8');
    writeFileSync(livePidLockPath, `{"pid":${process.pid}}\n`, 'utf8');
    writeFileSync(deadPidLockPath, 'pid=999991\n', 'utf8');

    const lockProbePids: number[] = [];
    const lockProbe = (pid: number): boolean => {
      lockProbePids.push(pid);
      return pid === process.pid;
    };

    // Fresh ownerless .git/index.lock & live-PID lock MUST be preserved; dead-PID lock MUST be cleared
    const firstClear = clearStaleGitLocks(repoRoot, lockProbe);
    expect(firstClear).toEqual(['.git/HEAD.lock']);
    expect(existsSync(deadPidLockPath)).toBe(false);
    expect(existsSync(livePidLockPath)).toBe(true);
    expect(existsSync(indexLockPath)).toBe(true);
    // Must NEVER probe PID 0 / NaN for an ownerless lock
    expect(lockProbePids).not.toContain(0);
    expect(lockProbePids.every((p) => Number.isInteger(p) && p > 0)).toBe(true);

    // Age .git/index.lock to 30s (still < 60s STALE_LOCK_AGE_MS) -> MUST still be preserved
    const thirtySecAgo = Date.now() / 1000 - 30;
    utimesSync(indexLockPath, thirtySecAgo, thirtySecAgo);
    expect(clearStaleGitLocks(repoRoot, () => false)).toEqual(['.git/packed-refs.lock']);
    expect(existsSync(indexLockPath)).toBe(true);

    // Even recoverCrashNonDestructively MUST preserve a fresh ownerless .git/index.lock
    const probeBeforeExpiry: number[] = [];
    const freshPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-fresh-lock-check',
      state: 'EXECUTING',
      activeUnitId: 'U-1',
      managedPaths: [],
      isPidAlive: (pid) => {
        probeBeforeExpiry.push(pid);
        return false;
      },
    });
    expect(freshPlan.clearedLocks).toEqual([]);
    expect(probeBeforeExpiry).toEqual([]);
    expect(existsSync(indexLockPath)).toBe(true);

    // Backdate .git/index.lock past 60s STALE_LOCK_AGE_MS (120s ago) + create dirty managed & WIP files
    const expiredSec = Date.now() / 1000 - 120;
    utimesSync(indexLockPath, expiredSec, expiredSec);
    writeRepoFile(repoRoot, 'src/service.ts', 'export const rev = 999; // crashed edit\n');
    writeRepoFile(repoRoot, 'src/wip.ts', 'export const draft = 42; // human wip\n');

    const probeAfterExpiry: number[] = [];
    const expiredPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-expired-lock-clear',
      state: 'EXECUTING',
      activeUnitId: 'U-1',
      managedPaths: ['src/service.ts'],
      preRunWipPaths: ['src/wip.ts'],
      isPidAlive: (pid) => {
        probeAfterExpiry.push(pid);
        return false;
      },
    });

    // W97-F10：ownerless 锁按年龄分级——fresh/30s 保留（上文两条），超龄即清理；空锁不探 PID。
    expect(expiredPlan.clearedLocks).toEqual(['.git/index.lock']);
    expect(probeAfterExpiry).toEqual([]);
    expect(existsSync(indexLockPath)).toBe(false);
    expect(expiredPlan.degraded).toBeUndefined();
    // 锁清理后恢复不再失败关闭：托管脏路径按 HEAD 还原，人类 WIP 原样保留。
    expect(expiredPlan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-expired-lock-clear\/\d+(?:-\d+)?$/);
    expect(expiredPlan.restoredPaths).toEqual(['src/service.ts']);
    expect(expiredPlan.preservedWipPaths).toEqual(['src/wip.ts']);
    expect(readFileSync(join(repoRoot, 'src/service.ts'), 'utf8')).toBe('export const rev = 1;\n');
    expect(readFileSync(join(repoRoot, 'src/wip.ts'), 'utf8')).toBe('export const draft = 42; // human wip\n');
    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headSha);
  });
});

// =============================================================================
// 3. Adversarial Filenames in recoverCrashNonDestructively
// =============================================================================

describe('3. Adversarial Filenames in recoverCrashNonDestructively', () => {
  it('prevents git option injection and out-of-repo deletion on leading-dash, double-dash, spaces, CJK, broken symlink, and untracked symlink-parent while snapshotting dirty WIP, preserving HEAD, and capping briefing <= 1,536 B', async () => {
    const baseFiles: Record<string, string> = {
      '-leading-dash.txt': 'clean-leading-dash-v1\n',
      '--double-dash.txt': 'clean-double-dash-v1\n',
      'space name.txt': 'clean-space-name-v1\n',
      'CJK 目录/税率.txt': '增值税率=13%\n',
      'wip/human-draft.txt': 'initial-human-wip\n',
      'CJK 目录/人工草稿.txt': '初始草稿\n',
    };

    const { root, repoRoot, headSha } = initTempGitRepo('berry-adv-filenames-', baseFiles);
    const branchBefore = gitSync(repoRoot, ['symbolic-ref', 'HEAD']);

    // Out-of-repo sibling directory holding sensitive files that MUST NEVER be deleted or modified
    const outsideDir = join(root, 'outside-protected');
    mkdirSync(outsideDir, { recursive: true });
    const outsideUntracked = join(outsideDir, 'outside-secret.txt');
    writeFileSync(outsideUntracked, 'DO_NOT_DELETE_OUTSIDE_UNTRACKED\n', 'utf8');

    // 1) Dirty all tracked adversarial filenames
    writeRepoFile(repoRoot, '-leading-dash.txt', 'crashed-dirty-leading-dash\n');
    writeRepoFile(repoRoot, '--double-dash.txt', 'crashed-dirty-double-dash\n');
    writeRepoFile(repoRoot, 'space name.txt', 'crashed-dirty-space-name\n');
    writeRepoFile(repoRoot, 'CJK 目录/税率.txt', '崩溃脏写税率=999%\n');

    // 2) Add an untracked leading-dash file & broken symlinks inside repo
    writeRepoFile(repoRoot, '--exec-inject.txt', 'untracked-dash-orphan\n');
    const brokenLink = join(repoRoot, 'broken-link');
    const dashBrokenLink = join(repoRoot, '-broken-dash-link');
    symlinkSync(join(repoRoot, 'definitely-does-not-exist-target'), brokenLink);
    symlinkSync(join(repoRoot, 'another-missing-target'), dashBrokenLink);

    // 3) Create symlink-parent pointing OUTSIDE repo
    symlinkSync(outsideDir, join(repoRoot, 'escape-parent'));

    // 4) Dirty human WIP files (including CJK WIP and a leading-dash untracked WIP file)
    writeRepoFile(repoRoot, 'wip/human-draft.txt', 'precious-human-wip-must-survive\n');
    writeRepoFile(repoRoot, 'CJK 目录/人工草稿.txt', '人类正在编写的珍贵草稿\n');
    writeRepoFile(repoRoot, '-human-wip-dash.txt', 'untracked-dash-wip-must-survive\n');

    // 5) Huge crash log with secrets + multi-byte UTF-8 + long event summaries to stress 1,536 B cap
    const crashLogPath = join(root, 'adversarial-crash.log');
    const synApiKey = ['adv', 'secret', '987654'].join('-');
    const synBearer = ['eyJhbGciOiJIUzI1NiJ9', 'advpayload', 'sig123'].join('.');
    const synSk = ['sk', 'advLeakSecret1234567890abcdef'].join('-');
    const synGhp = ['ghp', 'abcdef1234567890abcdef12'].join('_');
    const synPemHead = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const synPemFoot = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
    const noisyChunk = [
      `FATAL crash-trace API_KEY="${synApiKey}" Bearer ${synBearer}`,
      `${synSk} ${synGhp}`,
      `${synPemHead}\nMIIE_ADV_PRIVATE_KEY_PAYLOAD\n${synPemFoot}`,
      `多字节崩溃取证行🔥 ${'Z'.repeat(200)}`,
    ].join('\n');
    writeRingLog(crashLogPath, `${noisyChunk}\n`.repeat(120));

    const plan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-adv-filenames',
      state: 'EXECUTING',
      activeUnitId: 'U-adv-filenames',
      managedPaths: [
        '-leading-dash.txt',
        '--double-dash.txt',
        '--exec-inject.txt',
        'space name.txt',
        'CJK 目录/税率.txt',
        'broken-link',
        '-broken-dash-link',
        'escape-parent/outside-secret.txt',
        `../${basename(outsideDir)}/outside-secret.txt`,
        // Intentionally also list WIP files in managedPaths to prove preRunWipPaths precedence
        'wip/human-draft.txt',
        'CJK 目录/人工草稿.txt',
      ],
      preRunWipPaths: ['wip/human-draft.txt', 'CJK 目录/人工草稿.txt', '-human-wip-dash.txt'],
      logPath: crashLogPath,
      lastEventsSummary: Array.from(
        { length: 25 },
        (_, i) => `ev-${i}: TOKEN=ev_secret_${i} 崩溃事件摘要🚀 ${'a'.repeat(60)}`,
      ),
      isPidAlive: () => false,
    });

    // A) Zero git option injection: all adversarial tracked files restored cleanly to HEAD
    expect(readFileSync(join(repoRoot, '-leading-dash.txt'), 'utf8')).toBe('clean-leading-dash-v1\n');
    expect(readFileSync(join(repoRoot, '--double-dash.txt'), 'utf8')).toBe('clean-double-dash-v1\n');
    expect(readFileSync(join(repoRoot, 'space name.txt'), 'utf8')).toBe('clean-space-name-v1\n');
    expect(readFileSync(join(repoRoot, 'CJK 目录/税率.txt'), 'utf8')).toBe('增值税率=13%\n');
    expect(existsSync(join(repoRoot, '--exec-inject.txt'))).toBe(false);

    for (const expectedRestored of [
      '-leading-dash.txt',
      '--double-dash.txt',
      'space name.txt',
      'CJK 目录/税率.txt',
    ]) {
      expect(plan.restoredPaths, `expected ${expectedRestored} in restoredPaths`).toContain(expectedRestored);
    }
    expect(plan.deletedPaths).toEqual(expect.arrayContaining(['--exec-inject.txt', 'broken-link', '-broken-dash-link']));

    // B) Broken symlinks removed via lstatSync
    expect(lstatSync(brokenLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(dashBrokenLink, { throwIfNoEntry: false })).toBeUndefined();

    // C) ZERO out-of-repo file deletion or modification through symlink-parent or ../ traversal
    expect(existsSync(outsideUntracked)).toBe(true);
    expect(readFileSync(outsideUntracked, 'utf8')).toBe('DO_NOT_DELETE_OUTSIDE_UNTRACKED\n');
    expect(plan.restoredPaths).not.toContain('escape-parent/outside-secret.txt');

    // D) Crash snapshot captured dirty adversarial files prior to restoration (zero option injection on git add)
    expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-adv-filenames\/\d+(?:-\d+)?$/);
    expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:-leading-dash.txt`])).toBe('crashed-dirty-leading-dash');
    expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:--double-dash.txt`])).toBe('crashed-dirty-double-dash');
    expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:space name.txt`])).toBe('crashed-dirty-space-name');
    expect(gitSync(repoRoot, ['show', `${plan.crashRef!}:CJK 目录/税率.txt`])).toBe('崩溃脏写税率=999%');

    // E) Intact WIP & untouched HEAD + clean index
    expect(readFileSync(join(repoRoot, 'wip/human-draft.txt'), 'utf8')).toBe('precious-human-wip-must-survive\n');
    expect(readFileSync(join(repoRoot, 'CJK 目录/人工草稿.txt'), 'utf8')).toBe('人类正在编写的珍贵草稿\n');
    expect(readFileSync(join(repoRoot, '-human-wip-dash.txt'), 'utf8')).toBe('untracked-dash-wip-must-survive\n');
    expect(plan.preservedWipPaths).toContain('wip/human-draft.txt');
    expect(plan.preservedWipPaths).toContain('CJK 目录/人工草稿.txt');
    expect(plan.preservedWipPaths).toContain('-human-wip-dash.txt');

    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headSha);
    expect(gitSync(repoRoot, ['symbolic-ref', 'HEAD'])).toBe(branchBefore);
    expect(gitSync(repoRoot, ['diff', '--cached', '--name-only'])).toBe('');

    // F) RecoveryBriefing strictly <= 1,536 B, redacted, valid UTF-16
    const briefingJson = JSON.stringify(plan.briefing);
    const briefingBytes = Buffer.byteLength(briefingJson, 'utf8');
    expect(briefingBytes).toBeLessThanOrEqual(1536);
    expect(briefingBytes).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(hasLoneSurrogate(briefingJson)).toBe(false);
    for (const leaked of [
      synApiKey,
      'advpayload',
      synSk,
      synGhp,
      'MIIE_ADV_PRIVATE_KEY_PAYLOAD',
      'ev_secret_',
    ]) {
      expect(briefingJson).not.toContain(leaked);
    }
  });

  it('refuses to delete out-of-repo files when a tracked parent directory is replaced by a symlink pointing outside repo', async () => {
    const { root, repoRoot, headSha } = initTempGitRepo('berry-adv-symlink-parent-', {
      'tracked-parent/victim.txt': 'tracked-inside-repo-v1\n',
      'wip/human-draft.txt': 'initial-wip\n',
    });
    const branchBefore = gitSync(repoRoot, ['symbolic-ref', 'HEAD']);

    const outsideDir = join(root, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    const outsideVictim = join(outsideDir, 'victim.txt');
    const outsideUntracked = join(outsideDir, 'untracked-outside.txt');
    writeFileSync(outsideVictim, 'OUTSIDE_VICTIM_MUST_SURVIVE\n', 'utf8');
    writeFileSync(outsideUntracked, 'OUTSIDE_UNTRACKED_MUST_SURVIVE\n', 'utf8');

    // Replace tracked directory with a symlink pointing outside the repository
    rmSync(join(repoRoot, 'tracked-parent'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(repoRoot, 'tracked-parent'));
    writeRepoFile(repoRoot, 'wip/human-draft.txt', 'dirty-wip-intact\n');

    const plan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-adv-symlink-parent',
      state: 'EXECUTING',
      activeUnitId: 'U-symlink-parent',
      managedPaths: ['tracked-parent/untracked-outside.txt', 'tracked-parent/victim.txt'],
      preRunWipPaths: ['wip/human-draft.txt'],
      isPidAlive: () => false,
    });

    // ZERO out-of-repo file deletion or modification
    expect(existsSync(outsideVictim)).toBe(true);
    expect(readFileSync(outsideVictim, 'utf8')).toBe('OUTSIDE_VICTIM_MUST_SURVIVE\n');
    expect(existsSync(outsideUntracked)).toBe(true);
    expect(readFileSync(outsideUntracked, 'utf8')).toBe('OUTSIDE_UNTRACKED_MUST_SURVIVE\n');

    // In-repo tracked file safely restored, WIP intact, HEAD untouched, briefing <= 1,536 B
    expect(plan.restoredPaths).toContain('tracked-parent/victim.txt');
    expect(plan.restoredPaths).not.toContain('tracked-parent/untracked-outside.txt');
    expect(readFileSync(join(repoRoot, 'tracked-parent/victim.txt'), 'utf8')).toBe('tracked-inside-repo-v1\n');
    expect(readFileSync(join(repoRoot, 'wip/human-draft.txt'), 'utf8')).toBe('dirty-wip-intact\n');
    expect(plan.preservedWipPaths).toContain('wip/human-draft.txt');
    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headSha);
    expect(gitSync(repoRoot, ['symbolic-ref', 'HEAD'])).toBe(branchBefore);
    expect(Buffer.byteLength(JSON.stringify(plan.briefing), 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
  });
});

// =============================================================================
// 4. RAM Sentinel Multi-Table Tamper Matrix
// =============================================================================

describe('4. RAM Sentinel Multi-Table Tamper Matrix', () => {
  interface SeededDbFixture {
    readonly dbPath: string;
    readonly workspaceRoot: string;
    readonly runId: string;
    readonly store: SqliteStateStore;
  }

  function createFullySeededStore(tag: string): SeededDbFixture {
    const dir = makeTempDir(`berry-adv-sentinel-${tag}-`);
    const dbPath = join(dir, 'state.db');
    const workspaceRoot = join(dir, 'workspace');
    const runId = `run-matrix-${tag}`;
    const store = trackStore(SqliteStateStore.open({ dbPath }));

    store.createRun(
      makeRunInput({
        runId,
        workspaceRoot,
        ownerSessionId: `sess-${tag}`,
        ownerPid: process.pid,
        leaseMs: 60_000,
      }),
    );

    store.upsertRequirements(runId, [
      {
        reqId: 'REQ-1',
        kind: 'REQ',
        status: 'active',
        statement: 'Enforce strict control-plane tamper detection across all tables',
        revisionIntroduced: 1,
        forbiddenGlobs: ['.env'],
      },
    ]);

    store.upsertUnits(runId, [
      {
        unitId: 'U-1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 1,
        isSketch: false,
        title: 'Verify tamper detection',
        reqIds: ['REQ-1'],
        dependsOn: [],
        allowedWriteGlobs: ['src/**'],
        retryRung: 0,
        status: 'in_progress',
        commitSha: null,
        lastFailureSig: null,
      },
    ]);

    store.upsertOracles(runId, [
      {
        oracleId: 'ORC-1',
        reqIds: ['REQ-1'],
        kind: 'unit',
        argv: ['vitest', 'run'],
        lockedTestPaths: ['tests/security.test.ts'],
        lockedClosureHashes: { 'tests/security.test.ts': 'b'.repeat(64) },
        timeoutTier: 'fast_30s',
        proofStatus: 'unverified',
        dirtyEpoch: 0,
        provenEpoch: null,
        lastExitCode: null,
      },
    ]);

    store.replaceOracleDepIndex(runId, 'ORC-1', [
      { repoPath: 'src/auth.ts', fileSha256: 'c'.repeat(64) },
    ]);

    store.runInShortTx((tx) => {
      tx.appendEvent(runId, 'transition', JSON.stringify({ from: 'SCOPING', to: 'EXECUTING' }), 'U-1');
      tx.appendEvent(runId, 'checkpoint', JSON.stringify({ step: 'head-event', epoch: 1 }), 'U-1');
    });

    store.upsertLedgerNote(workspaceRoot, {
      noteId: 'NOTE-1',
      kind: 'debt',
      scopePath: 'src/auth.ts',
      title: 'Auth complexity ceiling',
      summary: 'Keep auth handler under 100 LOC',
      ceiling: '100 LOC',
      maxFileLoc: 100,
      upgradePlan: 'Extract helper module',
      status: 'active',
    });

    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    return { dbPath, workspaceRoot, runId, store };
  }

  interface TableTamperCase {
    readonly table: 'runs' | 'requirements' | 'work_units' | 'oracles' | 'events' | 'ledger_notes' | 'dep_index';
    readonly description: string;
    readonly expectShaMismatch: boolean;
    readonly mutate: (attacker: DatabaseSync, runId: string) => void;
  }

  const TABLE_TAMPER_MATRIX: readonly TableTamperCase[] = [
    {
      table: 'runs',
      description: 'forge state=IDLE, outcome=completed in runs',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = ?").run(runId);
      },
    },
    {
      table: 'requirements',
      description: 'waive active requirement in requirements',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare("UPDATE requirements SET status = 'waived' WHERE run_id = ? AND req_id = 'REQ-1'").run(runId);
      },
    },
    {
      table: 'work_units',
      description: 'mark in_progress unit as done in work_units',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare("UPDATE work_units SET status = 'done', commit_sha = 'deadbeef' WHERE run_id = ? AND unit_id = 'U-1'").run(runId);
      },
    },
    {
      table: 'oracles',
      description: 'forge proof_status=proven on unverified oracle in oracles',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare("UPDATE oracles SET proof_status = 'proven', proven_epoch = 1, last_exit_code = 0 WHERE run_id = ? AND oracle_id = 'ORC-1'").run(runId);
      },
    },
    {
      table: 'events',
      description: 'forge head event hash in events',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare(
          "UPDATE events SET event_hash = 'forged_deadbeef_hash_000000000000' WHERE seq = (SELECT MAX(seq) FROM events WHERE run_id = ?)",
        ).run(runId);
      },
    },
    {
      table: 'ledger_notes',
      description: 'silently retire active debt note in ledger_notes',
      expectShaMismatch: true,
      mutate: (db) => {
        db.prepare("UPDATE ledger_notes SET status = 'retired' WHERE note_id = 'NOTE-1'").run();
      },
    },
    {
      table: 'dep_index',
      description: 'delete ripple invalidation dependency entry in dep_index',
      expectShaMismatch: true,
      mutate: (db, runId) => {
        db.prepare("DELETE FROM dep_index WHERE run_id = ? AND source_id = 'ORC-1'").run(runId);
      },
    },
  ];

  it.each(TABLE_TAMPER_MATRIX)(
    'immediately triggers CONTROL_PLANE_TAMPERED on external DatabaseSync mutation of `$table` ($description)',
    (tc) => {
      const { dbPath, workspaceRoot, runId, store } = createFullySeededStore(tc.table);

      // Perform out-of-band external SQLite mutation via separate DatabaseSync handle
      const attacker = new DatabaseSync(dbPath);
      openRawDbs.push(attacker);
      try {
        tc.mutate(attacker, runId);
      } finally {
        attacker.close();
      }

      // 1) RAM Sentinel immediately detects tamper
      const sentinel = store.assertIntegritySentinel();
      expect(sentinel.ok, `sentinel missed tamper on ${tc.table}`).toBe(false);
      if (!sentinel.ok) {
        expect(sentinel.code).toBe('CONTROL_PLANE_TAMPERED');
        expect(sentinel.detail).toContain('data_version');
        if (tc.expectShaMismatch) {
          expect(sentinel.detail).toContain('criticalTableSha256');
        }
      }

      // 2) verifyBeforeWrite, transactions, writes, and guarded reads all fail closed with CONTROL_PLANE_TAMPERED
      expectTamperedError(() => store.verifyBeforeWrite(), `${tc.table}: verifyBeforeWrite`);

      let txBodyRan = false;
      expectTamperedError(
        () =>
          store.runInShortTx((tx) => {
            txBodyRan = true;
            tx.bumpWorkspaceEpoch(runId);
          }),
        `${tc.table}: runInShortTx`,
      );
      expect(txBodyRan, `${tc.table}: tx callback must never execute after tamper`).toBe(false);

      expectTamperedError(
        () => store.updateRunFields(runId, { unitsDoneSinceAssess: 99 }),
        `${tc.table}: updateRunFields`,
      );
      expectTamperedError(
        () =>
          store.upsertLedgerNote(workspaceRoot, {
            noteId: 'NOTE-POST-TAMPER',
            kind: 'decision',
            scopePath: 'src/auth.ts',
            title: 'Should fail closed',
            summary: 'Must never commit after tamper',
            status: 'active',
          }),
        `${tc.table}: upsertLedgerNote`,
      );
      expectTamperedError(() => store.getOracleMetaMap(runId), `${tc.table}: getOracleMetaMap`);
      expectTamperedError(() => store.listLedgerNotes(workspaceRoot), `${tc.table}: listLedgerNotes`);
    },
  );

  it('catches non-head historical events payload rewrite via both RAM sentinel data_version and hash-chain verification', () => {
    const { dbPath, runId, store } = createFullySeededStore('events-history');
    const beforeEvents = store.listEvents(runId);
    expect(beforeEvents).toHaveLength(2);
    expect(verifyEventHashChain(beforeEvents)).toMatchObject({ ok: true });

    // Rewrite the FIRST (non-head) event payload out-of-band without touching the head event row
    const attacker = new DatabaseSync(dbPath);
    openRawDbs.push(attacker);
    try {
      attacker
        .prepare('UPDATE events SET payload_json = ? WHERE seq = ?')
        .run(JSON.stringify({ from: 'SCOPING', to: 'EXECUTING', forged: true }), beforeEvents[0]!.seq);
    } finally {
      attacker.close();
    }

    const sentinel = store.assertIntegritySentinel();
    expect(sentinel.ok).toBe(false);
    if (!sentinel.ok) {
      expect(sentinel.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(sentinel.detail).toContain('data_version');
    }

    expectTamperedError(() => store.listEvents(runId), 'historical events rewrite: listEvents');
    expectTamperedError(() => store.verifyBeforeWrite(), 'historical events rewrite: verifyBeforeWrite');
    // V2-R08: writable open fails closed on offline event-chain tamper; readOnly forensic open inspects chain
    expectTamperedError(() => SqliteStateStore.open({ dbPath }), 'historical events rewrite: writable open');
    expectTamperedError(() => SqliteStateStore.open({ dbPath, readOnly: true }), 'historical events rewrite: read-only open');
    const inspector = SqliteStateStore.open({ dbPath, readOnly: true, forensic: true });
    try {
      const chainCheck = verifyEventHashChain(inspector.listEvents(runId));
      expect(chainCheck).toMatchObject({ ok: false, brokenAtIndex: 0 });
    } finally {
      inspector.close();
    }
  });
});
