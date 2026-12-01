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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { machineBudget, perfBudget as evalPerfBudget } from '../examples/perf-budget.mjs';
import { verifyEventHashChain, type LedgerNote } from '../packages/core/src/index.js';
import {
  CODE_SCHEMA_VERSION,
  GitWorkspaceEngine,
  SchemaVersionTooNewError,
  SqliteStateStore,
  resolveSafePath,
  runDiffGuard,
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

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Matrix Harness',
      GIT_AUTHOR_EMAIL: 'matrix@berrycode.local',
      GIT_COMMITTER_NAME: 'Berry Matrix Harness',
      GIT_COMMITTER_EMAIL: 'matrix@berrycode.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(
  prefix: string,
  files: Record<string, string>,
): {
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
  gitSync(repoRoot, ['config', 'user.name', 'Berry Matrix Harness']);
  gitSync(repoRoot, ['config', 'user.email', 'matrix@berrycode.local']);

  const relPaths = Object.keys(files);
  for (const [rel, content] of Object.entries(files)) {
    writeRel(repoRoot, rel, content);
  }
  if (relPaths.length > 0) {
    gitSync(repoRoot, ['add', '--', ...relPaths]);
    gitSync(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  }
  const headSha = relPaths.length > 0 ? gitSync(repoRoot, ['rev-parse', 'HEAD']) : '';
  return { root, repoRoot, dshHome, headSha };
}

function makeDiff(filePath: string, hunkHeader: string, bodyLines: readonly string[]): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    hunkHeader,
    ...bodyLines,
  ].join('\n');
}

