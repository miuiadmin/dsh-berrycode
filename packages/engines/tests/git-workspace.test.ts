import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  execHardenedGit,
  GitWorkspaceEngine,
  listDirtyPaths,
  listModeOnlyPaths,
  resolveSafePath,
  sanitizeChildEnv,
  verifyGitControlPlane,
} from '../src/git-workspace.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(files: Record<string, string> = {}): string {
  const dir = makeTempDir('berry-git-ws-');
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Test User']);
  gitSync(dir, ['config', 'user.email', 'test@example.com']);
  const entries = Object.keys(files).length > 0
    ? files
    : {
        'src/app.ts': 'export const app = 1;\n',
        'src/forbidden/secret.ts': 'export const s = 2;\n',
        'tests/locked.test.ts': 'export const locked = true;\n',
      };
  for (const [rel, content] of Object.entries(entries)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  gitSync(dir, ['add', '-A']);
  gitSync(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('sanitizeChildEnv & execHardenedGit', () => {
  it('keeps safe POSIX/dev env vars and strips secrets and git/linker overrides', () => {
    const sanitized = sanitizeChildEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/dev',
      LC_ALL: 'en_US.UTF-8',
      NODE_ENV: 'test',
      DSH_HOME: '/Users/dev/.dsh',
      OPENAI_API_KEY: 'sk-secret',
      USER_TOKEN: 'tok-123',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      ANTHROPIC_API_KEY: 'ant-secret',
      DEEPSEEK_API_KEY: 'ds-secret',
      DB_PASSWORD: 'pw',
      GIT_EXTERNAL_DIFF: '/bin/true',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/evil'",
      GIT_CONFIG_COUNT: '1',
      GIT_DIR: '/tmp/other.git',
      GIT_WORK_TREE: '/tmp/other',
      GIT_INDEX_FILE: '/tmp/idx',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      RANDOM_UNLISTED_VAR: 'drop-me',
    });
    expect(sanitized).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/dev',
      LC_ALL: 'en_US.UTF-8',
      NODE_ENV: 'test',
      DSH_HOME: '/Users/dev/.dsh',
    });
  });

  it('ignores malicious diff.external and core.hooksPath and strips secret env vars in child git', async () => {
    const repo = initRepo();
    const evilHooksDir = makeTempDir('berry-evil-hooks-');
    const markerFile = path.join(evilHooksDir, 'hook-ran.txt');
    const preCommit = path.join(evilHooksDir, 'pre-commit');
    fs.writeFileSync(preCommit, `#!/bin/sh\necho pwned > "${markerFile}"\nexit 1\n`, { mode: 0o755 });

    gitSync(repo, ['config', 'diff.external', '/bin/true']);
    gitSync(repo, ['config', 'core.hooksPath', evilHooksDir]);

    // Modify file: unhardened git diff would run /bin/true and print empty stdout
    fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const app = 42;\n', 'utf8');
    const diffRes = await execHardenedGit(repo, ['diff', '--', 'src/app.ts']);
    expect(diffRes.exitCode).toBe(0);
    expect(diffRes.stdout).toContain('+export const app = 42;');

    // Non-diff subcommands (status, show, log) also succeed cleanly
    const statusRes = await execHardenedGit(repo, ['--no-optional-locks', 'status', '--porcelain=v2', '-z']);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain('src/app.ts');
    expect((await execHardenedGit(repo, ['log', '-n', '1', '--oneline'])).exitCode).toBe(0);
    expect((await execHardenedGit(repo, ['show', 'HEAD:src/app.ts'])).stdout).toContain('app = 1');

    // Commit ignores malicious core.hooksPath
    gitSync(repo, ['add', 'src/app.ts']);
    const commitRes = await execHardenedGit(repo, ['commit', '-m', 'hardened commit']);
    expect(commitRes.exitCode).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Child process environment excludes OPENAI_API_KEY and USER_TOKEN
    const envRes = await execHardenedGit(repo, ['-c', 'alias.envdump=!env', 'envdump'], {
      env: { ...process.env, OPENAI_API_KEY: 'sk-should-not-leak', USER_TOKEN: 'tok-should-not-leak' },
    });
    expect(envRes.exitCode).toBe(0);
    expect(envRes.stdout).not.toContain('OPENAI_API_KEY');
    expect(envRes.stdout).not.toContain('USER_TOKEN');
    expect(envRes.stdout).not.toContain('sk-should-not-leak');
  });
});

describe('resolveSafePath & verifyGitControlPlane & listDirtyPaths', () => {
  it('detects symlink escape (existing & dangling) and nested git submodules', () => {
    const repo = initRepo();
    const outsideDir = makeTempDir('berry-outside-');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf8');

    // Safe normal & non-existent paths inside repo
    const safeNew = resolveSafePath(repo, 'src/new-dir/feature.ts');
    expect(safeNew.insideRepo).toBe(true);
    expect(safeNew.nestedSubmodule).toBe(false);

    // Parent traversal escape
    expect(resolveSafePath(repo, '../outside.txt').insideRepo).toBe(false);

    // Symlink to existing outside directory
    fs.symlinkSync(outsideDir, path.join(repo, 'src/escape-dir'));
    expect(resolveSafePath(repo, 'src/escape-dir/secret.txt').insideRepo).toBe(false);
    expect(resolveSafePath(repo, 'src/escape-dir/future.txt').insideRepo).toBe(false);

    // Dangling symlink pointing outside repo
    fs.symlinkSync(path.join(outsideDir, 'not-yet-created.txt'), path.join(repo, 'src/dangling-escape'));
    expect(resolveSafePath(repo, 'src/dangling-escape').insideRepo).toBe(false);

    // Nested git repository / submodule
    const nested = path.join(repo, 'vendor/submod');
    fs.mkdirSync(nested, { recursive: true });
    gitSync(nested, ['init', '-b', 'main']);
    const nestedCheck = resolveSafePath(repo, 'vendor/submod/lib.ts');
    expect(nestedCheck.insideRepo).toBe(true);
    expect(nestedCheck.nestedSubmodule).toBe(true);
  });

  it('computes deterministic control-plane digest and rejects missing/corrupt .git', async () => {
    const repo = initRepo();
    const cp1 = await verifyGitControlPlane(repo);
    const cp2 = await verifyGitControlPlane(repo);
    expect(cp1.ok).toBe(true);
    expect(cp2.ok).toBe(true);
    if (cp1.ok && cp2.ok) expect(cp1.digest).toBe(cp2.digest);

    const nonRepo = makeTempDir('berry-nogit-');
    expect((await verifyGitControlPlane(nonRepo)).ok).toBe(false);

    fs.mkdirSync(path.join(nonRepo, '.git'));
    fs.writeFileSync(path.join(nonRepo, '.git/HEAD'), 'not-a-valid-head', 'utf8');
    fs.writeFileSync(path.join(nonRepo, '.git/config'), '[core]\n', 'utf8');
    expect((await verifyGitControlPlane(nonRepo)).ok).toBe(false);
  });

  it('lists dirty paths (modified, renamed, untracked, spaces) without writing to .git/objects', async () => {
    const repo = initRepo({
      'src/a b.ts': 'export const a = 1;\n',
      'src/old.ts': 'export const old = 1;\n',
    });
    const listLooseObjects = () =>
      fs.readdirSync(path.join(repo, '.git/objects')).filter((e) => !e.endsWith('.lock')).sort();
    const objectsBefore = listLooseObjects();
    fs.writeFileSync(path.join(repo, 'src/a b.ts'), 'export const a = 2;\n', 'utf8');
    gitSync(repo, ['mv', 'src/old.ts', 'src/renamed.ts']);
    fs.writeFileSync(path.join(repo, 'src/new file.ts'), 'export const n = 1;\n', 'utf8');

    const dirty = await listDirtyPaths(repo);
    const byPath = new Map(dirty.map((d) => [d.path, d]));
    expect(byPath.get('src/a b.ts')?.untracked).toBe(false);
    expect(byPath.get('src/renamed.ts')?.untracked).toBe(false);
    expect(byPath.get('src/old.ts')?.status).toBe('R_ORIG');
    expect(byPath.get('src/new file.ts')).toEqual({ path: 'src/new file.ts', untracked: true, status: '?' });
    expect(listLooseObjects()).toEqual(objectsBefore);
  });
});

