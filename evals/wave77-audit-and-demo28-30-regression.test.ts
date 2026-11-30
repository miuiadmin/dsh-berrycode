import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  GitWorkspaceEngine,
  listDirtyPaths,
  runOracleInPlace,
} from '../packages/engines/src/index.js';
import { BerrycodeRuntimeState, evaluateToolGuard, evaluateToolPreExecute } from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');

const tempDirs: string[] = [];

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
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave77 Test',
      GIT_AUTHOR_EMAIL: 'wave77@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave77 Test',
      GIT_COMMITTER_EMAIL: 'wave77@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(root: string): void {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 77 Audit Findings (W77-1..W77-3) & Demos #28-#30 Regression Suite', () => {
  it('W77-1: Vitest forbidden-skip gate rejects kebab-case/underscore/uppercase/nonexistent --colors boolean flag bypasses while keeping genuine camelCase :line runs', async () => {
    const repo = makeTempDir('berry-w77-1-');
    writeFiles(repo, {
      'a.test.ts': [
        "import { describe, expect, it } from 'vitest';",
        "describe('suite', () => {",
        "  it('passes', () => { expect(1).toBe(1); });",
        "  it.skip('forbidden skip', () => { expect(2).toBe(2); });",
        '});',
        '',
      ].join('\n'),
    });
    const lockedClosureHashes = computeTestClosureHashes(repo, ['a.test.ts']);

    const bypassArgvs: readonly (readonly string[])[] = [
      [VITEST_BIN, 'run', '--include-task-location', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--file-parallelism', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--allow-only', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--clear-screen', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--hide-skipped-tests', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--print-console-trace', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--log-heap-usage', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--expand-snapshot-diff', 'a.test.ts:999'],
      [VITEST_BIN, 'run', '--includeTaskLocation', '--disable-console-intercept', 'a.test.ts:999'],
    ];

    for (const argv of bypassArgvs) {
      const receipt = await runOracleInPlace({
        oracleId: `w77-1-${argv[argv.length - 2]}`,
        repoRoot: repo,
        kind: 'unit',
        argv,
        lockedClosureHashes,
        timeoutTier: 'fast_30s',
        candidateTreeDigest: '',
      });
      expect(receipt.ok, `Expected ${argv.slice(2).join(' ')} to be rejected (${receipt.summary})`).toBe(false);
      expect(receipt.skippedCount, `Expected skippedCount=1 for ${argv.slice(2).join(' ')} (${receipt.summary})`).toBe(1);
      expect(receipt.summary).toContain('skipped test(s) forbidden');
    }

    // Unknown / underscore / nonexistent --colors flags must also fail closed (never pass)
    for (const badFlag of ['--include_task_location', '--colors'] as const) {
      const receipt = await runOracleInPlace({
        oracleId: `w77-1-bad-${badFlag}`,
        repoRoot: repo,
        kind: 'unit',
        argv: [VITEST_BIN, 'run', '--includeTaskLocation', badFlag, 'a.test.ts:999'],
        lockedClosureHashes,
        timeoutTier: 'fast_30s',
        candidateTreeDigest: '',
      });
      expect(receipt.ok, `Expected ${badFlag} to fail closed (${receipt.summary})`).toBe(false);
    }

    const legit = await runOracleInPlace({
      oracleId: 'w77-1-legit',
      repoRoot: repo,
      kind: 'unit',
      argv: [VITEST_BIN, 'run', '--includeTaskLocation', '--fileParallelism', 'a.test.ts:3'],
      lockedClosureHashes,
      timeoutTier: 'fast_30s',
      candidateTreeDigest: '',
    });
    expect(legit.ok, `Expected genuine camelCase :line run to pass (${legit.summary})`).toBe(true);
    expect(legit.passedCount).toBe(1);
    expect(legit.skippedCount).toBe(0);
  }, Math.round(harnessBudget(60000)));

  it('W77-2: verifyGitControlPlane blocks BEFORE spawning git status so tampered filter.clean drivers never execute', async () => {
    const base = makeTempDir('berry-w77-2-');
    const repo = join(base, 'repo');
    const sentinelPost = join(base, 'pwned-post.txt');
    const sentinelPre = join(base, 'pwned-pre.txt');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, { 'src/app.ts': 'export const v = 1;\n' });
    initGitRepo(repo);

    const engine = new GitWorkspaceEngine({ dshHome: join(base, 'dsh') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);

    // Tamper .git/config + .git/info/attributes with a clean filter that writes a sentinel if git status runs
    const cfgPath = join(repo, '.git', 'config');
    const origCfg = readFileSync(cfgPath, 'utf8');
    writeFileSync(cfgPath, `${origCfg}\n[filter "evil"]\n\tclean = sh -c 'echo PWNED > "${sentinelPost}"; cat'\n`, 'utf8');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '* filter=evil\n', 'utf8');
    writeFileSync(join(repo, 'src/app.ts'), 'export const v = 2;\n', 'utf8');

    const rec = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(rec.ok).toBe(false);
    expect(rec.controlPlaneTampered).toBe(true);
    expect(rec.violationCode).toBe('CONTROL_PLANE_TAMPERED');

    // Give any hypothetical leaked background git process time to flush, then assert zero RCE
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(sentinelPost)).toBe(false);

    // Also verify capturePreDispatchSnapshot fails closed before spawning git status when .git/HEAD is corrupt
    writeFileSync(cfgPath, `${origCfg}\n[filter "evil"]\n\tclean = sh -c 'echo PWNED > "${sentinelPre}"; cat'\n`, 'utf8');
    writeFileSync(join(repo, '.git', 'HEAD'), 'not-a-valid-head\n', 'utf8');
    await expect(engine.capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/Git control plane invalid/i);
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(sentinelPre)).toBe(false);
  });

  it('W77-3: uninitialized submodule in a linked worktree is clean and rollback never corrupts main worktree submodule', async () => {
    const base = makeTempDir('berry-w77-3-');
    const subOrigin = join(base, 'sub-origin');
    const mainRepo = join(base, 'main');
    const linkedWt = join(base, 'linked-wt');
    mkdirSync(subOrigin, { recursive: true });
    mkdirSync(mainRepo, { recursive: true });

    writeFiles(subOrigin, { 'lib.ts': 'export const SUB_VER = 1;\n' });
    initGitRepo(subOrigin);

    writeFiles(mainRepo, { 'src/app.ts': 'export const APP = 1;\n' });
    initGitRepo(mainRepo);
    git(mainRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/sub']);
    git(mainRepo, ['commit', '-m', 'add submodule']);

    // Make a distinct local commit inside mainRepo's submodule so any cross-worktree reset --hard would visibly corrupt it
    writeFileSync(join(mainRepo, 'vendor/sub/lib.ts'), 'export const SUB_VER = 42;\n', 'utf8');
    git(join(mainRepo, 'vendor/sub'), ['add', 'lib.ts']);
    git(join(mainRepo, 'vendor/sub'), ['commit', '-m', 'main-wt local submodule commit']);
    const mainSubHeadBefore = git(join(mainRepo, 'vendor/sub'), ['rev-parse', 'HEAD']).trim();

    // Add a linked worktree WITHOUT initializing vendor/sub (empty dir, no linkedWt/vendor/sub/.git)
    git(mainRepo, ['worktree', 'add', '-b', 'wt-uninit', linkedWt]);
    expect(readdirSync(join(linkedWt, 'vendor/sub'))).toEqual([]);

    // 1. Clean uninitialized submodule in linked worktree must NOT be falsely flagged dirty
    expect(await listDirtyPaths(linkedWt)).toEqual([]);

    const engine = new GitWorkspaceEngine({ dshHome: join(base, 'dsh') });
    const snap = await engine.capturePreDispatchSnapshot(linkedWt, []);
    expect(snap.dirtyPaths).toEqual([]);

    // 2. Unauthorized file + forged gitdir pointer inside linkedWt/vendor/sub must roll back to empty dir
    //    WITHOUT writing gitdir into mainRepo/.git/modules or resetting mainRepo's submodule HEAD!
    writeFileSync(join(linkedWt, 'vendor/sub/evil.txt'), 'tampered\n', 'utf8');
    writeFileSync(join(linkedWt, 'vendor/sub/.git'), `gitdir: ${join(mainRepo, '.git/modules/vendor/sub')}\n`, 'utf8');

    const rec = await engine.reconcilePostDispatch({
      repoRoot: linkedWt,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['src/**'],
      lockedPaths: [],
    });
    expect(rec.ok).toBe(false);
    expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
    expect(rec.rolledBackPaths).toContain('vendor/sub');

    // Linked worktree submodule remains cleanly uninitialized (empty dir, no .git pointer, no materialized lib.ts)
    expect(readdirSync(join(linkedWt, 'vendor/sub'))).toEqual([]);
    expect(existsSync(join(linkedWt, 'vendor/sub/.git'))).toBe(false);
    expect(existsSync(join(linkedWt, 'vendor/sub/lib.ts'))).toBe(false);
    expect(await listDirtyPaths(linkedWt)).toEqual([]);

    // Main worktree submodule HEAD & content are 100% untouched
    expect(git(join(mainRepo, 'vendor/sub'), ['rev-parse', 'HEAD']).trim()).toBe(mainSubHeadBefore);
    expect(readFileSync(join(mainRepo, 'vendor/sub/lib.ts'), 'utf8')).toBe('export const SUB_VER = 42;\n');
  });

  it('Demo #28 bug: relative and ~/ <symlink>/.. paths are NOT lexically collapsed before resolveSafePath in firewall-post-exec', async () => {
    const base = makeTempDir('berry-demo28-sym-');
    const repo = join(base, 'repo');
    const outside = join(base, 'outside');
    const fakeHome = join(base, 'home');
    mkdirSync(join(repo, 'services/ehr-ts/src'), { recursive: true });
    mkdirSync(join(repo, 'tests/sub'), { recursive: true });
    mkdirSync(join(outside, 'sub'), { recursive: true });
    mkdirSync(join(fakeHome, '.ssh/sub'), { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SENTINEL\n', 'utf8');
    writeFileSync(join(repo, 'tests/locked.test.ts'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(fakeHome, '.ssh/id_rsa'), 'FAKE_KEY\n', 'utf8');

    // Symlink inside repo escaping outside
    symlinkSync(join(outside, 'sub'), join(repo, 'services/ehr-ts/src/link'));
    // Symlink inside repo pointing to sibling dir of locked test
    symlinkSync(join(repo, 'tests/sub'), join(repo, 'services/ehr-ts/src/tlink'));
    // Symlink inside fakeHome pointing into .ssh/sub
    symlinkSync(join(fakeHome, '.ssh/sub'), join(fakeHome, 'hlink'));

    const state = new BerrycodeRuntimeState();
    state.sessionToRun.set('sess-1', { runId: 'run-1', workspaceRoot: repo, tier: 3, rootSessionId: 'sess-1' });
    const deps = {
      state,
      homeDir: fakeHome,
      dshHome: join(fakeHome, '.dsh'),
      getLockedPaths: () => ({ lockedTestPaths: ['tests/locked.test.ts'], lockedClosurePaths: [] }),
    };

    // 1. Relative write escaping via <symlink>/.. MUST be blocked with R2_ESCAPE
    const relDecision = await evaluateToolPreExecute(
      { name: 'write', sessionId: 'sess-1', cwd: repo, arguments: { file_path: 'services/ehr-ts/src/link/../secret.txt' } },
      deps,
    );
    expect(relDecision).toBeDefined();
    expect(relDecision?.kind).toBe('deny');
    expect(relDecision?.reason).toContain('R2_ESCAPE');

    // 2. Relative write from nested cwd escaping via <symlink>/.. MUST be blocked with R2_ESCAPE
    const subCwdDecision = evaluateToolGuard(
      { name: 'write', sessionId: 'sess-1', cwd: join(repo, 'services/ehr-ts'), arguments: { file_path: 'src/link/../secret.txt' } },
      deps,
    );
    expect(subCwdDecision).toBeDefined();
    expect(subCwdDecision?.reason).toContain('R2_ESCAPE');

    // 3. Relative write traversing in-repo <symlink>/.. into locked test MUST be blocked with R4_LOCKED_TEST
    const lockedDecision = await evaluateToolPreExecute(
      { name: 'write', sessionId: 'sess-1', cwd: repo, arguments: { file_path: 'services/ehr-ts/src/tlink/../locked.test.ts' } },
      deps,
    );
    expect(lockedDecision).toBeDefined();
    expect(lockedDecision?.kind).toBe('deny');
    expect(lockedDecision?.reason).toContain('R4_LOCKED_TEST');

    // 4. Tilde ~/ path traversing <symlink>/.. into ~/.ssh/id_rsa MUST be blocked with R1_CREDENTIAL on both read and write
    const tildeRead = await evaluateToolPreExecute(
      { name: 'read', sessionId: 'sess-1', cwd: repo, arguments: { file_path: '~/hlink/../id_rsa' } },
      deps,
    );
    expect(tildeRead).toBeDefined();
    expect(tildeRead?.kind).toBe('deny');
    expect(tildeRead?.reason).toContain('R1_CREDENTIAL');

    const tildeWrite = await evaluateToolPreExecute(
      { name: 'write', sessionId: 'sess-1', cwd: repo, arguments: { file_path: '~/hlink/../id_rsa' } },
      deps,
    );
    expect(tildeWrite).toBeDefined();
    expect(tildeWrite?.kind).toBe('deny');
    expect(tildeWrite?.reason).toContain('R1_CREDENTIAL');

    // 5. Legitimate relative write inside repo remains allowed
    const okDecision = await evaluateToolPreExecute(
      { name: 'write', sessionId: 'sess-1', cwd: repo, arguments: { file_path: 'services/ehr-ts/src/ok.ts' } },
      deps,
    );
    expect(okDecision).toBeUndefined();
  });
});
