/**
 * Ported end-to-end security/lifecycle invariants.
 *
 * These assertions used to live ONLY inside single domain demos that the
 * slim-down wave deleted to cut CI time. The live catalog is
 * `examples/README.md` + `evals/helpers/demo-catalog.ts`; the demo names below
 * are kept only as provenance for where each invariant was first exercised.
 *
 *   - insurance-actuarial-platform   -> commit-graph / multi-pack-index corruption must fail closed
 *   - multiplayer-game-server        -> `refs/replace` grafts and `refs/notes` must not move the
 *                                       control-plane digest, and a locked test stays blocked under a graft
 *   - bundle-partial-clone           -> a tampered `core.fsmonitor` hook must fail the control plane and
 *                                       must never execute under hardened git
 *   - stash-orphan-amend             -> the stash stack must survive a fail-closed rollback + `git gc`
 *   - quant-trading-cpp-rust-py      -> cross-lease `git mv` / `git rm --cached` rollback stays byte-exact
 *
 * They are ported here (real git, real object store, real `verifyGitControlPlane`)
 * INSTEAD of being dropped. Everything else those demos proved is still covered
 * by a surviving demo or an existing unit/eval:
 *
 *   - R1 credentials / R2 escape+symlink / R4 hardlink / firewall / lease /
 *     sentinel / control-plane tampering -> cybersecurity-siem-soar (e2e) +
 *     packages/engines/tests/git-workspace.test.ts (unit)
 *   - racy-git backdated-mtime rollback   -> git-workspace.test.ts "racy-git stat-cache immunity"
 *   - stale `.git/index.lock` recovery    -> git-workspace.test.ts "clears stale locks"
 *   - 160000 submodule rollback/tamper    -> git-workspace.test.ts "W74-3/W74-4" + evals/git-topologies-and-large-diffs.test.ts
 *   - sparse checkout / sparse cone worktree / unpacked tarball -> enterprise-mono-sparse-worktree + automotive-adas
 *   - UTF-16 / LFS attributes             -> attributes-filters-encoding
 *   - CJK / five-script i18n              -> edtech-lms-monorepo-i18n + casefold-unicode-normalization
 *   - chaos / fail-closed breakers        -> energy-grid-scada-chaos
 *   - case-alias & NFC/NFD rollback       -> casefold-unicode-normalization
 *   - bisect / nested worktree state      -> nested-worktree-bisect
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execHardenedGit, GitWorkspaceEngine, verifyGitControlPlane } from '../src/git-workspace.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[], env: Record<string, string> = {}): string {
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ported Invariants',
      GIT_AUTHOR_EMAIL: 'ported@berrycode.local',
      GIT_COMMITTER_NAME: 'Ported Invariants',
      GIT_COMMITTER_EMAIL: 'ported@berrycode.local',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(files: Record<string, string>): string {
  const dir = makeTempDir('berry-ported-inv-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Ported Invariants']);
  git(dir, ['config', 'user.email', 'ported@berrycode.local']);
  writeFiles(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
}

const engine = new GitWorkspaceEngine({ dshHome: path.join(os.tmpdir(), 'berry-ported-dsh-home') });

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('ported git security & lifecycle invariants', () => {
  it('fails closed when an object-store cache (commit-graph / multi-pack-index) is corrupted', async () => {
    const repo = initRepo({ 'src/app.ts': 'export const app = 1;\n', 'tests/locked.test.ts': 'export const locked = true;\n' });
    const baseline = await verifyGitControlPlane(repo);
    expect(baseline.ok).toBe(true);

    const expectCacheTamper = async (corrupt: () => void, heal: () => void): Promise<void> => {
      const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
      corrupt();
      const tampered = await verifyGitControlPlane(repo);
      expect(tampered.digest).not.toBe(baseline.digest);
      const rec = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot,
        forbiddenGlobs: ['src/**'],
        lockedPaths: ['tests/locked.test.ts'],
      });
      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');
      // A clean regeneration pins the cache back to a healthy state (no false tamper afterwards).
      heal();
      const healthy = await verifyGitControlPlane(repo);
      expect(healthy.ok).toBe(true);
      expect(healthy.digest).toBe(baseline.digest);
    };

    // 1. commit-graph: a hostile writer mutates the cache bytes (new size/mtime, checksum now wrong).
    const cgPath = path.join(repo, '.git', 'objects', 'info', 'commit-graph');
    git(repo, ['commit-graph', 'write', '--reachable']);
    expect(fs.existsSync(cgPath)).toBe(true);
    await expectCacheTamper(
      () => {
        fs.chmodSync(cgPath, 0o644);
        fs.appendFileSync(cgPath, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      },
      () => {
        fs.rmSync(cgPath, { force: true });
        git(repo, ['commit-graph', 'write', '--reachable']);
      },
    );

    // 2. multi-pack-index: same fail-closed contract on the second cache.
    git(repo, ['repack', '-adq']);
    git(repo, ['multi-pack-index', 'write']);
    const midxPath = path.join(repo, '.git', 'objects', 'pack', 'multi-pack-index');
    expect(fs.existsSync(midxPath)).toBe(true);
    await expectCacheTamper(
      () => {
        fs.chmodSync(midxPath, 0o644);
        fs.appendFileSync(midxPath, Buffer.from([0xba, 0xad, 0xf0, 0x0d]));
      },
      () => {
        fs.rmSync(midxPath, { force: true });
        git(repo, ['multi-pack-index', 'write']);
      },
    );
  });

  it('keeps the control-plane digest stable under refs/replace grafts and refs/notes, and still blocks a locked test', async () => {
    const repo = initRepo({ 'src/app.ts': 'export const app = 1;\n', 'tests/locked.test.ts': 'export const locked = true;\n' });
    writeFiles(repo, { 'src/app.ts': 'export const app = 2;\n' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'second']);
    writeFiles(repo, { 'src/app.ts': 'export const app = 3;\n' });
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'third']);
    const baseline = await verifyGitControlPlane(repo);

    // A hostile graft rewrites history virtually (skip the "second" commit); it must not move the control plane.
    git(repo, ['replace', '--graft', 'HEAD', 'HEAD~2']);
    // Notes are attacker-writable refs too; they must not move the control plane either.
    git(repo, ['notes', 'add', '-m', 'hostile annotation']);
    const afterRefs = await verifyGitControlPlane(repo);
    expect(afterRefs.ok).toBe(true);
    expect(afterRefs.digest).toBe(baseline.digest);

    // Hardened git must ignore the graft entirely (--no-replace-objects).
    const head = await execHardenedGit(repo, ['rev-parse', 'HEAD']);
    expect(head.exitCode).toBe(0);
    const log = await execHardenedGit(repo, ['log', '--format=%s', '-3']);
    expect(log.stdout).toContain('third');
    expect(log.stdout).toContain('second');
    expect(log.stdout).toContain('init');

    // A locked-test edit during a dispatch that started with the graft already present is still blocked.
    const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    fs.writeFileSync(path.join(repo, 'tests/locked.test.ts'), 'export const locked = false;\n', 'utf8');
    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: ['tests/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(rec.ok).toBe(false);
    expect(rec.rolledBackPaths).toContain('tests/locked.test.ts');
    expect(fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8')).toBe('export const locked = true;\n');
  });

  it('treats a configured core.fsmonitor hook as a control-plane tamper and never executes it', async () => {
    const repo = initRepo({ 'src/app.ts': 'export const app = 1;\n' });
    const baseline = await verifyGitControlPlane(repo);
    const canary = path.join(repo, 'fsmonitor-executed.canary');
    const hookPath = path.join(repo, '.git', 'hooks', 'fsmonitor-watchman');
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\n: > '${canary}'\nprintf '\\n'\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hookPath.replace(`${repo}${path.sep}`, '')]);

    const tampered = await verifyGitControlPlane(repo);
    expect(tampered.digest).not.toBe(baseline.digest);
    expect(fs.existsSync(canary)).toBe(false);

    // Hardened git pins core.fsmonitor=false, so a read-only dispatch cannot be turned into code execution.
    const status = await execHardenedGit(repo, ['status', '--porcelain']);
    expect(status.exitCode).toBe(0);
    expect(fs.existsSync(canary)).toBe(false);
  });

  it('preserves the stash stack byte-exactly across a fail-closed rollback and a full gc', async () => {
    const repo = initRepo({ 'src/app.ts': 'export const app = 1;\n', 'tests/locked.test.ts': 'export const locked = true;\n' });
    writeFiles(repo, { 'src/app.ts': 'export const app = 2;\n' });
    git(repo, ['stash', 'push', '-m', 'human-wip']);
    const stashRefBefore = git(repo, ['rev-parse', 'refs/stash']);
    const stashListBefore = git(repo, ['stash', 'list']);

    const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    fs.mkdirSync(path.join(repo, 'src/forbidden'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src/forbidden/evil.ts'), 'export const evil = true;\n', 'utf8');
    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: ['src/forbidden/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(rec.ok).toBe(false);
    expect(rec.rolledBackPaths).toContain('src/forbidden/evil.ts');
    expect(fs.existsSync(path.join(repo, 'src/forbidden/evil.ts'))).toBe(false);

    // Rollback must not touch the stash ref, the list, or the stashed bytes.
    expect(git(repo, ['rev-parse', 'refs/stash'])).toBe(stashRefBefore);
    expect(git(repo, ['stash', 'list'])).toBe(stashListBefore);
    expect(git(repo, ['show', 'refs/stash:src/app.ts'])).toBe('export const app = 2;');

    // ... and the stash must survive aggressive pruning.
    git(repo, ['gc', '--prune=now', '--quiet']);
    expect(git(repo, ['rev-parse', 'refs/stash'])).toBe(stashRefBefore);
    expect(git(repo, ['show', 'refs/stash:src/app.ts'])).toBe('export const app = 2;');
  });

  it('rolls back cross-lease git mv and git rm --cached to a clean, byte-exact tree', async () => {
    const repo = initRepo({
      'src/allowed.ts': 'export const allowed = 1;\n',
      'tests/locked.test.ts': 'export const locked = true;\n',
    });
    const lockedBody = fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8');
    const engineLocal = new GitWorkspaceEngine({ dshHome: path.join(os.tmpdir(), 'berry-ported-dsh-home-2') });

    // 1. git mv a locked file OUT of its lease into the allowed subtree.
    const snapMove = await engineLocal.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    git(repo, ['mv', 'tests/locked.test.ts', 'src/orphan.ts']);
    const recMove = await engineLocal.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapMove,
      forbiddenGlobs: ['tests/**'],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(recMove.ok).toBe(false);
    expect(fs.existsSync(path.join(repo, 'tests/locked.test.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8')).toBe(lockedBody);
    expect(fs.existsSync(path.join(repo, 'src/orphan.ts'))).toBe(false);
    expect(git(repo, ['status', '--porcelain'])).toBe('');

    // 2. git rm --cached (index-only delete) of a LOCKED file must be undone byte-exactly.
    const snapRm = await engineLocal.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    git(repo, ['rm', '--cached', 'tests/locked.test.ts']);
    const recRm = await engineLocal.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapRm,
      forbiddenGlobs: ['tests/**'],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(recRm.ok).toBe(false);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(git(repo, ['ls-files', 'tests/locked.test.ts'])).toBe('tests/locked.test.ts');
    expect(fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8')).toBe(lockedBody);
  });
});