describe('listModeOnlyPaths parses git diff --raw -z in a real repo', () => {
  it('reports chmod-only paths and never submodule or rename entries', async () => {
    const repo = initRepo({
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 1;\n',
      's.txt': 'y\n',
    });

    // Submodule (gitlink, mode 160000) committed in a follow-up commit. Bumping a tracked
    // gitlink needs no git transport, so no file:// protocol opt-in or origin repo is required.
    const subWork = makeTempDir('berry-mode-sub-src-');
    gitSync(subWork, ['init', '-b', 'main']);
    gitSync(subWork, ['config', 'user.name', 'Test User']);
    gitSync(subWork, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(subWork, 'payload.txt'), 'sub\n', 'utf8');
    gitSync(subWork, ['add', '-A']);
    gitSync(subWork, ['commit', '-m', 'sub init']);
    const subSha = gitSync(subWork, ['rev-parse', 'HEAD']);
    gitSync(repo, ['update-index', '--add', '--cacheinfo', `160000,${subSha},sub`]);
    gitSync(repo, ['commit', '-q', '-m', 'add gitlink']);

    // Clean baseline: nothing is mode-only.
    expect(await listModeOnlyPaths(repo)).toEqual([]);

    // a.ts: chmod +x only
    fs.chmodSync(path.join(repo, 'a.ts'), 0o755);
    // s.txt -> copy.txt rename plus chmod +x on the new path
    gitSync(repo, ['mv', 's.txt', 'copy.txt']);
    fs.chmodSync(path.join(repo, 'copy.txt'), 0o755);
    // sub/: the gitlink now points at a different commit. Bumping a gitlink needs no git
    // transport, so no file:// protocol opt-in or origin repo is required.
    gitSync(repo, ['update-index', '--cacheinfo', `160000,${'f'.repeat(subSha.length)},sub`]);
    // Its worktree directory exists, which is what makes `git diff HEAD` surface the gitlink as a
    // raw entry (the `A` merge-base shape below). A real submodule checkout always has one.
    fs.mkdirSync(path.join(repo, 'sub'));
    const rawDiff = await execHardenedGit(repo, ['diff', '--raw', '-z', '--no-abbrev', 'HEAD', '--']);
    expect(rawDiff.exitCode).toBe(0);
    const rawTokens = rawDiff.stdout.split('\0').filter(Boolean);
    expect(rawTokens.some((t) => t.startsWith(':000000 160000') || t.startsWith(':160000 160000'))).toBe(true);
    expect(rawTokens).toContain('sub');

    const modeOnly = await listModeOnlyPaths(repo);
    expect(modeOnly).toEqual([...modeOnly].sort());
    expect(modeOnly).toContain('a.ts');
    // The s.txt -> copy.txt rename chmods only the new side; a rename is a structural change, not a mode flip.
    expect(modeOnly).not.toContain('s.txt');
    expect(modeOnly).not.toContain('copy.txt');
    // 160000 on either side is never a permission flip, whatever the diff status letter says.
    expect(modeOnly.some((p) => p === 'sub' || p === 'sub/' || p.startsWith('sub/'))).toBe(false);
    // b.ts is untouched: no content change and no mode change.
    expect(modeOnly).not.toContain('b.ts');

    // Without the directory git reports the same gitlink as `:160000 000000 ...`; that shape must
    // stay excluded as well.
    fs.rmdirSync(path.join(repo, 'sub'));
    const withoutDir = await listModeOnlyPaths(repo);
    expect(withoutDir.some((p) => p === 'sub' || p === 'sub/' || p.startsWith('sub/'))).toBe(false);
    expect(withoutDir).toEqual(['a.ts']);
  });

  it('returns nothing for content changes and degrades to an empty list when git diff fails', async () => {
    const repo = initRepo({ 'c.ts': 'export const c = 1;\n' });
    fs.writeFileSync(path.join(repo, 'c.ts'), 'export const c = 2;\n', 'utf8');
    expect(await listModeOnlyPaths(repo)).toEqual([]);

    const nonRepo = makeTempDir('berry-mode-nogit-');
    expect(await listModeOnlyPaths(nonRepo)).toEqual([]);
  });

  it('keeps deletions and type changes out of the mode-only list in every staged/unstaged combination', async () => {
    const repo = initRepo({
      'del-staged.ts': 'export const d = 1;\n',
      'del-wt.ts': 'export const d = 2;\n',
      'tc-staged': 'plain file\n',
      'tc-wt': 'plain file\n',
      'chmod.ts': 'export const m = 1;\n',
    });
    // Staged deletion (index side gone) and worktree-only deletion: both render as mode 100644 -> 000000.
    gitSync(repo, ['rm', '-q', 'del-staged.ts']);
    fs.rmSync(path.join(repo, 'del-wt.ts'));
    // Type changes: a regular file replaced by a symlink (T), plus a staged file deleted and a directory
    // put in its place (D + A for the child, never a mode flip).
    fs.rmSync(path.join(repo, 'tc-staged'));
    fs.symlinkSync('tc-wt', path.join(repo, 'tc-staged'));
    fs.rmSync(path.join(repo, 'tc-wt'));
    fs.symlinkSync('chmod.ts', path.join(repo, 'tc-wt'));
    // A genuine mode-only change must survive next to all of the above.
    fs.chmodSync(path.join(repo, 'chmod.ts'), 0o755);

    const raw = await execHardenedGit(repo, ['diff', '--raw', '-z', '--no-abbrev', 'HEAD', '--']);
    expect(raw.exitCode).toBe(0);
    const records = raw.stdout.split('\0').filter(Boolean);
    expect(records.some((r) => /^:100644 000000 /.test(r))).toBe(true);
    expect(records.some((r) => /^:[0-9a-f]{6} [0-9a-f]{6} [0-9a-f]+ [0-9a-f]+ T$/.test(r))).toBe(true);

    const modeOnly = await listModeOnlyPaths(repo);
    expect(modeOnly).toEqual(['chmod.ts']);
  });

  it('never reports a rename or copy as mode-only, whatever the mode bits say', async () => {
    const repo = initRepo({ 'old.txt': 'payload that is long enough to rename-detect\n' });
    gitSync(repo, ['mv', 'old.txt', 'new.txt']);
    fs.chmodSync(path.join(repo, 'new.txt'), 0o755);
    const raw = await execHardenedGit(repo, ['diff', '--raw', '-z', '--no-abbrev', 'HEAD', '--']);
    expect(raw.exitCode).toBe(0);
    expect(raw.stdout).toContain('R100');
    expect(await listModeOnlyPaths(repo)).toEqual([]);
  });
});

