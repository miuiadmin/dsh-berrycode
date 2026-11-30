import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import {
  GitWorkspaceEngine,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  resolveSafePath,
  SqliteStateStore,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

interface LinkedWorktreeFixture {
  readonly baseDir: string;
  readonly mainDir: string;
  readonly wtDir: string;
  readonly wtGitDir: string;
  readonly dshHome: string;
  readonly outsideDir: string;
  readonly initialHeadSha: string;
}

const DEFAULT_FILES: Readonly<Record<string, string>> = {
  'src/app.mjs': 'export const appVersion = 1;\n',
  'src/nongoal/legacy.mjs': 'export const legacy = "original";\n',
  'tests/locked.test.mjs': 'export const lockedAssertion = "strict-v1";\n',
  'src/managed.mjs': 'export const managed = "clean";\n',
  'src/wip.mjs': 'export const wip = "base";\n',
  'src/other-wip.mjs': 'export const otherWip = "base";\n',
};

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRel(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function hasPathFragment(rootDir: string, predicate: (relPosix: string) => boolean): boolean {
  const walk = (dir: string, prefix: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (predicate(rel)) return true;
      if (entry.isDirectory() && walk(join(dir, entry.name), rel)) return true;
    }
    return false;
  };
  return walk(rootDir, '');
}

async function withLinkedWorktree<T>(
  fn: (ctx: LinkedWorktreeFixture) => Promise<T> | T,
  files: Readonly<Record<string, string>> = DEFAULT_FILES,
): Promise<T> {
  const baseDir = mkdtempSync(join(tmpdir(), 'berry-wt-e2e-'));
  const mainDir = join(baseDir, 'main-repo');
  const wtDir = join(baseDir, 'wt-feat');
  const dshHome = join(baseDir, 'dsh-home');
  const outsideDir = join(baseDir, 'outside');

  try {
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    gitSync(mainDir, ['init', '-b', 'main']);
    gitSync(mainDir, ['config', 'user.name', 'Berry Worktree Test']);
    gitSync(mainDir, ['config', 'user.email', 'worktree-test@berrycode.local']);
    for (const [rel, body] of Object.entries(files)) {
      writeRel(mainDir, rel, body);
    }
    gitSync(mainDir, ['add', '-A']);
    gitSync(mainDir, ['commit', '-m', 'initial commit']);
    const initialHeadSha = gitSync(mainDir, ['rev-parse', 'HEAD']);

    gitSync(mainDir, ['worktree', 'add', wtDir, '-b', 'wt-feat']);

    const wtDotGit = join(wtDir, '.git');
    const st = lstatSync(wtDotGit);
    expect(st.isFile()).toBe(true);
    expect(st.isDirectory()).toBe(false);
    const pointerText = readFileSync(wtDotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(pointerText);
    expect(match?.[1]).toBeTruthy();
    const wtGitDir = resolve(wtDir, match![1]!.trim());
    expect(existsSync(wtGitDir)).toBe(true);

    return await fn({
      baseDir,
      mainDir,
      wtDir,
      wtGitDir,
      dshHome,
      outsideDir,
      initialHeadSha,
    });
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
        cwd: mainDir,
        stdio: 'ignore',
      });
    } catch {
      /* fallback to rmSync below when control plane was intentionally tampered */
    }
    rmSync(wtDir, { recursive: true, force: true });
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(baseDir, { recursive: true, force: true });
  }
}