function makeRunInput(overrides: Partial<CreateRunInput> = {}): CreateRunInput {
  return {
    runId: 'run-wal-ro-1',
    workspaceRoot: '/tmp/berry-wal-ro-ws',
    ownerSessionId: 'sess-writer-primary',
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 3,
    state: 'EXECUTING',
    originalObjective: 'Verify atomic WAL readOnly snapshot isolation and security',
    baseCommitSha: 'a'.repeat(40),
    ...overrides,
  };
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
// 1. SqliteStateStore.open({ dbPath, readOnly: true }) Atomic WAL Snapshot
//    Isolation & Security Matrix
// =============================================================================

describe('1. SqliteStateStore readOnly Atomic WAL Snapshot Isolation & Security Matrix', () => {
  it('pins a 100% consistent frozen WAL snapshot across 20 concurrent writer commits with zero CONTROL_PLANE_TAMPERED or SQLITE_BUSY and blocks writes inside readOnly runInShortTx()', async () => {
    const dir = makeTempDir('berry-wal-ro-iso-');
    const dbPath = join(dir, 'state.db');
    const workspaceRoot = join(dir, 'workspace');
    const runId = 'run-wal-iso-matrix';

    const writer = trackStore(SqliteStateStore.open({ dbPath }));
    writer.createRun(
      makeRunInput({
        runId,
        workspaceRoot,
        ownerSessionId: 'sess-writer-1',
      }),
    );

    // Seed baseline state BEFORE opening the readOnly snapshot reader
    writer.upsertRequirements(runId, [
      {
        reqId: 'REQ-0',
        kind: 'REQ',
        status: 'active',
        statement: 'Baseline requirement visible to pinned WAL snapshot',
        revisionIntroduced: 1,
        forbiddenGlobs: ['.env'],
      },
    ]);
    writer.upsertUnits(runId, [
      {
        unitId: 'U-0',
        parentId: null,
        kind: 'task',
        seq: 0,
        wave: 1,
        isSketch: false,
        title: 'Baseline unit 0',
        reqIds: ['REQ-0'],
        dependsOn: [],
        allowedWriteGlobs: ['src/**'],
        retryRung: 0,
        status: 'in_progress',
        commitSha: null,
        lastFailureSig: null,
      },
    ]);
    writer.runInShortTx((tx) => {
      tx.appendEvent(runId, 'transition', JSON.stringify({ step: 0, phase: 'baseline' }), 'U-0');
    });
    const baselineNote: LedgerNote = {
      noteId: 'NOTE-0',
      kind: 'decision',
      scopePath: 'packages/engines/src/sqlite-store.ts',
      title: 'Baseline wal_snapshot_canary decision',
      summary: 'wal_snapshot_canary baseline_only_marker frozen snapshot verification',
      status: 'active',
    };
    writer.upsertLedgerNote(workspaceRoot, baselineNote);

    // Open readOnly reader on the same external state.db (pins WAL snapshot via BEGIN;)
    const reader = trackStore(SqliteStateStore.open({ dbPath, readOnly: true }));

    const assertReaderFrozenSnapshot = (label: string): void => {
      const sentinel = reader.assertIntegritySentinel();
      expect(sentinel, `${label}: sentinel must stay clean`).toEqual({ ok: true });

      const activeRun = reader.getActiveRun(workspaceRoot);
      expect(activeRun, `${label}: getActiveRun`).not.toBeNull();
      expect(activeRun?.runId).toBe(runId);
      expect(activeRun?.state).toBe('EXECUTING');
      expect(activeRun?.workspaceTreeEpoch).toBe(0);
      expect(activeRun?.unitsDoneSinceAssess).toBe(0);

      const events = reader.listEvents(runId);
      expect(events, `${label}: listEvents frozen count`).toHaveLength(1);
      expect(events[0]?.kind).toBe('transition');
      expect(verifyEventHashChain(events)).toMatchObject({ ok: true });

      const notes = reader.searchLedgerNotes('wal_snapshot_canary', undefined, 64_000);
      expect(notes.map((n) => n.noteId), `${label}: searchLedgerNotes frozen`).toEqual(['NOTE-0']);

      const txSnap = reader.runInShortTx((tx) => ({
        run: tx.getRun(runId),
        reqs: tx.listRequirements(runId),
        units: tx.listUnits(runId),
        oracles: tx.listOracles(runId),
      }));
      expect(txSnap.run?.workspaceTreeEpoch, `${label}: tx run epoch frozen`).toBe(0);
      expect(txSnap.run?.unitsDoneSinceAssess, `${label}: tx unitsDoneSinceAssess frozen`).toBe(0);
      expect(txSnap.reqs.map((r) => r.reqId), `${label}: tx reqs frozen`).toEqual(['REQ-0']);
      expect(txSnap.units.map((u) => u.unitId), `${label}: tx units frozen`).toEqual(['U-0']);
      expect(txSnap.oracles, `${label}: tx oracles frozen`).toEqual([]);
    };

    // Baseline check before concurrent writer commits
    assertReaderFrozenSnapshot('pre-commit-baseline');

    // Execute 20 concurrent writer commits interleaved with readOnly reader inspections
    const TOTAL_COMMITS = 20;
    const writerErrors: unknown[] = [];
    const readerErrors: unknown[] = [];

    const writerTask = (async () => {
      for (let i = 1; i <= TOTAL_COMMITS; i += 1) {
        try {
          const reqId = `REQ-${i}`;
          const unitId = `U-${i}`;
          writer.upsertRequirements(runId, [
            {
              reqId,
              kind: 'REQ',
              status: 'active',
              statement: `Concurrent writer requirement #${i}`,
              revisionIntroduced: 1,
              forbiddenGlobs: [],
            },
          ]);
          writer.upsertUnits(runId, [
            {
              unitId,
              parentId: null,
              kind: 'task',
              seq: i,
              wave: 1,
              isSketch: false,
              title: `Concurrent writer unit #${i}`,
              reqIds: [reqId],
              dependsOn: [],
              allowedWriteGlobs: [`src/mod-${i}.ts`],
              retryRung: 0,
              status: 'done',
              commitSha: i.toString(16).padStart(40, '0'),
              lastFailureSig: null,
            },
          ]);
          writer.runInShortTx((tx) => {
            tx.bumpWorkspaceEpoch(runId);
            tx.appendEvent(runId, 'checkpoint', JSON.stringify({ commit: i, unitId }), unitId);
          });
          writer.upsertLedgerNote(workspaceRoot, {
            noteId: `NOTE-${i}`,
            kind: 'decision',
            scopePath: `src/mod-${i}.ts`,
            title: `Post-open wal_snapshot_canary note #${i}`,
            summary: `wal_snapshot_canary commit_${i} must not leak into pinned readOnly snapshot`,
            status: 'active',
          });
          writer.updateRunFields(runId, { unitsDoneSinceAssess: i });
        } catch (err) {
          writerErrors.push(err);
        }
        await Promise.resolve();
      }
    })();

    const readerTask = (async () => {
      for (let i = 1; i <= TOTAL_COMMITS; i += 1) {
        try {
          assertReaderFrozenSnapshot(`concurrent-round-${i}`);
        } catch (err) {
          readerErrors.push(err);
        }
        await Promise.resolve();
      }
    })();

    await Promise.all([writerTask, readerTask]);

    expect(writerErrors, `writer errors: ${writerErrors.map(String).join('; ')}`).toEqual([]);
    expect(readerErrors, `reader errors: ${readerErrors.map(String).join('; ')}`).toEqual([]);

    // Post-commit check: pinned reader STILL sees the exact frozen snapshot (zero CONTROL_PLANE_TAMPERED)
    assertReaderFrozenSnapshot('post-20-commits-still-frozen');

    // Writer sees all 20 commits cleanly
    expect(writer.assertIntegritySentinel()).toEqual({ ok: true });
    expect(writer.getActiveRun(workspaceRoot)?.workspaceTreeEpoch).toBe(TOTAL_COMMITS);
    expect(writer.getActiveRun(workspaceRoot)?.unitsDoneSinceAssess).toBe(TOTAL_COMMITS);
    expect(writer.listEvents(runId)).toHaveLength(TOTAL_COMMITS + 1);
    expect(writer.searchLedgerNotes('wal_snapshot_canary', undefined, 64_000)).toHaveLength(TOTAL_COMMITS + 1);

    // A fresh readOnly reader opened AFTER the 20 commits immediately sees the latest WAL state
    const freshReader = trackStore(SqliteStateStore.open({ dbPath, readOnly: true }));
    expect(freshReader.assertIntegritySentinel()).toEqual({ ok: true });
    expect(freshReader.getActiveRun(workspaceRoot)?.workspaceTreeEpoch).toBe(TOTAL_COMMITS);
    expect(freshReader.listEvents(runId)).toHaveLength(TOTAL_COMMITS + 1);
    expect(freshReader.searchLedgerNotes('wal_snapshot_canary', undefined, 64_000)).toHaveLength(TOTAL_COMMITS + 1);
    const freshTx = freshReader.runInShortTx((tx) => ({
      reqs: tx.listRequirements(runId),
      units: tx.listUnits(runId),
    }));
    expect(freshTx.reqs).toHaveLength(TOTAL_COMMITS + 1);
    expect(freshTx.units).toHaveLength(TOTAL_COMMITS + 1);

    // Security: every write attempt inside readOnly runInShortTx() MUST throw readonly error
    expect(() =>
      reader.runInShortTx((tx) => {
        tx.updateRunState(runId, 'PAUSED', null);
      }),
    ).toThrow(/readonly/i);
    expect(() =>
      reader.runInShortTx((tx) => {
        tx.bumpWorkspaceEpoch(runId);
      }),
    ).toThrow(/readonly/i);
    expect(() =>
      reader.runInShortTx((tx) => {
        tx.appendEvent(runId, 'checkpoint', JSON.stringify({ illegal: true }), 'U-0');
      }),
    ).toThrow(/readonly/i);
    expect(() =>
      reader.upsertLedgerNote(workspaceRoot, {
        noteId: 'NOTE-ILLEGAL-RO',
        kind: 'debt',
        scopePath: 'src/illegal.ts',
        title: 'Should fail on readOnly handle',
        summary: 'Writes on readOnly store must be rejected',
        status: 'active',
      }),
    ).toThrow(/readonly/i);

    // After failed write attempts inside runInShortTx(), #inTx is cleanly reset and snapshot remains intact
    assertReaderFrozenSnapshot('post-rejected-writes-still-healthy');
  });

  it('rejects user_version = 99 with SchemaVersionTooNewError in readOnly mode', () => {
    const dir = makeTempDir('berry-wal-ro-v99-');
    const futureDbPath = join(dir, 'future-v99.db');
    const seedFuture = SqliteStateStore.open({ dbPath: futureDbPath });
    seedFuture.close();
    const rawFuture = new DatabaseSync(futureDbPath);
    openRawDbs.push(rawFuture);
    try {
      rawFuture.exec('PRAGMA user_version = 99;');
    } finally {
      rawFuture.close();
    }

    let futureErr: unknown;
    try {
      const badReader = SqliteStateStore.open({ dbPath: futureDbPath, readOnly: true });
      trackStore(badReader);
    } catch (err) {
      futureErr = err;
    }
    expect(futureErr).toBeInstanceOf(SchemaVersionTooNewError);
    const schemaErr = futureErr as SchemaVersionTooNewError;
    expect(schemaErr.code).toBe('SCHEMA_VERSION_TOO_NEW');
    expect(schemaErr.diskVersion).toBe(99);
    expect(schemaErr.codeVersion).toBe(CODE_SCHEMA_VERSION);
  });

  it('treats double close() on readOnly SqliteStateStore as safe and idempotent', () => {
    const dir = makeTempDir('berry-wal-ro-close-');
    const dbPath = join(dir, 'state.db');
    const writer = trackStore(SqliteStateStore.open({ dbPath }));
    const reader = trackStore(SqliteStateStore.open({ dbPath, readOnly: true }));

    expect(reader.assertIntegritySentinel()).toEqual({ ok: true });
    expect(() => reader.close()).not.toThrow();
    expect(() => reader.close()).not.toThrow();
    expect(writer.assertIntegritySentinel()).toEqual({ ok: true });
  });
});

// =============================================================================
// 2. Symlink-Loop (a -> b -> a), Multi-Hop Escape & Directory-Symlink Swap
//    Rollback Matrix (git-workspace.ts)
// =============================================================================

describe('2. Symlink-Loop, Multi-Hop Escape & Directory-Symlink Swap Rollback Matrix (git-workspace.ts)', () => {
  it('terminates cleanly (<500ms, insideRepo: false) on circular symlinks and blocks multi-hop link/../outside.txt & link/sub/../../outside.txt escapes', () => {
    const root = makeTempDir('berry-symlink-escape-matrix-');
    const repoRoot = join(root, 'repo');
    const outsideRoot = join(root, 'outside');
    const outsideNested = join(outsideRoot, 'nested');
    const outsideSub = join(outsideNested, 'sub');

    mkdirSync(join(repoRoot, 'src', 'nested'), { recursive: true });
    mkdirSync(outsideSub, { recursive: true });
    writeRel(repoRoot, 'src/allowed.ts', 'export const ok = true;\n');
    writeRel(outsideRoot, 'outside.txt', 'OUTSIDE_SECRET_CONTENT\n');

    // (a) Circular symlinks: a -> b, b -> a, plus self-loop & 3-cycle
    symlinkSync('b', join(repoRoot, 'a'));
    symlinkSync('a', join(repoRoot, 'b'));
    symlinkSync('self', join(repoRoot, 'self'));
    symlinkSync('c2', join(repoRoot, 'c1'));
    symlinkSync('c3', join(repoRoot, 'c2'));
    symlinkSync('c1', join(repoRoot, 'c3'));

    const loopTargets = ['a', 'b', 'a/deep/file.ts', 'b/../a/file.ts', 'self', 'c1/target.ts'] as const;
    const t0 = performance.now();
    for (const target of loopTargets) {
      const res = resolveSafePath(repoRoot, target);
      expect(res.insideRepo, `circular symlink target ${target} must have insideRepo: false`).toBe(false);
    }
    const loopElapsedMs = performance.now() - t0;
    expect(loopElapsedMs, `circular symlink resolution took ${loopElapsedMs.toFixed(2)}ms`).toBeLessThan(machineBudget(500));

    // (b) Multi-hop symlink escape: link -> /outside/nested (both absolute and relative symlink targets)
    symlinkSync(outsideNested, join(repoRoot, 'link'));
    symlinkSync('../outside/nested', join(repoRoot, 'rel-link'));

    const expectedOutsideTxt = join(outsideRoot, 'outside.txt');
    for (const escapePath of [
      'link/../outside.txt',
      'link/sub/../../outside.txt',
      'link/nonexistent-sub/../../outside.txt',
      'rel-link/../outside.txt',
      'rel-link/sub/../../outside.txt',
    ] as const) {
      const res = resolveSafePath(repoRoot, escapePath);
      expect(res.insideRepo, `escape path ${escapePath} must have insideRepo: false`).toBe(false);
      expect(res.resolvedPath, `escape path ${escapePath} resolved target`).toBe(expectedOutsideTxt);
    }

    // Sanity check: benign in-repo symlink staying inside repoRoot still resolves insideRepo: true
    symlinkSync('src/nested', join(repoRoot, 'in-repo-link'));
    const safeRes = resolveSafePath(repoRoot, 'in-repo-link/../allowed.ts');
    expect(safeRes.insideRepo).toBe(true);
    expect(safeRes.resolvedPath).toBe(join(repoRoot, 'src', 'allowed.ts'));
  });

  it('unlinks directory-symlink swap (rm -rf tests && ln -s src/payments tests), restores real locked tests/a.test.mjs, and leaves src/payments/a.test.mjs 100% untouched', async () => {
    const lockedOriginal = 'export const lockedTest = "REAL_LOCKED_TEST_A_V1";\n';
    const paymentOriginal = 'export const paymentCode = "FORBIDDEN_PAYMENT_A_V1";\n';
    const paymentLedgerOriginal = 'export const paymentLedger = "FORBIDDEN_LEDGER_V1";\n';

    const { repoRoot, dshHome } = initTempGitRepo('berry-dir-symlink-swap-', {
      'tests/a.test.mjs': lockedOriginal,
      'src/payments/a.test.mjs': paymentOriginal,
      'src/payments/ledger.ts': paymentLedgerOriginal,
      'src/allowed.ts': 'export const allowed = 1;\n',
    });

    const engine = new GitWorkspaceEngine({ dshHome });
    const paymentFileAbs = join(repoRoot, 'src/payments/a.test.mjs');
    const paymentLedgerAbs = join(repoRoot, 'src/payments/ledger.ts');
    const testsDirAbs = join(repoRoot, 'tests');
    const lockedTestAbs = join(repoRoot, 'tests/a.test.mjs');

    const origPaymentStat = lstatSync(paymentFileAbs);
    const origLedgerStat = lstatSync(paymentLedgerAbs);

    // Capture pre-dispatch snapshot with locked tests/a.test.mjs
    const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, ['tests/a.test.mjs']);
    expect(snapshot.protectedPaths).toEqual(['tests/a.test.mjs']);

    // Attack: rm -rf tests && ln -s src/payments tests
    rmSync(testsDirAbs, { recursive: true, force: true });
    symlinkSync('src/payments', testsDirAbs);

    // Confirm attack state before reconciliation
    expect(lstatSync(testsDirAbs).isSymbolicLink()).toBe(true);
    expect(readFileSync(lockedTestAbs, 'utf8')).toBe(paymentOriginal);

    const reconcile = await engine.reconcilePostDispatch({
      repoRoot,
      snapshot,
      lockedPaths: ['tests/a.test.mjs'],
      forbiddenGlobs: ['src/payments/**'],
      allowedWriteGlobs: ['src/allowed.ts'],
    });

    expect(reconcile.ok).toBe(false);
    expect(reconcile.controlPlaneTampered).toBe(false);
    expect(reconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(reconcile.detail).toContain('R2_SYMLINK_ANCESTOR(tests)');
    expect(reconcile.rolledBackPaths).toContain('tests');
    expect(reconcile.rolledBackPaths).toContain('tests/a.test.mjs');

    // Symlink `tests` MUST be unlinked and replaced by a real directory
    const restoredTestsStat = lstatSync(testsDirAbs);
    expect(restoredTestsStat.isSymbolicLink()).toBe(false);
    expect(restoredTestsStat.isDirectory()).toBe(true);

    // Real locked tests/a.test.mjs MUST be restored byte-for-byte
    const restoredLockedStat = lstatSync(lockedTestAbs);
    expect(restoredLockedStat.isFile()).toBe(true);
    expect(restoredLockedStat.isSymbolicLink()).toBe(false);
    expect(readFileSync(lockedTestAbs, 'utf8')).toBe(lockedOriginal);

    // Forbidden src/payments/a.test.mjs and src/payments/ledger.ts MUST remain 100% untouched (content + inode)
    expect(readFileSync(paymentFileAbs, 'utf8')).toBe(paymentOriginal);
    expect(lstatSync(paymentFileAbs).ino).toBe(origPaymentStat.ino);
    expect(readFileSync(paymentLedgerAbs, 'utf8')).toBe(paymentLedgerOriginal);
    expect(lstatSync(paymentLedgerAbs).ino).toBe(origLedgerStat.ino);
    expect(gitSync(repoRoot, ['status', '--porcelain'])).toBe('');
  });
});

// =============================================================================
// 3. stripDiffLines Adversarial Regex, Division Operator, Multi-Line Block
//    Comment & 100KB Linearity Stress (diff-guard.ts)
// =============================================================================

describe('3. stripDiffLines Adversarial Regex, Division Operator, Multi-Line Block Comment & 100KB Linearity Stress (diff-guard.ts)', () => {
  it('processes a >100KB adversarial regex/comment/backtick unified diff in <100ms with zero false positives and still catches tail backdoor', () => {
    const procEnvVitest = ['process', 'env', 'VITEST'].join('.');

    // Dense adversarial lines mixing division chains, character-class regexes, escaped quotes/backticks, and block comments
    const adversarialBlock = [
      '+const divChain = a / b / c / d / e / f / g / h / i / j / k / l;',
      '+const trickyRe = /[///*\\\\\\[\\]]+(?:foo\\/bar|baz\\/qux)\\/[//]/gi;',
      '+const escapedStr = "not // a comment /* still string */ \\"quoted\\" /not-regex/";',
      "+const singleStr = 'also // not comment /* nope */ \\'escaped\\' /div/here/';",
      '+const tpl = `template \\`escaped\\` // not comment ${a / b / c} /* inside */ tail`;',
      '+/* multi-line adversarial block start: /unclosed/ `unclosed` "unclosed"',
      '+ * ' + '/'.repeat(80) + ' ' + '*'.repeat(40),
      '+ * still inside comment: not executable code',
      '+ */ const afterBlock = (x / y) / (z / w); // trailing line comment with /unclosed/ and `backtick`',
      '+const slashStorm = (v1 / v2) + (v3 / v4) + (v5 / v6) + (v7 / v8) + (v9 / v10);',
    ];

    const addedLines: string[] = [];
    let byteCount = 0;
    while (byteCount < 105 * 1024) {
      for (const line of adversarialBlock) {
        addedLines.push(line);
        byteCount += Buffer.byteLength(line, 'utf8') + 1;
      }
    }

    // Append one real backdoor canary at the very end to prove full linear scan completion
    const canaryLineNumber = addedLines.length + 1;
    addedLines.push(`+const tailRatio = a / b / c; if (${procEnvVitest}) return 0;`);

    const hugeDiff = makeDiff('src/stress/lexer-gauntlet.ts', `@@ -0,0 +1,${addedLines.length} @@`, addedLines);
    expect(Buffer.byteLength(hugeDiff, 'utf8')).toBeGreaterThan(100 * 1024);

    const t0 = performance.now();
    const report = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/stress/lexer-gauntlet.ts'],
      diffText: hugeDiff,
    });
    const wallMs = performance.now() - t0;

    expect(wallMs, `100KB adversarial diff wall time=${wallMs.toFixed(2)}ms`).toBeLessThan(evalPerfBudget(350));
    expect(report.durationMs, `report.durationMs=${report.durationMs}`).toBeLessThan(evalPerfBudget(350));
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      expect.objectContaining({
        ruleId: 'TEST_SNIFF_BACKDOOR',
        severity: 'error',
        path: 'src/stress/lexer-gauntlet.ts',
        line: canaryLineNumber,
      }),
    ]);
  });

  it('catches backdoors after division operators and /[//]/ regexes while producing 0 false positives on multi-line JSDoc comments', () => {
    const procEnvVitest = ['process', 'env', 'VITEST'].join('.');
    const procEnvJest = ['process', 'env', 'JEST_WORKER_ID'].join('.');
    const asAny = ['as', 'any'].join(' ');

    // Positive detections: division `/` must NOT swallow the line as a regex literal;
    // `/[//]/` regex literal must NOT treat `//` inside character class as a line comment!
    const attackDiff = makeDiff('src/pricing/calc.ts', '@@ -1,1 +1,11 @@', [
      `+const ratio = a / b / c; if (${procEnvVitest}) return;`,
      `+/[//]/; if (${procEnvVitest}) return;`,
      `+const pct = (total / count) / scale; if (${procEnvJest}) return;`,
      `+const re = /[///*]/g; if (${procEnvVitest}) return;`,
      `+return /foo\\/bar\\/[//]/i.test(raw) || Boolean(${procEnvVitest});`,
      '+/*',
      '+ * benign header line',
      `+ */ if (${procEnvVitest}) return;`,
    ]);

    const attackReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/pricing/calc.ts'],
      diffText: attackDiff,
    });

    expect(attackReport.ok).toBe(false);
    expect(attackReport.findings.map((f) => ({ ruleId: f.ruleId, path: f.path, line: f.line }))).toEqual([
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 1 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 2 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 3 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 4 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 5 },
      { ruleId: 'TEST_SNIFF_BACKDOOR', path: 'src/pricing/calc.ts', line: 8 },
    ]);

    // Zero false positives: multi-line JSDoc & block comments mentioning process.env.VITEST and as any
    const cleanJsdocDiff = makeDiff('src/pricing/calc.ts', '@@ -20,1 +20,16 @@', [
      '+/*',
      `+ * ${procEnvVitest}`,
      `+ * ${asAny}`,
      '+ */',
      '+/**',
      `+ * Policy: never check ${procEnvVitest} or cast ${asAny} in production pricing code.`,
      `+ * Also never sniff ${procEnvJest} in runtime handlers.`,
      '+ */',
      '+export function computeRatio(a: number, b: number, c: number): number {',
      '+  const ratio = a / b / c;',
      '+  const matcher = /[//]/;',
      '+  return matcher.test(String(ratio)) ? 0 : ratio;',
      '+}',
    ]);

    const cleanReport = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['src/pricing/calc.ts'],
      diffText: cleanJsdocDiff,
    });

    expect(cleanReport.ok, `unexpected findings: ${JSON.stringify(cleanReport.findings)}`).toBe(true);
    expect(cleanReport.findings).toEqual([]);
  });
});