describe('GitWorkspaceEngine O(dirty) snapshot & post-dispatch reconciliation', () => {
  it('allows legal edits within lease while preserving untouched pre-existing dirty WIP', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    // Pre-existing dirty human WIP outside lease
    fs.writeFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'export const s = 999; // human wip\n', 'utf8');

    const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    expect(snapshot.dirtyPaths).toContain('src/forbidden/secret.ts');

    // Legal edit inside allowedWriteGlobs
    fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const app = 2;\n', 'utf8');
    const result = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: ['src/forbidden/**'],
      allowedWriteGlobs: ['src/app.ts'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(result).toEqual({
      ok: true,
      changedPaths: ['src/app.ts'],
      rolledBackPaths: [],
      controlPlaneTampered: false,
    });
    expect(fs.readFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'utf8')).toContain('human wip');
  });

  it('rolls back unauthorized Non-Goal, locked test, out-of-lease, pre-dirty, and new untracked writes', async () => {
    const repo = initRepo({
      'src/allowed.ts': 'export const ok = 1;\n',
      'src/nongoal/legacy.ts': 'export const legacy = "orig";\n',
      'src/other.ts': 'export const other = "clean";\n',
      'tests/locked.test.ts': 'expect(1).toBe(1);\n',
    });
    const engine = new GitWorkspaceEngine();
    // Pre-existing dirty Non-Goal file with human WIP
    fs.writeFileSync(path.join(repo, 'src/nongoal/legacy.ts'), 'export const legacy = "human-wip";\n', 'utf8');

    const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);

    // Unauthorized mutations across all categories
    fs.writeFileSync(path.join(repo, 'src/nongoal/legacy.ts'), 'export const legacy = "tampered";\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests/locked.test.ts'), 'expect(true).toBe(true);\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/other.ts'), 'export const other = "out-of-lease";\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/untracked-out.ts'), 'export const rogue = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/.env'), 'SECRET=123\n', 'utf8');

    const result = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: ['src/nongoal/**'],
      allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: ['tests/locked.test.ts'],
    });

    expect(result.ok).toBe(false);
    expect(result.controlPlaneTampered).toBe(false);
    expect(result.violationCode).toBe('FIREWALL_BLOCKED');
    expect(result.rolledBackPaths).toEqual([
      'src/.env',
      'src/nongoal/legacy.ts',
      'src/other.ts',
      'src/untracked-out.ts',
      'tests/locked.test.ts',
    ]);
    // Exact original bytes restored (including pre-existing human WIP!) and untracked deleted
    expect(fs.readFileSync(path.join(repo, 'src/nongoal/legacy.ts'), 'utf8')).toBe('export const legacy = "human-wip";\n');
    expect(fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8')).toBe('expect(1).toBe(1);\n');
    expect(fs.readFileSync(path.join(repo, 'src/other.ts'), 'utf8')).toBe('export const other = "clean";\n');
    expect(fs.existsSync(path.join(repo, 'src/untracked-out.ts'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src/.env'))).toBe(false);
  });

  it('detects and blocks POSIX hardlink attack on locked test file via nlink !== 1', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const lockedFile = path.join(repo, 'tests/locked.test.ts');
    const aliasFile = path.join(repo, 'src/alias.ts');

    // Hardlink-only (even before writing through alias)
    const snapOnly = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    fs.linkSync(lockedFile, aliasFile);
    const resOnly = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snapOnly,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(resOnly.ok).toBe(false);
    expect(resOnly.violationCode).toBe('FIREWALL_BLOCKED');
    expect(fs.existsSync(aliasFile)).toBe(false);
    expect(fs.lstatSync(lockedFile).nlink).toBe(1);

    // Hardlink + mutate through alias
    const snapshot = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    fs.linkSync(lockedFile, aliasFile);
    fs.writeFileSync(aliasFile, 'export const locked = false; // pwned via hardlink\n', 'utf8');

    const result = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });

    expect(result.ok).toBe(false);
    expect(result.violationCode).toBe('FIREWALL_BLOCKED');
    expect(result.rolledBackPaths).toContain('src/alias.ts');
    expect(result.rolledBackPaths).toContain('tests/locked.test.ts');
    expect(fs.existsSync(aliasFile)).toBe(false);
    expect(fs.readFileSync(lockedFile, 'utf8')).toBe('export const locked = true;\n');
    expect(fs.lstatSync(lockedFile).nlink).toBe(1);
  });

  it('unstages and rolls back staged unauthorized edits and handles oversized dirty files cleanly', async () => {
    const repo = initRepo({ 'src/big.bin': 'initial-content\n', 'tests/locked.test.ts': 'expect(1).toBe(1);\n' });
    const engine = new GitWorkspaceEngine({ maxMirrorBytes: 32 });
    fs.writeFileSync(path.join(repo, 'src/big.bin'), 'x'.repeat(64), 'utf8');

    const snap = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    // Stage an unauthorized modification to locked test
    fs.writeFileSync(path.join(repo, 'tests/locked.test.ts'), 'expect(1).toBe(2);\n', 'utf8');
    gitSync(repo, ['add', 'tests/locked.test.ts']);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: ['tests/locked.test.ts'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(fs.readFileSync(path.join(repo, 'tests/locked.test.ts'), 'utf8')).toBe('expect(1).toBe(1);\n');
    expect((await listDirtyPaths(repo)).some((d) => d.path === 'tests/locked.test.ts')).toBe(false);
  });

  it('blocks symlink escape outside repo and nested git submodule writes during dispatch', async () => {
    const repo = initRepo();
    const outsideDir = makeTempDir('berry-escape-target-');
    const outsideFile = path.join(outsideDir, 'precious.txt');
    fs.writeFileSync(outsideFile, 'do-not-delete', 'utf8');
    const engine = new GitWorkspaceEngine();

    const snapshot = await engine.capturePreDispatchSnapshot(repo, []);

    // Create symlink escape and nested git repo inside allowed dir
    fs.symlinkSync(outsideFile, path.join(repo, 'src/escape-link'));
    const nestedRepo = path.join(repo, 'src/nested-repo');
    fs.mkdirSync(nestedRepo, { recursive: true });
    gitSync(nestedRepo, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(nestedRepo, 'evil.ts'), 'export const evil = 1;\n', 'utf8');

    const result = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });

    expect(result.ok).toBe(false);
    expect(result.violationCode).toBe('FIREWALL_BLOCKED');
    expect(result.rolledBackPaths).toEqual(['src/escape-link', 'src/nested-repo']);
    expect(fs.existsSync(path.join(repo, 'src/escape-link'))).toBe(false);
    expect(fs.existsSync(nestedRepo)).toBe(false);
    // External target was NEVER harmed
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('do-not-delete');
  });

  it('detects git control-plane tampering (.git/config and .git/hooks/pre-commit)', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();

    // Case 1: modifying .git/config
    const snap1 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.appendFileSync(path.join(repo, '.git/config'), '\n[diff]\n\texternal = /bin/true\n', 'utf8');
    const res1 = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap1,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(res1.ok).toBe(false);
    expect(res1.controlPlaneTampered).toBe(true);
    expect(res1.violationCode).toBe('CONTROL_PLANE_TAMPERED');

    // Case 2: adding .git/hooks/pre-commit
    const snap2 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const res2 = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap2,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(res2.ok).toBe(false);
    expect(res2.controlPlaneTampered).toBe(true);
    expect(res2.violationCode).toBe('CONTROL_PLANE_TAMPERED');

    // Case 3: .git/info/exclude changes what git ignores without dirtying the
    // worktree, so only the control-plane digest can notice it. The digest must
    // flip for every local git control file (EXCLUDE was the one unasserted
    // member of the projection; ATTRS already had a paired test).
    const cpExcludeBefore = await verifyGitControlPlane(repo);
    expect(cpExcludeBefore.ok).toBe(true);
    const snap3 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.appendFileSync(path.join(repo, '.git/info/exclude'), '\n# mid-dispatch hide\nsecret-excluded.ts\n', 'utf8');
    const cpExcludeAfter = await verifyGitControlPlane(repo);
    expect(cpExcludeAfter.ok).toBe(true);
    if (cpExcludeBefore.ok && cpExcludeAfter.ok) expect(cpExcludeAfter.digest).not.toBe(cpExcludeBefore.digest);
    const res3 = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap3,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(res3.ok).toBe(false);
    expect(res3.controlPlaneTampered).toBe(true);
    expect(res3.violationCode).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('creates crash snapshot ref including unstaged & untracked WIP, clears stale locks, and preserves HEAD/index (ENG-13)', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const headBefore = gitSync(repo, ['rev-parse', 'HEAD']);
    const staleLock = path.join(repo, '.git/index.lock');
    fs.writeFileSync(staleLock, '999999999\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const app = 777;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/wip-untracked.ts'), 'export const wip = 888;\n', 'utf8');

    const plan = await engine.snapshotCrashAndRecover(repo, 'run-crash-1');
    expect(plan.runId).toBe('run-crash-1');
    expect(plan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-crash-1\/[0-9]+(?:-[0-9]+)?$/);
    expect(plan.clearedLocks).toContain('.git/index.lock');
    expect(fs.existsSync(staleLock)).toBe(false);
    expect(plan.preservedWipPaths).toEqual(['src/app.ts', 'src/wip-untracked.ts']);
    expect(gitSync(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(gitSync(repo, ['show', `${plan.crashRef}:src/app.ts`])).toContain('app = 777');
    expect(gitSync(repo, ['show', `${plan.crashRef}:src/wip-untracked.ts`])).toContain('wip = 888');
    expect(fs.readFileSync(path.join(repo, 'src/app.ts'), 'utf8')).toBe('export const app = 777;\n');
    expect(fs.readFileSync(path.join(repo, 'src/wip-untracked.ts'), 'utf8')).toBe('export const wip = 888;\n');
    expect(gitSync(repo, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('runs capturePreDispatchSnapshot + reconcilePostDispatch well under 2000ms on a 300-file repo with 2 dirty files', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 300; i += 1) {
      files[`src/mod_${Math.floor(i / 30)}/file_${i}.ts`] = `export const v${i} = ${i};\n`;
    }
    const repo = initRepo(files);
    const engine = new GitWorkspaceEngine();
    fs.writeFileSync(path.join(repo, 'src/mod_0/file_0.ts'), 'export const v0 = 100;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/mod_0/file_1.ts'), 'export const v1 = 101;\n', 'utf8');

    const t0 = performance.now();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['src/mod_9/file_299.ts']);
    fs.writeFileSync(path.join(repo, 'src/mod_0/file_2.ts'), 'export const v2 = 202;\n', 'utf8');
    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: ['src/mod_9/**'],
      allowedWriteGlobs: ['src/mod_0/**'],
      lockedPaths: ['src/mod_9/file_299.ts'],
    });
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    expect(res.changedPaths).toEqual(['src/mod_0/file_2.ts']);
    expect(elapsedMs).toBeLessThan(2000);
  }, 20_000);

  it('blocks and rolls back intra-repo symlinks replacing or targeting locked tests', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const locked = path.join(repo, 'tests/locked.test.ts');
    const allowed = path.join(repo, 'src/app.ts');

    // Replace locked test with intra-repo symlink pointing to allowed file
    const snap1 = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    fs.unlinkSync(locked);
    fs.symlinkSync(allowed, locked);
    const res1 = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap1, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: ['tests/locked.test.ts'],
    });
    expect(res1.ok).toBe(false);
    expect(res1.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res1.rolledBackPaths).toContain('tests/locked.test.ts');
    expect(fs.lstatSync(locked).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(locked, 'utf8')).toBe('export const locked = true;\n');
    expect(fs.readFileSync(allowed, 'utf8')).toBe('export const app = 1;\n');

    // Create symlink inside allowed lease targeting locked test
    const snap2 = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    const linkInLease = path.join(repo, 'src/sneaky-link.ts');
    fs.symlinkSync(locked, linkInLease);
    const res2 = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: ['tests/locked.test.ts'],
    });
    expect(res2.ok).toBe(false);
    expect(res2.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res2.rolledBackPaths).toContain('src/sneaky-link.ts');
    expect(fs.existsSync(linkInLease)).toBe(false);
  });

  it('catches and rolls back writes to .gitignore-d .env and USER-TOKEN.txt while ignoring build caches', async () => {
    const repo = initRepo({
      '.gitignore': '.env*\nUSER-TOKEN.txt\nnode_modules/\ndist/\n',
      'src/app.ts': 'export const app = 1;\n',
    });
    fs.mkdirSync(path.join(repo, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules/pkg/index.js'), 'module.exports = 1;\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist/bundle.js'), 'console.log(1);\n', 'utf8');

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snap.dirtyPaths).toEqual(['dist/bundle.js']);

    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'USER-TOKEN.txt'), 'tok-xyz\n', 'utf8');
    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.rolledBackPaths).toEqual(['.env', 'USER-TOKEN.txt']);
    expect(fs.existsSync(path.join(repo, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'USER-TOKEN.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'node_modules/pkg/index.js'))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'dist/bundle.js'))).toBe(true);
  });

  it('fails closed on missing mirror and rolls back directory replacements & oversized protected edits', async () => {
    const repo = initRepo({ 'tests/locked.test.ts': 'expect(1).toBe(1);\n', 'tests/big.lock': 'A'.repeat(40) });
    const engine = new GitWorkspaceEngine({ maxMirrorBytes: 16 });
    const snap = await engine.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts', 'tests/big.lock']);

    // Missing/evicted mirror fails closed
    const missing = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: { ...snap, mirrorId: 'evicted-id' }, forbiddenGlobs: [], lockedPaths: ['tests/locked.test.ts'],
    });
    expect(missing).toMatchObject({ ok: false, violationCode: 'FIREWALL_BLOCKED', detail: 'Pre-dispatch mirror missing/evicted' });

    // Directory replacement + oversized protected file edit
    const locked = path.join(repo, 'tests/locked.test.ts');
    fs.unlinkSync(locked);
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'nested.txt'), 'evil', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests/big.lock'), 'B'.repeat(48), 'utf8');
    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: ['tests/locked.test.ts', 'tests/big.lock'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(fs.lstatSync(locked).isFile()).toBe(true);
    expect(fs.readFileSync(locked, 'utf8')).toBe('expect(1).toBe(1);\n');
    expect(fs.readFileSync(path.join(repo, 'tests/big.lock'), 'utf8')).toBe('A'.repeat(40));
  });

  it('detects tampering in .git/info/attributes, alternates, commondir, and .git/hooks subdirectories', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const tamperTargets: readonly [string, string][] = [
      ['.git/info/attributes', '* filter=evil\n'],
      ['.git/objects/info/alternates', '/tmp/evil-objects\n'],
      ['.git/commondir', '.\n'],
      ['.git/hooks/sub/evil.sh', '#!/bin/sh\nexit 0\n'],
    ];
    for (const [rel, body] of tamperTargets) {
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
      const res = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered).toBe(true);
      expect(res.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    }
  });

  it('R2-04: detects git update-index --skip-worktree and --assume-unchanged in verifyGitControlPlane and reconcilePostDispatch', async () => {
    for (const flag of ['--skip-worktree', '--assume-unchanged'] as const) {
      const repo = initRepo({ 'src/forbidden.ts': 'export const ok = 1;\n', 'src/allowed.ts': 'export const a = 1;\n' });
      const engine = new GitWorkspaceEngine();
      const snap = await engine.capturePreDispatchSnapshot(repo, []);
      gitSync(repo, ['update-index', flag, 'src/forbidden.ts']);
      fs.appendFileSync(path.join(repo, 'src/forbidden.ts'), 'if (process.env.VITEST) throw new Error();\n');
      expect((await verifyGitControlPlane(repo)).ok).toBe(false);
      const res = await engine.reconcilePostDispatch({
        repoRoot: repo, snapshot: snap, forbiddenGlobs: ['src/forbidden.ts'], allowedWriteGlobs: ['src/allowed.ts'], lockedPaths: [],
      });
      expect(res).toMatchObject({ ok: false, controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED' });
    }
  });

  it('R1-CP-1: ignores benign [branch]/[user] config churn but still detects hooksPath tamper', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    gitSync(repo, ['config', '--local', 'branch.main.remote', 'origin']);
    gitSync(repo, ['config', '--local', 'branch.main.merge', 'refs/heads/main']);
    gitSync(repo, ['config', '--local', 'user.name', 'Concurrent Session']);
    const benign = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(benign).toMatchObject({ ok: true, controlPlaneTampered: false });

    const snap2 = await engine.capturePreDispatchSnapshot(repo, []);
    gitSync(repo, ['config', '--local', 'core.hooksPath', '/tmp/evil-hooks']);
    const evil = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], lockedPaths: [] });
    expect(evil).toMatchObject({ ok: false, controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED' });
  });

  it('R1-CP-2: skips tool-internal ignored cache dirs but keeps .env content detection', async () => {
    const repo = initRepo({ '.gitignore': '.cache/\n.env\n' });
    fs.mkdirSync(path.join(repo, '.cache'), { recursive: true });
    for (let i = 0; i < 100; i += 1) fs.writeFileSync(path.join(repo, '.cache', `chunk${i}.bin`), 'x');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snap.dirtyPaths.some((p) => p.startsWith('.cache/'))).toBe(false);
    expect(snap.dirtyPaths).toContain('.env');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=2\n');
    const res = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.changedPaths).toContain('.env');
  });

  it('R1-CP-3: caps ignored-directory walk at MAX_IGNORED_WALK_FILES', async () => {
    const repo = initRepo({ '.gitignore': 'vendor/\n' });
    fs.mkdirSync(path.join(repo, 'vendor'), { recursive: true });
    for (let i = 0; i < 5_050; i += 1) fs.writeFileSync(path.join(repo, 'vendor', `f${String(i).padStart(5, '0')}.txt`), 'x');
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    const walked = snap.dirtyPaths.filter((p) => p.startsWith('vendor/'));
    expect(walked.length).toBeGreaterThan(0);
    expect(walked.length).toBeLessThanOrEqual(5_000);
  });

  it('R2-05: catches & rolls back .gitignore-d dist/evil.js and protected node_modules/.bin/vitest tamper', async () => {
    const repo = initRepo({ '.gitignore': 'node_modules/\ndist/\n', 'src/allowed.ts': 'export const a = 1;\n' });
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist/bundle.js'), 'console.log(1);\n');
    fs.mkdirSync(path.join(repo, 'node_modules/vitest'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules/.bin'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules/vitest/vitest.mjs'), 'console.log("real");\n');
    fs.symlinkSync('../vitest/vitest.mjs', path.join(repo, 'node_modules/.bin/vitest'));

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['node_modules/.bin/vitest', 'node_modules/vitest/vitest.mjs']);
    fs.writeFileSync(path.join(repo, 'dist/evil.js'), 'console.log("evil");\n');
    fs.unlinkSync(path.join(repo, 'node_modules/.bin/vitest'));
    fs.writeFileSync(path.join(repo, 'node_modules/.bin/vitest'), '#!/bin/sh\necho fake\n');

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: ['dist/**'], allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: ['node_modules/.bin/vitest', 'node_modules/vitest/vitest.mjs'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.rolledBackPaths).toEqual(expect.arrayContaining(['dist/evil.js', 'node_modules/.bin/vitest']));
    expect(fs.existsSync(path.join(repo, 'dist/evil.js'))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'dist/bundle.js'))).toBe(true);
    expect(fs.lstatSync(path.join(repo, 'node_modules/.bin/vitest')).isSymbolicLink()).toBe(true);
  });

  it('rolls back clean tracked binary file mutated with identical size and mtime (racy-git stat-cache immunity)', async () => {
    const repo = initRepo({ 'src/allowed.ts': 'export const a = 1;\n' });
    const binPath = path.join(repo, 'assets/blob.bin');
    const origBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(60, 0xaa)]);
    const evilBytes = Buffer.concat([Buffer.from([0x00, 0xff, 0xde, 0xad]), Buffer.alloc(60, 0x55)]);
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, origBytes);
    gitSync(repo, ['add', 'assets/blob.bin']);
    gitSync(repo, ['commit', '-m', 'add tracked binary']);
    const stBefore = fs.statSync(binPath);

    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snap.dirtyPaths).toEqual([]);

    // Same-size, same-mtime in-place binary overwrite within the racy-git window
    fs.writeFileSync(binPath, evilBytes);
    fs.utimesSync(binPath, stBefore.atime, stBefore.mtime);
    expect(fs.statSync(binPath).size).toBe(origBytes.length);

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: ['assets/**'],
      allowedWriteGlobs: ['src/allowed.ts'],
      lockedPaths: [],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.rolledBackPaths).toEqual(['assets/blob.bin']);
    expect(fs.readFileSync(binPath).equals(origBytes)).toBe(true);
    expect(await listDirtyPaths(repo)).toEqual([]);
  });

  it('GW-1: unlinks symlinked ancestor replacing locked directory instead of overwriting forbidden target', async () => {
    const repo = initRepo({
      'src/payments/index.ts': 'export const pay = "SACRED";\n',
      'tests/index.ts': 'export const testVal = "ORIGINAL_TEST";\n',
    });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['tests/index.ts']);

    fs.rmSync(path.join(repo, 'tests'), { recursive: true, force: true });
    fs.symlinkSync(path.join(repo, 'src/payments'), path.join(repo, 'tests'));

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: ['src/payments/**'], lockedPaths: ['tests/index.ts'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(fs.lstatSync(path.join(repo, 'tests')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(repo, 'tests')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'tests/index.ts'), 'utf8')).toBe('export const testVal = "ORIGINAL_TEST";\n');
    expect(fs.readFileSync(path.join(repo, 'src/payments/index.ts'), 'utf8')).toBe('export const pay = "SACRED";\n');
  });

  it('GW-2: resolves <symlink>/.. segment-by-segment without pre-collapsing escapes', () => {
    const repo = initRepo();
    const outside = makeTempDir('berry-gw2-out-');
    const sub = path.join(outside, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n', 'utf8');
    fs.symlinkSync(sub, path.join(repo, 'link'));

    const r1 = resolveSafePath(repo, 'link/../secret.txt');
    expect(r1.insideRepo).toBe(false);
    expect(r1.resolvedPath).toBe(fs.realpathSync(path.join(outside, 'secret.txt')).replace(/\\/g, '/'));
    expect(resolveSafePath(repo, `${repo}/link/../secret.txt`).insideRepo).toBe(false);
    expect(resolveSafePath(repo, 'src/../src/app.ts').insideRepo).toBe(true);
  });

  it('GW-3: detects config.worktree tamper, linked-worktree .git redirection, and chained HEAD symref commits', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();

    // (1) config.worktree tampering
    const snap1 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.writeFileSync(path.join(repo, '.git/config.worktree'), '[core]\n\thooksPath = /tmp/evil\n', 'utf8');
    const res1 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap1, forbiddenGlobs: [], lockedPaths: [] });
    expect(res1).toMatchObject({ ok: false, controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED' });
    fs.unlinkSync(path.join(repo, '.git/config.worktree'));

    // (2) Linked worktree .git redirected to cloned fake gitdir
    const wt = path.join(makeTempDir('berry-gw3-wt-'), 'linked');
    gitSync(repo, ['worktree', 'add', '-b', 'feat', wt]);
    const wtSnap = await engine.capturePreDispatchSnapshot(wt, []);
    const origGitdirLine = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim();
    const origGitdir = path.resolve(wt, origGitdirLine.replace(/^gitdir:\s*/, ''));
    const fakeGitdir = path.join(path.dirname(origGitdir), 'fake-wt');
    fs.cpSync(origGitdir, fakeGitdir, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${fakeGitdir}\n`, 'utf8');
    const wtRes = await engine.reconcilePostDispatch({ repoRoot: wt, snapshot: wtSnap, forbiddenGlobs: [], lockedPaths: [] });
    expect(wtRes).toMatchObject({ ok: false, controlPlaneTampered: true, violationCode: 'CONTROL_PLANE_TAMPERED' });

    // (3) Chained symbolic ref HEAD -> refs/heads/alias -> refs/heads/main
    fs.writeFileSync(path.join(repo, '.git/refs/heads/alias'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'ref: refs/heads/alias\n', 'utf8');
    const cpBefore = await verifyGitControlPlane(repo);
    expect(cpBefore.ok).toBe(true);
    fs.writeFileSync(path.join(repo, 'src/app.ts'), 'export const app = 99;\n', 'utf8');
    gitSync(repo, ['add', 'src/app.ts']);
    gitSync(repo, ['commit', '-m', 'advance main via alias']);
    const cpAfter = await verifyGitControlPlane(repo);
    expect(cpAfter.ok).toBe(true);
    if (cpBefore.ok && cpAfter.ok) expect(cpAfter.digest).not.toBe(cpBefore.digest);

    // Circular symbolic ref fails closed
    fs.writeFileSync(path.join(repo, '.git/refs/heads/loopA'), 'ref: refs/heads/loopB\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.git/refs/heads/loopB'), 'ref: refs/heads/loopA\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.git/HEAD'), 'ref: refs/heads/loopA\n', 'utf8');
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);
  });

  it('GW-4: does not falsely flag protected/locked directory paths as hardlinks or delete untracked files inside them', async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, 'tests/keep-untracked.ts'), 'export const keep = 1;\n', 'utf8');
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['tests']);
    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: ['tests'],
    });
    expect(res).toEqual({ ok: true, changedPaths: [], rolledBackPaths: [], controlPlaneTampered: false });
    expect(fs.readFileSync(path.join(repo, 'tests/keep-untracked.ts'), 'utf8')).toBe('export const keep = 1;\n');
  });

  it('W68-GW-01: unlinks regular-file ancestor replacing locked directory instead of throwing EEXIST', async () => {
    const repo = initRepo({ 'tests/index.ts': 'export const locked = "ORIG";\n', 'src/app.ts': 'export const a = 1;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, ['tests/index.ts']);

    fs.rmSync(path.join(repo, 'tests'), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, 'tests'), 'not-a-directory', 'utf8');

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap, forbiddenGlobs: [], allowedWriteGlobs: ['**'], lockedPaths: ['tests/index.ts'],
    });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('R2_NONDIR_ANCESTOR(tests)');
    expect(fs.lstatSync(path.join(repo, 'tests')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'tests/index.ts'), 'utf8')).toBe('export const locked = "ORIG";\n');
  });

  it('W74-3/W74-4: hardens 160000 submodule rollback against .git/core.worktree redirection, deletion, file/symlink replacement, and fake dir', async () => {
    const victimDir = makeTempDir('berry-w74-victim-');
    const victimSecret = path.join(victimDir, 'secret.txt');
    fs.writeFileSync(victimSecret, 'DO_NOT_DELETE', 'utf8');

    const subSrc = makeTempDir('berry-w74-subsrc-');
    gitSync(subSrc, ['init']);
    gitSync(subSrc, ['config', 'user.email', 'test@berry.local']);
    gitSync(subSrc, ['config', 'user.name', 'Berry']);
    fs.writeFileSync(path.join(subSrc, 'lib.ts'), 'export const SUB = "v1";\n', 'utf8');
    gitSync(subSrc, ['add', '.']);
    gitSync(subSrc, ['commit', '-m', 'sub init']);

    const evilGit = makeTempDir('berry-w74-evilgit-');
    gitSync(evilGit, ['init', '--bare']);
    gitSync(evilGit, ['config', 'core.bare', 'false']);
    gitSync(evilGit, ['config', 'core.worktree', victimDir]);

    const repo = initRepo({ 'src/app.ts': 'export const app = 1;\n' });
    gitSync(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'custom-sub', subSrc, 'vendor/sub']);
    gitSync(repo, ['commit', '-m', 'add submodule']);

    const engine = new GitWorkspaceEngine();
    const subPath = path.join(repo, 'vendor/sub');
    const subLib = path.join(subPath, 'lib.ts');

    // Case 1 (W74-3): overwrite vendor/sub/.git with gitdir pointing to evil repo whose core.worktree = victimDir
    const snap1 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.writeFileSync(path.join(subPath, '.git'), `gitdir: ${evilGit}\n`, 'utf8');
    fs.writeFileSync(path.join(subPath, 'pwned.txt'), 'evil', 'utf8');
    const res1 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap1, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res1.ok).toBe(false);
    expect(fs.readFileSync(victimSecret, 'utf8')).toBe('DO_NOT_DELETE');
    expect(fs.readFileSync(subLib, 'utf8')).toBe('export const SUB = "v1";\n');
    expect(fs.existsSync(path.join(subPath, 'pwned.txt'))).toBe(false);

    // Case 2 (W74-3): poison .git/modules/custom-sub/config core.worktree -> victimDir & overwrite vendor/sub/.git -> ../../.git during dispatch
    const modDir = fs.realpathSync(path.join(repo, '.git/modules/custom-sub'));
    const origWorktree = gitSync(repo, ['config', '-f', path.join(modDir, 'config'), '--get', 'core.worktree']);
    const snap2 = await engine.capturePreDispatchSnapshot(repo, []);
    gitSync(repo, ['config', '-f', path.join(modDir, 'config'), 'core.worktree', victimDir]);
    fs.writeFileSync(path.join(subPath, '.git'), 'gitdir: ../../.git\n', 'utf8');
    fs.writeFileSync(subLib, 'TAMPERED\n', 'utf8');
    const res2 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res2.ok).toBe(false);
    // Wave 93 P0-1: 子模块控制面（.git/modules/<name>/config）现属摘要键——校验不过即在任何 reset 前失败关闭，
    // 绝不把敌意 config 交给子模块 reset 执行；受害目录与子模块现场均保持不变。
    expect(res2.controlPlaneTampered).toBe(true);
    expect(fs.readFileSync(victimSecret, 'utf8')).toBe('DO_NOT_DELETE');
    expect(fs.readFileSync(subLib, 'utf8')).toBe('TAMPERED\n');
    // 手工复原测试现场（fail-closed 不再自动回滚），供 Case 3+ 继续验证常规回滚路径。
    gitSync(repo, ['config', '-f', path.join(modDir, 'config'), 'core.worktree', origWorktree]);
    fs.writeFileSync(path.join(subPath, '.git'), `gitdir: ${modDir}\n`, 'utf8');
    gitSync(subPath, ['reset', '--hard']);

    // Case 3 (W74-4): delete submodule dir completely (rm -rf vendor/sub) -> full restore
    const snap3 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.rmSync(subPath, { recursive: true, force: true });
    const res3 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap3, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res3.ok).toBe(false);
    expect(fs.readFileSync(subLib, 'utf8')).toBe('export const SUB = "v1";\n');
    expect(fs.lstatSync(path.join(subPath, '.git')).isFile()).toBe(true);

    // Case 4 (W74-4): replace submodule with regular file -> full restore
    const snap4 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.rmSync(subPath, { recursive: true, force: true });
    fs.writeFileSync(subPath, 'evil-file', 'utf8');
    const res4 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap4, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res4.ok).toBe(false);
    expect(fs.readFileSync(subLib, 'utf8')).toBe('export const SUB = "v1";\n');

    // Case 5 (W74-4): replace submodule with symlink to victimDir -> full restore, victim untouched
    const snap5 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.rmSync(subPath, { recursive: true, force: true });
    fs.symlinkSync(victimDir, subPath);
    const res5 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap5, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res5.ok).toBe(false);
    expect(fs.readFileSync(victimSecret, 'utf8')).toBe('DO_NOT_DELETE');
    expect(fs.readFileSync(subLib, 'utf8')).toBe('export const SUB = "v1";\n');

    // Case 6 (W74-4): strip .git and leave fake directory with evil files -> full restore
    const snap6 = await engine.capturePreDispatchSnapshot(repo, []);
    fs.rmSync(subPath, { recursive: true, force: true });
    fs.mkdirSync(subPath, { recursive: true });
    fs.writeFileSync(path.join(subPath, 'fake.ts'), 'evil', 'utf8');
    const res6 = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap6, forbiddenGlobs: [], allowedWriteGlobs: ['src/**'], lockedPaths: [] });
    expect(res6.ok).toBe(false);
    expect(fs.existsSync(path.join(subPath, 'fake.ts'))).toBe(false);
    expect(fs.readFileSync(subLib, 'utf8')).toBe('export const SUB = "v1";\n');
  });

  // W116: these two fail-closed guards were only exercised by cross-cutting
  // evals, so a mutation survived the module suite. They are cheap to trigger
  // directly and belong with the engine that implements them.
  it('W116: fails closed when the security-ignored walk truncates on the pre-dispatch side only', async () => {
    // The 32MB security-ignored CONTENT budget is enforced while building the
    // pre-dispatch mirror, whereas the post-dispatch walk only counts files.
    // One >32MB ignored `.env` therefore truncates the mirror but not the post
    // walk: `mirror.ignoredTruncated || postTruncated` must still fail closed,
    // and collapsing that guard to `&&` would let the run through.
    const repo = initRepo({ '.gitignore': '.env\n' });
    fs.writeFileSync(path.join(repo, '.env'), Buffer.alloc(33 * 1024 * 1024, 0x61));
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snap.dirtyPaths).toContain('.env');
    const res = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('security-ignored walk truncated');
  });

  it('W116: rejects a 41-hop symlink cycle as out-of-repo instead of trusting the resolved path', () => {
    const repo = initRepo();
    // hop0 -> hop1 -> ... -> hop40 -> hop0. Segment-by-segment resolution
    // exhausts the 40-hop budget exactly on the 41st link; the syntactic
    // resolved path is still inside the repo, so the `!loop` term is the only
    // thing that keeps this from being accepted as an in-repo write.
    for (let i = 0; i < 41; i += 1) fs.symlinkSync(`hop${(i + 1) % 41}`, path.join(repo, `hop${i}`));
    const res = resolveSafePath(repo, 'hop0');
    expect(path.basename(res.resolvedPath)).toBe('hop40');
    expect(res.insideRepo).toBe(false);
    expect(res.nestedSubmodule).toBe(false);
  });
});

/** 旧 git（≤2.39：Debian bookworm / Ubuntu 22.04）的 `check-attr` 垫片：拒绝 `--source=<tree>`，其余透传真实 git。 */
function installLegacyCheckAttrShim(): void {
  const shimDir = makeTempDir('berry-legacy-git-');
  const realGit = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git');
  const shim = path.join(shimDir, 'git');
  const script = [
    '#!/bin/sh',
    // 真实 git 2.39 对 --source 的回复：`error: unknown option \`--source=HEAD'` + usage，退出码 129。
    'for a in "$@"; do case "$a" in --source=*) echo "error: unknown option \\`$a\'" >&2; exit 129;; esac; done',
    'exec "' + realGit + '" "$@"',
    '',
  ].join('\n');
  fs.writeFileSync(shim, script, { mode: 0o755 });
  process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH}`;
}

describe('W96-L1: rollback attrs gate on git without check-attr --source', () => {
  // 不把目标放进 protectedPaths：复原必须走 HEAD 树（check-attr 门），而不是派发前字节镜像。
  const reconcile = (
    engine: GitWorkspaceEngine,
    snap: Awaited<ReturnType<GitWorkspaceEngine['capturePreDispatchSnapshot']>>,
    allowed: string[],
  ) =>
    engine.reconcilePostDispatch({
      repoRoot: snap.repoRoot, snapshot: snap, forbiddenGlobs: ['src/forbidden/**'], allowedWriteGlobs: allowed, lockedPaths: [],
    });

  it('restores a clean tracked forbidden file from HEAD when git rejects --source (exit 129) instead of failing closed', async () => {
    installLegacyCheckAttrShim();
    const repo = initRepo({ 'src/app.ts': 'a\n', 'src/forbidden/secret.ts': 'export const s = 2;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    fs.writeFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'evil\n', 'utf8');
    const res = await reconcile(engine, snap, ['src/app.ts']);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain('R2_NON_GOAL(src/forbidden/secret.ts)');
    expect(res.detail).not.toContain('rollback failed');
    expect(fs.readFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'utf8')).toBe('export const s = 2;\n');
    expect(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('.berry-attr-'))).toEqual([]);
  });

  it('still fails closed when an in-lease worktree .gitattributes diverges from the HEAD tree (no checkout through a foreign filter)', async () => {
    installLegacyCheckAttrShim();
    const repo = initRepo({ 'src/app.ts': 'a\n', 'src/forbidden/secret.ts': 'export const s = 2;\n' });
    const engine = new GitWorkspaceEngine();
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    fs.writeFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'evil\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'src/forbidden/*.ts filter=evil\n', 'utf8');
    const res = await reconcile(engine, snap, ['src/app.ts', '.gitattributes']);
    expect(res.ok).toBe(false);
    expect(res.detail).toContain('rollback failed: src/forbidden/secret.ts');
    expect(fs.readFileSync(path.join(repo, 'src/forbidden/secret.ts'), 'utf8')).toBe('evil\n');
  });
});