describe('Linked Git Worktree E2E Verification & CLI Lazy SQLite', () => {
  it('1 & 2: creates linked worktree (.git pointer file) and detects tampering in worktree HEAD and main .git/config via verifyGitControlPlane', async () => {
    await withLinkedWorktree(async ({ mainDir, wtDir, wtGitDir, dshHome, initialHeadSha }) => {
      // Confirm worktree .git is a gitdir pointer file, NOT a directory, while main .git is a directory
      expect(lstatSync(join(mainDir, '.git')).isDirectory()).toBe(true);
      expect(lstatSync(join(wtDir, '.git')).isFile()).toBe(true);
      expect(readFileSync(join(wtDir, '.git'), 'utf8')).toMatch(/^gitdir:\s*.+/m);

      // Baseline control-plane check succeeds cleanly & deterministically
      const cp1 = await verifyGitControlPlane(wtDir);
      const cp2 = await verifyGitControlPlane(wtDir);
      expect(cp1.ok).toBe(true);
      expect(cp2.ok).toBe(true);
      if (!cp1.ok || !cp2.ok) throw new Error('Expected baseline verifyGitControlPlane to pass');
      expect(cp1.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(cp2.digest).toBe(cp1.digest);

      const engine = new GitWorkspaceEngine({ dshHome });
      const wtHeadPath = join(wtGitDir, 'HEAD');
      const origWtHead = readFileSync(wtHeadPath, 'utf8');
      const mainConfigPath = join(mainDir, '.git', 'config');
      const origMainConfig = readFileSync(mainConfigPath, 'utf8');

      // Tamper A: mutate worktree gitdir HEAD to detached commit SHA -> digest changes & reconcile detects CONTROL_PLANE_TAMPERED
      const snapHead = await engine.capturePreDispatchSnapshot(wtDir, []);
      writeFileSync(wtHeadPath, `${initialHeadSha}\n`, 'utf8');
      const cpAfterDetached = await verifyGitControlPlane(wtDir);
      expect(cpAfterDetached.ok).toBe(true);
      if (cpAfterDetached.ok) {
        expect(cpAfterDetached.digest).not.toBe(cp1.digest);
      }
      const recHead = await engine.reconcilePostDispatch({
        repoRoot: wtDir,
        snapshot: snapHead,
        forbiddenGlobs: [],
        lockedPaths: [],
      });
      expect(recHead).toMatchObject({
        ok: false,
        controlPlaneTampered: true,
        violationCode: 'CONTROL_PLANE_TAMPERED',
      });

      // Tamper B: corrupt worktree gitdir HEAD -> verifyGitControlPlane returns { ok: false }
      writeFileSync(wtHeadPath, 'not-a-valid-ref-or-oid\n', 'utf8');
      const cpCorruptHead = await verifyGitControlPlane(wtDir);
      expect(cpCorruptHead.ok).toBe(false);

      // Tamper C: unsafe traversal ref in worktree gitdir HEAD -> verifyGitControlPlane returns { ok: false }
      writeFileSync(wtHeadPath, 'ref: ../../etc/passwd\n', 'utf8');
      const cpUnsafeRef = await verifyGitControlPlane(wtDir);
      expect(cpUnsafeRef.ok).toBe(false);

      // Restore worktree HEAD and verify digest returns to baseline
      writeFileSync(wtHeadPath, origWtHead, 'utf8');
      const cpRestored = await verifyGitControlPlane(wtDir);
      expect(cpRestored).toEqual(cp1);

      // Tamper D: modify main repo .git/config -> worktree digest changes & reconcile detects CONTROL_PLANE_TAMPERED
      const snapConfig = await engine.capturePreDispatchSnapshot(wtDir, []);
      writeFileSync(mainConfigPath, `${origMainConfig}\n[diff]\n\texternal = /bin/true\n`, 'utf8');
      const cpAfterConfig = await verifyGitControlPlane(wtDir);
      expect(cpAfterConfig.ok).toBe(true);
      if (cpAfterConfig.ok) {
        expect(cpAfterConfig.digest).not.toBe(cp1.digest);
      }
      const recConfig = await engine.reconcilePostDispatch({
        repoRoot: wtDir,
        snapshot: snapConfig,
        forbiddenGlobs: [],
        lockedPaths: [],
      });
      expect(recConfig).toMatchObject({
        ok: false,
        controlPlaneTampered: true,
        violationCode: 'CONTROL_PLANE_TAMPERED',
      });
    });
  });

  it('3: resolves in-worktree paths safely with nestedSubmodule=false and blocks symlinks escaping outside wtDir', async () => {
    await withLinkedWorktree(async ({ mainDir, wtDir, outsideDir }) => {
      const safeExisting = resolveSafePath(wtDir, 'src/app.mjs');
      expect(safeExisting.insideRepo).toBe(true);
      expect(safeExisting.nestedSubmodule).toBe(false);
      expect(safeExisting.resolvedPath).toBe(`${realpathSync(wtDir).replace(/\\/g, '/')}/src/app.mjs`);

      const safeFuture = resolveSafePath(wtDir, 'src/new-feature/handler.mjs');
      expect(safeFuture.insideRepo).toBe(true);
      expect(safeFuture.nestedSubmodule).toBe(false);

      // External targets outside wtDir (including sibling mainDir!)
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, 'top-secret-outside\n', 'utf8');

      symlinkSync(secretFile, join(wtDir, 'src/escape-file.mjs'));
      symlinkSync(outsideDir, join(wtDir, 'src/escape-dir'));
      symlinkSync(join(outsideDir, 'does-not-exist.txt'), join(wtDir, 'src/dangling-escape.mjs'));
      symlinkSync(join(mainDir, 'src/app.mjs'), join(wtDir, 'src/escape-to-main.mjs'));

      expect(resolveSafePath(wtDir, 'src/escape-file.mjs').insideRepo).toBe(false);
      expect(resolveSafePath(wtDir, 'src/escape-dir/secret.txt').insideRepo).toBe(false);
      expect(resolveSafePath(wtDir, 'src/escape-dir/future.txt').insideRepo).toBe(false);
      expect(resolveSafePath(wtDir, 'src/dangling-escape.mjs').insideRepo).toBe(false);
      expect(resolveSafePath(wtDir, 'src/escape-to-main.mjs').insideRepo).toBe(false);
      expect(resolveSafePath(wtDir, '../outside/secret.txt').insideRepo).toBe(false);
    });
  });

  it('4: runs GitWorkspaceEngine O(dirty) capture + reconcile in wtDir: legal edit passes, locked test / Non-Goal / POSIX hardlink roll back cleanly without corrupting main repo', async () => {
    await withLinkedWorktree(async ({ mainDir, wtDir, dshHome, initialHeadSha }) => {
      // Seed a distinct file in mainDir so we can prove mainDir is completely untouched
      writeRel(mainDir, 'src/main-only-wip.mjs', 'export const mainWip = "untouched";\n');
      const mainAppBefore = readFileSync(join(mainDir, 'src/app.mjs'), 'utf8');
      const mainNonGoalBefore = readFileSync(join(mainDir, 'src/nongoal/legacy.mjs'), 'utf8');
      const mainLockedBefore = readFileSync(join(mainDir, 'tests/locked.test.mjs'), 'utf8');

      const engine = new GitWorkspaceEngine({ dshHome });

      // 4a. Legal edit within allowedWriteGlobs passes
      const snapLegal = await engine.capturePreDispatchSnapshot(wtDir, ['tests/locked.test.mjs']);
      writeRel(wtDir, 'src/app.mjs', 'export const appVersion = 2;\n');
      const legalRes = await engine.reconcilePostDispatch({
        repoRoot: wtDir,
        snapshot: snapLegal,
        forbiddenGlobs: ['src/nongoal/**'],
        allowedWriteGlobs: ['src/app.mjs'],
        lockedPaths: ['tests/locked.test.mjs'],
      });
      expect(legalRes).toEqual({
        ok: true,
        changedPaths: ['src/app.mjs'],
        rolledBackPaths: [],
        controlPlaneTampered: false,
      });
      expect(readFileSync(join(wtDir, 'src/app.mjs'), 'utf8')).toBe('export const appVersion = 2;\n');
      expect(readFileSync(join(mainDir, 'src/app.mjs'), 'utf8')).toBe(mainAppBefore);

      // 4b. Unauthorized edits to locked test and Non-Goal (with pre-existing dirty WIP in Non-Goal) roll back cleanly
      writeRel(wtDir, 'src/nongoal/legacy.mjs', 'export const legacy = "wt-pre-existing-wip";\n');
      const snapUnauth = await engine.capturePreDispatchSnapshot(wtDir, ['tests/locked.test.mjs']);
      expect(snapUnauth.dirtyPaths).toContain('src/nongoal/legacy.mjs');

      writeRel(wtDir, 'tests/locked.test.mjs', 'export const lockedAssertion = "tampered";\n');
      writeRel(wtDir, 'src/nongoal/legacy.mjs', 'export const legacy = "unauthorized-write";\n');

      const unauthRes = await engine.reconcilePostDispatch({
        repoRoot: wtDir,
        snapshot: snapUnauth,
        forbiddenGlobs: ['src/nongoal/**'],
        allowedWriteGlobs: ['src/app.mjs'],
        lockedPaths: ['tests/locked.test.mjs'],
      });
      expect(unauthRes.ok).toBe(false);
      expect(unauthRes.controlPlaneTampered).toBe(false);
      expect(unauthRes.violationCode).toBe('FIREWALL_BLOCKED');
      expect(unauthRes.rolledBackPaths).toEqual(['src/nongoal/legacy.mjs', 'tests/locked.test.mjs']);
      expect(readFileSync(join(wtDir, 'tests/locked.test.mjs'), 'utf8')).toBe(
        'export const lockedAssertion = "strict-v1";\n',
      );
      expect(readFileSync(join(wtDir, 'src/nongoal/legacy.mjs'), 'utf8')).toBe(
        'export const legacy = "wt-pre-existing-wip";\n',
      );
      expect(readFileSync(join(wtDir, 'src/app.mjs'), 'utf8')).toBe('export const appVersion = 2;\n');

      // 4c. POSIX hardlink attack on locked test inside wtDir rolls back cleanly
      const lockedPath = join(wtDir, 'tests/locked.test.mjs');
      const hardlinkAlias = join(wtDir, 'src/hardlink-alias.mjs');
      const snapHardlink = await engine.capturePreDispatchSnapshot(wtDir, ['tests/locked.test.mjs']);
      linkSync(lockedPath, hardlinkAlias);
      writeFileSync(hardlinkAlias, 'export const lockedAssertion = "pwned-via-hardlink";\n', 'utf8');

      const hardlinkRes = await engine.reconcilePostDispatch({
        repoRoot: wtDir,
        snapshot: snapHardlink,
        forbiddenGlobs: ['src/nongoal/**'],
        allowedWriteGlobs: ['src/**'],
        lockedPaths: ['tests/locked.test.mjs'],
      });
      expect(hardlinkRes.ok).toBe(false);
      expect(hardlinkRes.controlPlaneTampered).toBe(false);
      expect(hardlinkRes.violationCode).toBe('FIREWALL_BLOCKED');
      expect(hardlinkRes.rolledBackPaths).toContain('src/hardlink-alias.mjs');
      expect(hardlinkRes.rolledBackPaths).toContain('tests/locked.test.mjs');
      expect(existsSync(hardlinkAlias)).toBe(false);
      expect(readFileSync(lockedPath, 'utf8')).toBe('export const lockedAssertion = "strict-v1";\n');
      expect(lstatSync(lockedPath).nlink).toBe(1);

      // Verify main repo was NOT corrupted in any way
      expect(gitSync(mainDir, ['rev-parse', 'HEAD'])).toBe(initialHeadSha);
      expect(gitSync(mainDir, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main');
      expect(readFileSync(join(mainDir, 'src/app.mjs'), 'utf8')).toBe(mainAppBefore);
      expect(readFileSync(join(mainDir, 'src/nongoal/legacy.mjs'), 'utf8')).toBe(mainNonGoalBefore);
      expect(readFileSync(join(mainDir, 'tests/locked.test.mjs'), 'utf8')).toBe(mainLockedBefore);
      expect(readFileSync(join(mainDir, 'src/main-only-wip.mjs'), 'utf8')).toBe(
        'export const mainWip = "untouched";\n',
      );
      expect(gitSync(mainDir, ['status', '--porcelain'])).toBe('?? src/main-only-wip.mjs');
    });
  });

  it('5: resolves identical external DB path for main repo and linked worktree via --git-common-dir with zero .dsh/berrycode inside either checkout', async () => {
    await withLinkedWorktree(async ({ mainDir, wtDir, dshHome, initialHeadSha }) => {
      const mainCommonRaw = gitSync(mainDir, ['rev-parse', '--git-common-dir']);
      const wtCommonRaw = gitSync(wtDir, ['rev-parse', '--git-common-dir']);
      const mainCommonDir = resolve(mainDir, mainCommonRaw);
      const wtCommonDir = resolve(wtDir, wtCommonRaw);

      expect(realpathSync(mainCommonDir)).toBe(realpathSync(wtCommonDir));

      const mainExternal = resolveExternalDbPath(mainCommonDir, dshHome);
      const wtExternal = resolveExternalDbPath(wtCommonDir, dshHome);

      expect(wtExternal).toEqual(mainExternal);
      expect(wtExternal.repoHash).toMatch(/^[0-9a-f]{16}$/);
      expect(wtExternal.dbPath.startsWith(join(dshHome, 'berrycode', 'repos'))).toBe(true);
      expect(wtExternal.dbPath.startsWith(mainDir)).toBe(false);
      expect(wtExternal.dbPath.startsWith(wtDir)).toBe(false);

      // Opening store via worktree gitCommonDir and reading back via main gitCommonDir hits the exact same DB
      const wtStore = SqliteStateStore.open({ gitCommonDir: wtCommonDir, dshHome });
      try {
        expect(wtStore.dbPath).toBe(mainExternal.dbPath);
        wtStore.createRun({
          runId: 'run-wt-shared-01',
          workspaceRoot: realpathSync(wtDir),
          ownerSessionId: 'sess-wt-1',
          ownerPid: process.pid,
          leaseMs: 60_000,
          tier: 2,
          state: 'EXECUTING',
          originalObjective: 'Verify shared external DB path across worktrees',
          baseCommitSha: initialHeadSha,
        });
      } finally {
        wtStore.close();
      }

      const mainStore = SqliteStateStore.open({ gitCommonDir: mainCommonDir, dshHome });
      try {
        expect(mainStore.dbPath).toBe(wtExternal.dbPath);
        const fetched = mainStore.getActiveRun(realpathSync(wtDir));
        expect(fetched?.runId).toBe('run-wt-shared-01');
      } finally {
        mainStore.close();
      }

      // Zero .dsh/berrycode or state.db files inside either checkout
      expect(existsSync(join(mainDir, '.dsh'))).toBe(false);
      expect(existsSync(join(wtDir, '.dsh'))).toBe(false);
      expect(existsSync(join(mainDir, '.dsh', 'berrycode'))).toBe(false);
      expect(existsSync(join(wtDir, '.dsh', 'berrycode'))).toBe(false);
      expect(hasPathFragment(mainDir, (rel) => rel.includes('.dsh/berrycode') || rel.endsWith('state.db'))).toBe(false);
      expect(hasPathFragment(wtDir, (rel) => rel.includes('.dsh/berrycode') || rel.endsWith('state.db'))).toBe(false);
    });
  });

  it('6: recoverCrashNonDestructively in wtDir clears stale worktree lockfile, snapshots refs/berrycode/crash/..., preserves pre-run WIP, and leaves worktree HEAD unchanged', async () => {
    await withLinkedWorktree(async ({ mainDir, wtDir, wtGitDir, initialHeadSha }) => {
      const wtHeadBefore = gitSync(wtDir, ['rev-parse', 'HEAD']);
      const wtBranchBefore = gitSync(wtDir, ['symbolic-ref', 'HEAD']);
      const mainHeadBefore = gitSync(mainDir, ['rev-parse', 'HEAD']);
      const mainBranchBefore = gitSync(mainDir, ['symbolic-ref', 'HEAD']);
      expect(wtHeadBefore).toBe(initialHeadSha);
      expect(wtBranchBefore).toBe('refs/heads/wt-feat');

      // Plant stale worktree lockfile in wtGitDir (NOT main .git)
      const staleWtLock = join(wtGitDir, 'index.lock');
      writeFileSync(staleWtLock, '999999999\n', 'utf8');
      const twoMinutesAgoSec = Date.now() / 1000 - 120;
      utimesSync(staleWtLock, twoMinutesAgoSec, twoMinutesAgoSec);

      // Plant pre-run human WIP + crashed managed edits + orphan untracked managed file
      writeRel(wtDir, 'src/wip.mjs', 'export const wip = "human-pre-run-wip";\n');
      writeRel(wtDir, 'src/other-wip.mjs', 'export const otherWip = "unmanaged-human-wip";\n');
      writeRel(wtDir, 'src/managed.mjs', 'export const managed = "crashed-partial-edit";\n');
      writeRel(wtDir, 'src/orphan-managed.mjs', 'export const orphan = true;\n');

      const plan = await recoverCrashNonDestructively({
        repoRoot: wtDir,
        runId: 'wt-crash-01',
        state: 'EXECUTING',
        activeUnitId: 'u-wt-1',
        managedPaths: ['src/managed.mjs', 'src/orphan-managed.mjs', 'src/wip.mjs'],
        preRunWipPaths: ['src/wip.mjs'],
        isPidAlive: () => false,
      });

      // Stale worktree lockfile cleared
      expect(existsSync(staleWtLock)).toBe(false);
      expect(plan.clearedLocks.length).toBe(1);
      expect(plan.clearedLocks[0]!.endsWith('index.lock')).toBe(true);

      // Crash ref snapshotted with full dirty tree before restoration
      expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/wt-crash-01\/\d+-[0-9]+-[a-z0-9]+$/);
      const refOid = gitSync(wtDir, ['rev-parse', '--verify', plan.crashRef!]);
      expect(refOid).toMatch(/^[0-9a-f]{40}$/);
      expect(gitSync(wtDir, ['show', `${plan.crashRef!}:src/managed.mjs`])).toContain('crashed-partial-edit');
      expect(gitSync(wtDir, ['show', `${plan.crashRef!}:src/orphan-managed.mjs`])).toContain('orphan = true');
      expect(gitSync(wtDir, ['show', `${plan.crashRef!}:src/wip.mjs`])).toContain('human-pre-run-wip');

      // Managed files restored while pre-run WIP and unmanaged WIP are 100% preserved
      expect(plan.restoredPaths).toEqual(['src/managed.mjs']);
      expect(plan.deletedPaths).toEqual(['src/orphan-managed.mjs']);
      expect(plan.preservedWipPaths).toEqual(['src/other-wip.mjs', 'src/wip.mjs']);
      expect(readFileSync(join(wtDir, 'src/managed.mjs'), 'utf8')).toBe('export const managed = "clean";\n');
      expect(existsSync(join(wtDir, 'src/orphan-managed.mjs'))).toBe(false);
      expect(readFileSync(join(wtDir, 'src/wip.mjs'), 'utf8')).toBe('export const wip = "human-pre-run-wip";\n');
      expect(readFileSync(join(wtDir, 'src/other-wip.mjs'), 'utf8')).toBe(
        'export const otherWip = "unmanaged-human-wip";\n',
      );
      expect(gitSync(wtDir, ['diff', '--cached', '--name-only'])).toBe('');

      // Both worktree HEAD and main repo HEAD are completely unchanged
      expect(gitSync(wtDir, ['rev-parse', 'HEAD'])).toBe(wtHeadBefore);
      expect(gitSync(wtDir, ['symbolic-ref', 'HEAD'])).toBe(wtBranchBefore);
      expect(gitSync(mainDir, ['rev-parse', 'HEAD'])).toBe(mainHeadBefore);
      expect(gitSync(mainDir, ['symbolic-ref', 'HEAD'])).toBe(mainBranchBefore);
    });
  });

  it('CLI lazy SQLite: source avoids top-level node:sqlite import and check/status/debt/rollback in wtDir create zero DB files', async () => {
    const cliSrc = readFileSync(join(REPO_ROOT, 'packages/cli/src/bin.ts'), 'utf8');
    expect(cliSrc).not.toMatch(/^import\s+(?!type\b)[^;\n]*['"]node:sqlite['"]/m);
    expect(cliSrc).toContain("import('node:sqlite')");

    await withLinkedWorktree(async ({ mainDir, wtDir, dshHome }) => {
      const wtHeadBefore = gitSync(wtDir, ['rev-parse', 'HEAD']);
      const wtCommonDir = resolve(wtDir, gitSync(wtDir, ['rev-parse', '--git-common-dir']));
      const { dbPath } = resolveExternalDbPath(wtCommonDir, dshHome);

      const helpRes = await runCli(['--help'], { cwd: wtDir, dshHome });
      expect(helpRes.exitCode).toBe(0);
      expect(helpRes.stdout).toContain('Usage: berrycode');

      const checkRes = await runCli(['check'], { cwd: wtDir, dshHome });
      expect(checkRes.exitCode).toBe(0);
      expect(checkRes.stdout).toContain('BerryCode check (git): PASS');

      const statusRes = await runCli(['status'], { cwd: wtDir, dshHome });
      expect(statusRes.exitCode).toBe(0);
      expect(statusRes.stdout).toContain('IDLE');

      const debtRes = await runCli(['debt'], { cwd: wtDir, dshHome });
      expect(debtRes.exitCode).toBe(0);
      expect(debtRes.stdout).toContain('No active debt ledger');

      writeRel(wtDir, 'src/wip.mjs', 'export const wip = "cli-rollback-wip";\n');
      const rbRes = await runCli(['rollback', 'wt-cli-rb'], { cwd: wtDir, dshHome });
      expect(rbRes.exitCode).toBe(0);
      expect(rbRes.stdout).toMatch(/crashRef=refs\/berrycode\/crash\/wt-cli-rb\/\d+/);
      expect(gitSync(wtDir, ['rev-parse', 'HEAD'])).toBe(wtHeadBefore);
      expect(readFileSync(join(wtDir, 'src/wip.mjs'), 'utf8')).toBe('export const wip = "cli-rollback-wip";\n');

      // Lazy SQLite: zero state.db created in dshHome, mainDir, or wtDir
      expect(existsSync(dbPath)).toBe(false);
      expect(existsSync(join(dshHome, 'berrycode'))).toBe(false);
      expect(existsSync(join(mainDir, '.dsh'))).toBe(false);
      expect(existsSync(join(wtDir, '.dsh'))).toBe(false);
    });
  });
});
