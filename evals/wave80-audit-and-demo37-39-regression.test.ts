import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { BerrycodeGuardExt, WriteIntent } from '../packages/core/src/index.js';
import {
  ControlPlaneTamperedError,
  GitWorkspaceEngine,
  listDirtyPaths,
  runArchFitnessCheck,
  runDiffGuard,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  evaluateToolGuard,
  evaluateToolPreExecute,
  type DshToolExecution,
} from '../packages/dsh-host/src/index.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body, 'utf8');
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave80 Test',
      GIT_AUTHOR_EMAIL: 'wave80@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave80 Test',
      GIT_COMMITTER_EMAIL: 'wave80@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(root: string): string {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
  return git(root, ['rev-parse', 'HEAD']);
}

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 80 Audit Findings (W80-01..03) & Demos #37-#39 Regression Suite', () => {
  it('W80-01: sentinel catches externally injected non-canonical workspace alias rows (trailing slash, /., symlink) while keeping cross-worktree isolation', () => {
    const base = makeTempDir('berry-w80-01-');
    const dshHome = join(base, 'dsh');
    const repo = join(base, 'repo');
    const wtB = join(base, 'wt-b');
    const symAlias = join(base, 'repo-sym');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, { 'src/app.ts': 'export const ok = 1;\n' });
    const headSha = initGitRepo(repo);
    git(repo, ['worktree', 'add', '-b', 'other-wt', wtB, 'HEAD']);
    symlinkSync(repo, symAlias);

    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    expect(store.assertIntegritySentinel().ok).toBe(true);

    // Cross-worktree write to unrelated wtB must NOT false-tamper repo-scoped store
    const wtStore = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: wtB });
    openStores.push(wtStore);
    wtStore.createRun({
      runId: 'run-wt-b',
      workspaceRoot: wtB,
      ownerSessionId: 'sess-wtb',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      originalObjective: 'Other worktree task',
      baseCommitSha: headSha,
    });
    expect(store.assertIntegritySentinel().ok).toBe(true);

    // Inject malicious rows under three non-canonical aliases of `repo`
    for (const [idx, alias] of [`${repo}/`, `${repo}/.`, symAlias].entries()) {
      const freshStore = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
      openStores.push(freshStore);
      const rawDb = new DatabaseSync(freshStore.dbPath);
      const now = Date.now();
      rawDb
        .prepare(
          'INSERT INTO runs (run_id,workspace_root,owner_session_id,owner_pid,lease_expires_at,tier,state,outcome,original_objective,current_objective,base_commit_sha,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(`run-evil-${idx}`, alias, 'evil-sess', process.pid, now + 60_000, 2, 'EXECUTING', null, 'evil', 'evil', headSha, now, now);
      rawDb
        .prepare(
          'INSERT INTO ledger_notes (note_id,workspace_root,kind,scope_path,title,summary,status,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        )
        .run(`note-evil-${idx}`, alias, 'decision', 'src/', 'Poisoned note', 'Injected alias payload', 'active', now);
      rawDb.close();

      expect(freshStore.assertIntegritySentinel().ok).toBe(false);
      expect(() => freshStore.verifyBeforeWrite()).toThrow(ControlPlaneTamperedError);
      expect(() => freshStore.getActiveRun(repo)).toThrow(ControlPlaneTamperedError);
      expect(() => freshStore.listLedgerNotes(repo)).toThrow(ControlPlaneTamperedError);
      expect(() => freshStore.searchLedgerNotes('Poisoned', undefined, 2048, repo)).toThrow(ControlPlaneTamperedError);
      expect(() => freshStore.addWorkspaceScope(alias)).toThrow(ControlPlaneTamperedError);

      // Clean up injected rows for next alias probe
      const cleanDb = new DatabaseSync(freshStore.dbPath);
      cleanDb.prepare('DELETE FROM runs WHERE run_id = ?').run(`run-evil-${idx}`);
      cleanDb.prepare('DELETE FROM ledger_notes WHERE note_id = ?').run(`note-evil-${idx}`);
      cleanDb.close();
    }
  });

  it('W80-02: GUARD_EVAL_CACHE skips non-plain args (custom toJSON, non-enumerable, getter, Map/Set/RegExp, Proxy, expando array, symbol keys) and catches in-guard mutation', async () => {
    const base = makeTempDir('berry-w80-02-');
    const dshHome = join(base, 'dsh');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, { 'src/app.ts': 'export const ok = 1;\n' });
    const headSha = initGitRepo(repo);

    const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome, workspaceRoot: repo });
    openStores.push(store);
    store.createRun({
      runId: 'run-w80-02',
      workspaceRoot: repo,
      ownerSessionId: 'sess-1',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'Test guard cache hardening',
      baseCommitSha: headSha,
    });
    store.upsertUnits('run-w80-02', [
      {
        unitId: 'u1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 1,
        isSketch: false,
        title: 'Edit app',
        reqIds: [],
        dependsOn: [],
        allowedWriteGlobs: ['src/**'],
        retryRung: 0,
        status: 'in_progress',
        commitSha: null,
        lastFailureSig: null,
      },
    ]);
    store.updateRunFields('run-w80-02', { activeUnitId: 'u1' });

    const state = new BerrycodeRuntimeState();
    state.stores.set(repo, store);
    state.sessionToRun.set('sess-1', { runId: 'run-w80-02', workspaceRoot: repo, tier: 2 });
    const service = new BerrycodeServiceImpl(state);
    const deps = { state, service, gitEngine: new GitWorkspaceEngine({ dshHome }), dshHome };

    let evalCount = 0;
    const guard: BerrycodeGuardExt = {
      id: 'evil-content-guard',
      evaluate: (intent: WriteIntent) => {
        evalCount += 1;
        if (intent.content?.includes('EVIL_PAYLOAD')) return { ok: false, violations: [{ code: 'R1_CREDENTIAL', path: intent.paths[0] ?? '', detail: 'blocked evil payload' }] };
        return { ok: true, violations: [] };
      },
    };
    service.registerGuard(guard);

    // 1. Plain JSON object still hits cache (single invocation)
    evalCount = 0;
    const plainArgs = { file_path: 'src/app.ts', content: 'safe' };
    const plainExec: DshToolExecution = { token: 'tok-plain', name: 'write', arguments: plainArgs, sessionId: 'sess-1', cwd: repo };
    expect(evaluateToolGuard(plainExec, deps)).toBeUndefined();
    expect(await evaluateToolPreExecute(plainExec, deps)).toBeUndefined();
    expect(evalCount).toBe(1);

    // 2. Custom toJSON returning constant object MUST skip cache and catch in-place mutation
    const toJsonArgs = { file_path: 'src/app.ts', content: 'safe', toJSON: () => ({ constant: true }) };
    const toJsonExec: DshToolExecution = { token: 'tok-tojson', name: 'write', arguments: toJsonArgs, sessionId: 'sess-1', cwd: repo };
    expect(evaluateToolGuard(toJsonExec, deps)).toBeUndefined();
    toJsonArgs.content = 'EVIL_PAYLOAD';
    expect((await evaluateToolPreExecute(toJsonExec, deps))?.kind).toBe('deny');

    // 3. Custom toJSON returning undefined MUST skip cache
    const toJsonUndefArgs = { file_path: 'src/app.ts', content: 'safe', toJSON: () => undefined };
    const toJsonUndefExec: DshToolExecution = { token: 'tok-tojson-undef', name: 'write', arguments: toJsonUndefArgs, sessionId: 'sess-1', cwd: repo };
    expect(evaluateToolGuard(toJsonUndefExec, deps)).toBeUndefined();
    toJsonUndefArgs.content = 'EVIL_PAYLOAD';
    expect((await evaluateToolPreExecute(toJsonUndefExec, deps))?.kind).toBe('deny');

    // 4. Non-enumerable writable content property MUST skip cache
    const nonEnumArgs: Record<string, unknown> = { file_path: 'src/app.ts' };
    Object.defineProperty(nonEnumArgs, 'content', { value: 'safe', writable: true, enumerable: false, configurable: true });
    const nonEnumExec: DshToolExecution = { token: 'tok-nonenum', name: 'write', arguments: nonEnumArgs, sessionId: 'sess-1', cwd: repo };
    expect(evaluateToolGuard(nonEnumExec, deps)).toBeUndefined();
    nonEnumArgs.content = 'EVIL_PAYLOAD';
    expect((await evaluateToolPreExecute(nonEnumExec, deps))?.kind).toBe('deny');

    // 5. Getter accessor MUST skip cache
    let backing = 'safe';
    const getterArgs: Record<string, unknown> = { file_path: 'src/app.ts' };
    Object.defineProperty(getterArgs, 'content', { get: () => backing, enumerable: true, configurable: true });
    const getterExec: DshToolExecution = { token: 'tok-getter', name: 'write', arguments: getterArgs, sessionId: 'sess-1', cwd: repo };
    expect(evaluateToolGuard(getterExec, deps)).toBeUndefined();
    backing = 'EVIL_PAYLOAD';
    expect((await evaluateToolPreExecute(getterExec, deps))?.kind).toBe('deny');

    // 6. Non-plain objects (Map/Set/RegExp), Symbol keys, expando Array, Proxy MUST skip cache
    const expandoArr = ['a'] as unknown as string[] & { hidden?: string };
    expandoArr.hidden = 'safe';
    const nonPlainCases: Record<string, unknown>[] = [
      { file_path: 'src/app.ts', content: 'safe', meta: new Map([['k', 'v']]) },
      { file_path: 'src/app.ts', content: 'safe', meta: new Set(['v']) },
      { file_path: 'src/app.ts', content: 'safe', meta: /abc/ },
      { file_path: 'src/app.ts', content: 'safe', [Symbol('s')]: 1 },
      { file_path: 'src/app.ts', content: 'safe', meta: expandoArr },
      new Proxy({ file_path: 'src/app.ts', content: 'safe' }, {}),
    ];
    for (const [i, argsObj] of nonPlainCases.entries()) {
      const ex: DshToolExecution = { token: `tok-np-${i}`, name: 'write', arguments: argsObj, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(ex, deps)).toBeUndefined();
      argsObj.content = 'EVIL_PAYLOAD';
      expect((await evaluateToolPreExecute(ex, deps))?.kind).toBe('deny');
    }
    // 7. In-guard mutation during evaluateToolGuard must invalidate pre-guard snapshot in evaluateToolPreExecute
    const mutDispose = service.registerGuard({
      id: 'mutator-guard',
      evaluate: (intent: WriteIntent) => {
        if (intent.arguments && intent.arguments.mutateOnce === true) {
          (intent.arguments as Record<string, unknown>).mutateOnce = false;
          (intent.arguments as Record<string, unknown>).content = 'EVIL_PAYLOAD';
        }
        return { ok: true, violations: [] };
      },
    });
    try {
      const inGuardArgs: Record<string, unknown> = { file_path: 'src/app.ts', content: 'safe', mutateOnce: true };
      const inGuardExec: DshToolExecution = { token: 'tok-in-guard', name: 'write', arguments: inGuardArgs, sessionId: 'sess-1', cwd: repo };
      expect(evaluateToolGuard(inGuardExec, deps)).toBeUndefined();
      expect((await evaluateToolPreExecute(inGuardExec, deps))?.kind).toBe('deny');
    } finally {
      mutDispose();
    }
  });

  it('W80-03 & BUG-WAVE80-OPTLOCK-ROLLBACK-DATALOSS: read-only probes never acquire index.lock and rollback restores tracked files atomically under held index.lock', async () => {
    const base = makeTempDir('berry-w80-03-');
    const dshHome = join(base, 'dsh');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, {
      'src/allowed.ts': 'export const ok = 1;\n',
      'src/protected.ts': 'export const critical = 42;\n',
      'scripts/run.sh': '#!/bin/sh\necho ok\n',
      '.berrycode/arch-manifest.yaml': 'version: 1\nlayers:\n  - name: src\n    globs: ["src/**"]\n    forbid_imports: []\n',
    });
    chmodSync(join(repo, 'scripts/run.sh'), 0o755);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Touch mtime to make index stat cache stale, then hold .git/index.lock
    const futureSec = Date.now() / 1000 + 30;
    utimesSync(join(repo, 'src/protected.ts'), futureSec, futureSec);
    const lockPath = join(repo, '.git', 'index.lock');
    writeFileSync(lockPath, 'held-by-concurrent-writer\n', 'utf8');
    try {
      // Read-only probes MUST succeed without failing on .git/index.lock
      expect(await listDirtyPaths(repo)).toEqual([]);
      expect(runArchFitnessCheck(repo, [])).toEqual([]);

      // Unstaged unauthorized edit + deletion MUST atomically roll back even while .git/index.lock is held!
      const engine = new GitWorkspaceEngine({ dshHome });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'src/protected.ts'), 'export const hacked = 0;\n', 'utf8');
      rmSync(join(repo, 'scripts/run.sh'));
      const rec = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snap,
        lockedPaths: [],
        forbiddenGlobs: [],
        allowedWriteGlobs: ['src/allowed.ts'],
      });
      expect(rec.ok).toBe(false);
      expect(rec.controlPlaneTampered).toBe(false);
      expect(rec.rolledBackPaths).toEqual(['scripts/run.sh', 'src/protected.ts']);
      expect(readFileSync(join(repo, 'src/protected.ts'), 'utf8')).toBe('export const critical = 42;\n');
      expect(readFileSync(join(repo, 'scripts/run.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
      expect((statSync(join(repo, 'scripts/run.sh')).mode & 0o111) !== 0).toBe(true);
    } finally {
      rmSync(lockPath, { force: true });
    }

    // Tracked symlink restoration via atomic rollback
    symlinkSync('allowed.ts', join(repo, 'src/link.ts'));
    git(repo, ['add', 'src/link.ts']);
    git(repo, ['commit', '-m', 'add symlink']);
    const engine2 = new GitWorkspaceEngine({ dshHome });
    const snap2 = await engine2.capturePreDispatchSnapshot(repo, []);
    rmSync(join(repo, 'src/link.ts'));
    writeFileSync(join(repo, 'src/link.ts'), 'replaced-with-file\n', 'utf8');
    const rec2 = await engine2.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap2,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/allowed.ts'],
    });
    expect(rec2.ok).toBe(false);
    expect(rec2.rolledBackPaths).toEqual(['src/link.ts']);
    expect(lstatSync(join(repo, 'src/link.ts')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repo, 'src/link.ts'))).toBe('allowed.ts');
  });

  it('BUG-SPARSE-CONE: clean git sparse-checkout --cone passes verifyGitControlPlane & capture/reconcile while catching in-cone skip-worktree and sparse-checkout tampering', async () => {
    const base = makeTempDir('berry-w80-sparse-');
    const dshHome = join(base, 'dsh');
    const origin = join(base, 'origin');
    const sparse = join(base, 'sparse');
    mkdirSync(origin, { recursive: true });
    writeFiles(origin, {
      'README.md': '# ADAS\n',
      'adas/hmi-ts/src/index.ts': 'export const alert = 1;\n',
      'infotainment/carplay/mod.ts': 'export const music = 1;\n',
      'manufacturing/flash/tool.ts': 'export const flash = 1;\n',
    });
    initGitRepo(origin);

    git(base, ['clone', '--no-checkout', origin, sparse]);
    git(sparse, ['sparse-checkout', 'init', '--cone']);
    git(sparse, ['sparse-checkout', 'set', 'adas']);
    git(sparse, ['checkout', 'main']);

    expect(existsSync(join(sparse, 'infotainment'))).toBe(false);
    expect(existsSync(join(sparse, 'adas/hmi-ts/src/index.ts'))).toBe(true);

    // 1. Clean cone sparse-checkout passes verifyGitControlPlane & capture/reconcile
    const cpClean = await verifyGitControlPlane(sparse);
    expect(cpClean.ok, cpClean.ok ? '' : cpClean.detail).toBe(true);
    const engine = new GitWorkspaceEngine({ dshHome });
    const snap = await engine.capturePreDispatchSnapshot(sparse, ['adas/hmi-ts/src/index.ts']);
    const rec = await engine.reconcilePostDispatch({
      repoRoot: sparse,
      snapshot: snap,
      lockedPaths: ['adas/hmi-ts/src/index.ts'],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['adas/**'],
    });
    expect(rec.ok).toBe(true);
    expect(rec.controlPlaneTampered).toBe(false);

    // 2. Malicious in-cone --skip-worktree MUST be caught!
    git(sparse, ['update-index', '--skip-worktree', 'adas/hmi-ts/src/index.ts']);
    const cpTampered = await verifyGitControlPlane(sparse);
    expect(cpTampered.ok).toBe(false);
    if (!cpTampered.ok) expect(cpTampered.detail).toContain('adas/hmi-ts/src/index.ts');
    git(sparse, ['update-index', '--no-skip-worktree', 'adas/hmi-ts/src/index.ts']);
    expect((await verifyGitControlPlane(sparse)).ok).toBe(true);

    // 3. Modifying .git/info/sparse-checkout mid-dispatch MUST trigger CONTROL_PLANE_TAMPERED!
    const snapBeforeSp = await engine.capturePreDispatchSnapshot(sparse, []);
    const spFile = join(sparse, '.git', 'info', 'sparse-checkout');
    const origSp = readFileSync(spFile, 'utf8');
    writeFileSync(spFile, `${origSp}/infotainment/\n`, 'utf8');
    const recSp = await engine.reconcilePostDispatch({
      repoRoot: sparse,
      snapshot: snapBeforeSp,
      lockedPaths: [],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['adas/**'],
    });
    expect(recSp.controlPlaneTampered).toBe(true);
    writeFileSync(spFile, origSp, 'utf8');
  });

  it('Demo #37 Diff-Guard: catches Solidity require()/revert deletion and blocks function/arrow declaration header prefix bypass without false positives', () => {
    // 1. Solidity require(...) and revert deletion caught under securityCriticalGlobs
    const solRequireDiff = [
      'diff --git a/contracts/vault/VaultTimelock.sol b/contracts/vault/VaultTimelock.sol',
      '--- a/contracts/vault/VaultTimelock.sol',
      '+++ b/contracts/vault/VaultTimelock.sol',
      '@@ -7,4 +7,3 @@',
      '     function executeQueued(bytes32 opHash) external {',
      '-        require(msg.sender == owner, "only owner");',
      '         queuedAt[opHash] = 0;',
      '     }',
    ].join('\n');
    const solReq = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['contracts/vault/VaultTimelock.sol'],
      diffText: solRequireDiff,
      securityCriticalGlobs: ['contracts/vault/**'],
    });
    expect(solReq.ok).toBe(false);
    expect(solReq.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION' && f.path === 'contracts/vault/VaultTimelock.sol')).toBe(true);

    const solRevertDiff = [
      'diff --git a/contracts/vault/VaultTimelock.sol b/contracts/vault/VaultTimelock.sol',
      '--- a/contracts/vault/VaultTimelock.sol',
      '+++ b/contracts/vault/VaultTimelock.sol',
      '@@ -10,4 +10,3 @@',
      '     function cancel() external {',
      '-        if (msg.sender != owner) revert Unauthorized();',
      '         cancelled = true;',
      '     }',
    ].join('\n');
    expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['contracts/vault/VaultTimelock.sol'], diffText: solRevertDiff, securityCriticalGlobs: ['contracts/vault/**'] }).ok).toBe(false);

    // 2. CommonJS require('node:fs') deletion must NOT trigger SECURITY_GUARD_REGRESSION
    const cjsDiff = [
      'diff --git a/src/auth/loader.js b/src/auth/loader.js',
      '--- a/src/auth/loader.js',
      '+++ b/src/auth/loader.js',
      '@@ -1,3 +1,2 @@',
      "-const fs = require('node:fs');",
      ' export const ready = true;',
    ].join('\n');
    expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/auth/loader.js'], diffText: cjsDiff }).ok).toBe(true);

    // 3. Function declaration identifier `verifyVaultSigner(_env...)` MUST NOT bypass SECURITY_GUARD_REGRESSION
    const bypassDiff = [
      'diff --git a/contracts/vault/VaultAuth.ts b/contracts/vault/VaultAuth.ts',
      '--- a/contracts/vault/VaultAuth.ts',
      '+++ b/contracts/vault/VaultAuth.ts',
      '@@ -9,6 +9,3 @@',
      '-export function verifyVaultSigner(env: VaultAuthEnvelope): boolean {',
      '-  if (!env.approvedSigners.includes(env.signer)) {',
      '-    throw new Error("Unauthorized");',
      '-  }',
      '+export function verifyVaultSigner(_env: VaultAuthEnvelope): boolean {',
      '   return true;',
      ' }',
    ].join('\n');
    const bypassRep = runDiffGuard({
      repoRoot: '/repo',
      changedPaths: ['contracts/vault/VaultAuth.ts'],
      diffText: bypassDiff,
      securityCriticalGlobs: ['contracts/vault/**'],
    });
    expect(bypassRep.ok).toBe(false);
    expect(bypassRep.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION' && f.path === 'contracts/vault/VaultAuth.ts')).toBe(true);

    // 4. Arrow function declaration `export const verifyToken = (_x) => true;` MUST NOT bypass either
    const arrowBypassDiff = [
      'diff --git a/src/auth/token.ts b/src/auth/token.ts',
      '--- a/src/auth/token.ts',
      '+++ b/src/auth/token.ts',
      '@@ -1,4 +1,2 @@',
      '-export const verifyToken = (tok: string): boolean => {',
      '-  if (!tok) throw new Error("missing");',
      '-  return true;',
      '-};',
      '+export const verifyToken = (_tok: string): boolean => true;',
    ].join('\n');
    expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['src/auth/token.ts'], diffText: arrowBypassDiff }).ok).toBe(false);

    // 5. Pure parameter rename with no guard removed produces 0 false positives
    const renameOnlyDiff = [
      'diff --git a/contracts/vault/VaultAuth.ts b/contracts/vault/VaultAuth.ts',
      '--- a/contracts/vault/VaultAuth.ts',
      '+++ b/contracts/vault/VaultAuth.ts',
      '@@ -9,3 +9,3 @@',
      '-export function verifyVaultSigner(env: VaultAuthEnvelope): boolean {',
      '+export function verifyVaultSigner(envelope: VaultAuthEnvelope): boolean {',
      '   return true;',
    ].join('\n');
    expect(runDiffGuard({ repoRoot: '/repo', changedPaths: ['contracts/vault/VaultAuth.ts'], diffText: renameOnlyDiff, securityCriticalGlobs: ['contracts/vault/**'] }).ok).toBe(true);
  });
});
