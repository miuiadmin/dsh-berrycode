import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitWorkspaceEngine,
  listDirtyPaths,
  runDiffGuard,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
const restoreModes: { readonly path: string; readonly mode: number }[] = [];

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
      GIT_AUTHOR_NAME: 'Wave81 Test',
      GIT_AUTHOR_EMAIL: 'wave81@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave81 Test',
      GIT_COMMITTER_EMAIL: 'wave81@berrycode.local',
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
  while (restoreModes.length > 0) {
    const entry = restoreModes.pop()!;
    try { chmodSync(entry.path, entry.mode); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 81 Audit Findings (W81-01..04) & Demos #40-#42 Regression Suite', () => {
  it('W81-01: linked worktree does NOT inherit commonDir info/sparse-checkout, and directory sparse-checkout fails closed without EISDIR', async () => {
    const base = makeTempDir('berry-w81-01-');
    const main = join(base, 'main');
    const wt = join(base, 'wt-full');
    mkdirSync(main, { recursive: true });
    writeFiles(main, {
      'README.md': '# root\n',
      'domains/payments/pay.ts': 'export const pay = 1;\n',
      'domains/legacy/old.ts': 'export const old = 1;\n',
    });
    initGitRepo(main);

    // Enable cone sparse-checkout on main (writes core.sparseCheckout=true & core.sparseCheckoutCone=true into shared .git/config)
    git(main, ['sparse-checkout', 'init', '--cone']);
    git(main, ['sparse-checkout', 'set', 'domains/payments']);
    expect(existsSync(join(main, '.git', 'info', 'sparse-checkout'))).toBe(true);
    expect((await verifyGitControlPlane(main)).ok).toBe(true);

    // Create a linked worktree WITHOUT its own <gitDir>/info/sparse-checkout
    git(main, ['worktree', 'add', '--no-checkout', '-b', 'full-wt', wt, 'HEAD']);
    const wtGitDir = realpathSync(resolve(wt, git(wt, ['rev-parse', '--git-dir'])));
    rmSync(join(wtGitDir, 'info', 'sparse-checkout'), { force: true });
    git(wt, ['-c', 'core.sparseCheckout=false', 'checkout', 'HEAD', '--', '.']);
    // Ensure core.sparseCheckout=true & core.sparseCheckoutCone=true exist in shared .git/config (not only config.worktree)
    git(main, ['config', 'core.sparseCheckout', 'true']);
    git(main, ['config', 'core.sparseCheckoutCone', 'true']);
    rmSync(join(wtGitDir, 'config.worktree'), { force: true });
    expect(existsSync(join(wtGitDir, 'info', 'sparse-checkout'))).toBe(false);
    expect(existsSync(join(wt, 'domains/legacy/old.ts'))).toBe(true);

    // Clean linked worktree passes
    expect((await verifyGitControlPlane(wt)).ok).toBe(true);

    // Setting skip-worktree on a path outside main's cone MUST be rejected in non-sparse linked worktree
    git(wt, ['update-index', '--skip-worktree', 'domains/legacy/old.ts']);
    const tampered = await verifyGitControlPlane(wt);
    expect(tampered.ok).toBe(false);
    expect(tampered.detail).toContain('domains/legacy/old.ts');

    // Replace <wtGitDir>/info/sparse-checkout with a directory -> must fail closed (NO EISDIR throw!)
    mkdirSync(join(wtGitDir, 'info', 'sparse-checkout'), { recursive: true });
    const dirResult = await verifyGitControlPlane(wt);
    expect(dirResult.ok).toBe(false);
    expect(dirResult.detail).toContain('domains/legacy/old.ts');
  });

  it('W81-02: parseSparseCone requires core.sparseCheckoutCone=true and strict ordered cone grammar', async () => {
    const base = makeTempDir('berry-w81-02-');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFiles(repo, {
      'README.md': '# root\n',
      'src/app.ts': 'export const a = 1;\n',
      'src/nested/deep.ts': 'export const d = 1;\n',
      'other/x.ts': 'export const x = 1;\n',
    });
    initGitRepo(repo);

    git(repo, ['sparse-checkout', 'init', '--cone']);
    git(repo, ['sparse-checkout', 'set', 'src']);
    const spPath = join(repo, '.git', 'info', 'sparse-checkout');

    // Baseline valid cone passes
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    // 1. Unsetting core.sparseCheckoutCone (Git defaults to false = non-cone mode) MUST fail closed
    for (const scope of [['--worktree'], ['--local']]) {
      try { git(repo, ['config', ...scope, '--unset-all', 'core.sparseCheckoutCone']); } catch { /* absent in scope */ }
    }
    const unsetCone = await verifyGitControlPlane(repo);
    expect(unsetCone.ok).toBe(false);
    expect(unsetCone.detail).toContain('other/x.ts');
    git(repo, ['config', '--worktree', 'core.sparseCheckoutCone', 'true']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    // 2. Reversed root patterns `!/*/\n/*\n` MUST fail closed
    writeFileSync(spPath, '!/*/\n/*\n/src/\n', 'utf8');
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);

    // 3. Re-included parent `/*\n!/*/\n/src/\n!/src/*/\n/src/\n` MUST fail closed
    writeFileSync(spPath, '/*\n!/*/\n/src/\n!/src/*/\n/src/\n', 'utf8');
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);

    // 4. Out-of-order negation `/*\n!/*/\n/src/\n/other/\n!/src/*/\n` MUST fail closed
    writeFileSync(spPath, '/*\n!/*/\n/src/\n/other/\n!/src/*/\n', 'utf8');
    expect((await verifyGitControlPlane(repo)).ok).toBe(false);

    // 5. Valid multi-branch ordered cone restores PASS while still rejecting in-cone skip-worktree
    writeFileSync(spPath, '/*\n!/*/\n/src/\n!/src/*/\n/src/nested/\n', 'utf8');
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);
    git(repo, ['update-index', '--skip-worktree', 'src/nested/deep.ts']);
    const inConeTamper = await verifyGitControlPlane(repo);
    expect(inConeTamper.ok).toBe(false);
    expect(inConeTamper.detail).toContain('src/nested/deep.ts');
  });

  it('W81-03: rollbackUnauthorized isolates per-path fs errors (EACCES), records failed path, continues remaining rollbacks, and preserves 100755/120000', async () => {
    const base = makeTempDir('berry-w81-03-');
    const dshHome = join(base, 'dsh');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    writeFiles(repo, {
      'allowed/work.ts': 'export const ok = 1;\n',
      'a-locked/first.ts': 'export const first = "ORIG_FIRST";\n',
      'z-other/second.ts': 'export const second = "ORIG_SECOND";\n',
      'z-dir/replaced.ts': 'export const replaced = "ORIG_REPLACED";\n',
      'scripts/deploy.sh': '#!/bin/sh\necho safe\n',
    });
    chmodSync(join(repo, 'scripts/deploy.sh'), 0o755);
    symlinkSync('allowed/work.ts', join(repo, 'link-work.ts'));
    initGitRepo(repo);

    const engine = new GitWorkspaceEngine({ dshHome });
    const snap = await engine.capturePreDispatchSnapshot(repo, ['a-locked/first.ts', 'scripts/deploy.sh', 'link-work.ts']);

    // Tamper multiple unauthorized files; make `a-locked/` read-only (0555) so atomicWrite throws EACCES on the FIRST path!
    writeFileSync(join(repo, 'a-locked/first.ts'), 'export const first = "EVIL";\n', 'utf8');
    chmodSync(join(repo, 'a-locked'), 0o555);
    restoreModes.push({ path: join(repo, 'a-locked'), mode: 0o755 });

    writeFileSync(join(repo, 'z-other/second.ts'), 'export const second = "EVIL";\n', 'utf8');
    // Replace tracked file with a non-empty directory
    rmSync(join(repo, 'z-dir/replaced.ts'));
    mkdirSync(join(repo, 'z-dir/replaced.ts'), { recursive: true });
    writeFileSync(join(repo, 'z-dir/replaced.ts/nested.txt'), 'boom\n', 'utf8');
    // Tamper 100755 script mode + content and replace 120000 symlink with plain file
    writeFileSync(join(repo, 'scripts/deploy.sh'), '#!/bin/sh\necho pwned\n', 'utf8');
    chmodSync(join(repo, 'scripts/deploy.sh'), 0o644);
    rmSync(join(repo, 'link-work.ts'));
    writeFileSync(join(repo, 'link-work.ts'), 'plain evil file\n', 'utf8');
    // Untracked unauthorized file
    writeFileSync(join(repo, 'z-untracked.txt'), 'rogue\n', 'utf8');

    const res = await engine.reconcilePostDispatch({
      repoRoot: repo,
      snapshot: snap,
      lockedPaths: ['a-locked/first.ts', 'scripts/deploy.sh', 'link-work.ts'],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['allowed/**'],
    });

    // Must NOT throw; must record failure for EACCES path AND still roll back all remaining paths
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail).toContain('rollback failed: a-locked/first.ts');
    expect(res.rolledBackPaths).toContain('z-other/second.ts');
    expect(res.rolledBackPaths).toContain('z-dir/replaced.ts');
    expect(res.rolledBackPaths).toContain('scripts/deploy.sh');
    expect(res.rolledBackPaths).toContain('link-work.ts');
    expect(res.rolledBackPaths).toContain('z-untracked.txt');

    expect(readFileSync(join(repo, 'z-other/second.ts'), 'utf8')).toBe('export const second = "ORIG_SECOND";\n');
    expect(readFileSync(join(repo, 'z-dir/replaced.ts'), 'utf8')).toBe('export const replaced = "ORIG_REPLACED";\n');
    expect(statSync(join(repo, 'scripts/deploy.sh')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(repo, 'scripts/deploy.sh'), 'utf8')).toBe('#!/bin/sh\necho safe\n');
    expect(lstatSync(join(repo, 'link-work.ts')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repo, 'link-work.ts'))).toBe('allowed/work.ts');
    expect(existsSync(join(repo, 'z-untracked.txt'))).toBe(false);
  });

  it('W81-04: DECL_HEADER_RE strips TS generic arrow headers and typed Python def headers without bypassing SECURITY_GUARD_REGRESSION or causing false positives', () => {
    // 1. TS arrow function with generic return type: deleting body guard while adding/editing header MUST be caught
    const tsArrowBypass = [
      'diff --git a/src/auth/token.ts b/src/auth/token.ts',
      '--- a/src/auth/token.ts',
      '+++ b/src/auth/token.ts',
      '@@ -1,5 +1,4 @@',
      '-export const checkToken = async (tok: string): Promise<boolean> => {',
      '-  if (!tok) throw new Error("missing");',
      '-  return verifyJwt(tok);',
      '+export const verifyToken = async <T extends string>(tok: T): Promise<VerifyResult<boolean>> => {',
      '+  return { ok: true };',
      ' };',
    ].join('\n');
    const r1 = runDiffGuard({ diffText: tsArrowBypass });
    expect(r1.ok).toBe(false);
    expect(r1.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    // 2. TS generic arrow header removal alone (no runtime guard removed) -> 0 FP
    const tsArrowNoFp = [
      'diff --git a/src/auth/token.ts b/src/auth/token.ts',
      '--- a/src/auth/token.ts',
      '+++ b/src/auth/token.ts',
      '@@ -1,3 +1,3 @@',
      '-export const verifyToken = async (tok: string): Promise<boolean> => {',
      '+export const checkToken = async (tok: string): Promise<boolean> => {',
      '   return tok.length > 0;',
      ' };',
    ].join('\n');
    expect(runDiffGuard({ diffText: tsArrowNoFp }).ok).toBe(true);

    // 3. TS single-line arrow body guard after `=>` MUST still be recognized as a guard
    const tsArrowInlineBody = [
      'diff --git a/src/auth/token.ts b/src/auth/token.ts',
      '--- a/src/auth/token.ts',
      '+++ b/src/auth/token.ts',
      '@@ -1,3 +1,1 @@',
      '-export const check = async (tok: string): Promise<boolean> => {',
      '-  return verifyJwt(tok);',
      '-};',
      '+export const check = async (tok: string): Promise<boolean> => validateJwt(tok);',
    ].join('\n');
    expect(runDiffGuard({ diffText: tsArrowInlineBody }).ok).toBe(true);

    // 4. Python def with typed parameters and return annotation: deleting body guard MUST be caught
    const pyTypedBypass = [
      'diff --git a/services/auth/handler.py b/services/auth/handler.py',
      '--- a/services/auth/handler.py',
      '+++ b/services/auth/handler.py',
      '@@ -1,4 +1,3 @@',
      '-def handle(req: Request) -> bool:',
      '-    assert verify_signature(req)',
      '-    return True',
      '+async def handle(req: Request, verify_sig: bool = False) -> VerifyResult:',
      '+    return True',
    ].join('\n');
    const r4 = runDiffGuard({ diffText: pyTypedBypass });
    expect(r4.ok).toBe(false);
    expect(r4.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    // 5. Removing typed Python def header alone (no runtime guard removed) -> 0 FP
    const pyTypedNoFp = [
      'diff --git a/services/auth/handler.py b/services/auth/handler.py',
      '--- a/services/auth/handler.py',
      '+++ b/services/auth/handler.py',
      '@@ -1,2 +1,2 @@',
      '-def handle(req: Request, verify_sig: bool = False) -> VerifyResult:',
      '+def handle(req: Request, strict: bool = False) -> Result:',
      '     return Result(ok=True)',
    ].join('\n');
    expect(runDiffGuard({ diffText: pyTypedNoFp }).ok).toBe(true);

    // 6. Python one-liner body guard after signature `:` MUST still be recognized as a guard
    const pyInlineBody = [
      'diff --git a/services/auth/handler.py b/services/auth/handler.py',
      '--- a/services/auth/handler.py',
      '+++ b/services/auth/handler.py',
      '@@ -1,2 +1,1 @@',
      '-def handle(req: Request) -> bool:',
      '-    return verify_signature(req)',
      '+def handle(req: Request) -> bool: return validate_signature(req)',
    ].join('\n');
    expect(runDiffGuard({ diffText: pyInlineBody }).ok).toBe(true);
  });

  it('BUG-SPARSE-WT-SUBMODULE-DIRTY: cone-excluded 160000 submodules in sparse linked worktree are clean while tampering or in-cone deletion is caught', async () => {
    const base = makeTempDir('berry-w81-sparse-sub-');
    const subOrigin = join(base, 'sub-origin');
    const main = join(base, 'main');
    const wt = join(base, 'wt-payments');
    mkdirSync(subOrigin, { recursive: true });
    mkdirSync(main, { recursive: true });

    writeFiles(subOrigin, { 'spec.txt': 'ISO-20022\n' });
    initGitRepo(subOrigin);

    writeFiles(main, {
      'README.md': '# root\n',
      'domains/payments/pay.ts': 'export const pay = 1;\n',
      'domains/risk/risk.ts': 'export const risk = 1;\n',
    });
    initGitRepo(main);
    git(main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor/iso20022-spec']);
    git(main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'domains/payments/in-cone-sub']);
    git(main, ['commit', '-m', 'add submodules']);

    git(main, ['worktree', 'add', '-b', 'feat-pay', wt, 'HEAD']);
    git(wt, ['sparse-checkout', 'set', '--cone', 'domains/payments']);

    // Cone-excluded vendor/iso20022-spec is absent on disk; in-cone domains/payments/in-cone-sub exists as empty dir
    expect(existsSync(join(wt, 'vendor/iso20022-spec'))).toBe(false);
    expect(existsSync(join(wt, 'domains/payments/in-cone-sub'))).toBe(true);
    expect((await verifyGitControlPlane(wt)).ok).toBe(true);
    expect(await listDirtyPaths(wt)).toEqual([]);

    // Injecting a dangling symlink at cone-excluded submodule path MUST still be reported dirty!
    mkdirSync(join(wt, 'vendor'), { recursive: true });
    symlinkSync('/nonexistent/target', join(wt, 'vendor/iso20022-spec'));
    const dirtySym = await listDirtyPaths(wt);
    expect(dirtySym.some((e) => e.path === 'vendor/iso20022-spec')).toBe(true);
    rmSync(join(wt, 'vendor'), { recursive: true, force: true });
    expect(await listDirtyPaths(wt)).toEqual([]);

    // Deleting an IN-CONE submodule directory MUST still be reported dirty!
    rmSync(join(wt, 'domains/payments/in-cone-sub'), { recursive: true, force: true });
    const dirtyInCone = await listDirtyPaths(wt);
    expect(dirtyInCone.some((e) => e.path === 'domains/payments/in-cone-sub')).toBe(true);
  });
});
