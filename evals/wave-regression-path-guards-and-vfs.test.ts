/**
 * Grouped wave-regression suite: path guards, sparse-checkout grammars, in-memory
 * TS project-reference builds, and closure/tsconfig hashing.
 *
 * Consolidated from the per-wave audit/demo regression files (Wave 107):
 *   - wave81-audit-and-demo40-42-regression (W81-01..04, BUG-SPARSE-WT-SUBMODULE-DIRTY)
 *   - wave83-audit-and-demo46-48-regression (W83-01..03, Demo #46 bugs 1-5, Demo #47 bugs 6-7)
 *   - wave84-audit-and-demo49-51-regression (W84-01..07)
 *
 * Every test body below is carried over verbatim from its wave file (no assertion
 * was weakened or removed). Only the shared harness was unified. The concern is
 * the *path* surface: sparse-checkout cone parsing, linked-worktree inheritance,
 * git mv/rm index reconciliation, VFS project-reference builds, tsconfig extends
 * resolution, and surrogate-safe truncation of prewarm/recovery payloads.
 */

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
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeTestClosureHashes,
  ContextPrewarmerEngine,
  detectNativeAnalyzers,
  extractPublicExports,
  GitWorkspaceEngine,
  listDirtyPaths,
  PREWARM_PACK_MAX_BYTES,
  RECOVERY_BRIEFING_MAX_BYTES,
  recoverCrashNonDestructively,
  runDiffGuard,
  runNativeAnalyzers,
  SqliteStateStore,
  verifyGitControlPlane,
  verifyTestClosureHashes,
} from '../packages/engines/src/index.js';
import {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  createBerryToolDefinitions,
} from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const REAL_TS_PKG_DIR = realpathSync(resolve(REPO_ROOT, 'node_modules/typescript'));
const REAL_TS_BIN = join(REAL_TS_PKG_DIR, 'bin', 'tsc');
const REAL_TS_NODE_MODULES = dirname(REAL_TS_PKG_DIR);
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const tempDirs: string[] = [];
/** File modes changed by a test, restored before the temp dirs are removed. */
const restoreModes: { readonly path: string; readonly mode: number }[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave Regression Test',
      GIT_AUTHOR_EMAIL: 'wave-regression@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave Regression Test',
      GIT_COMMITTER_EMAIL: 'wave-regression@berrycode.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(root: string): string {
  git(root, ['init', '-b', 'main']);
  git(root, ['add', '-A']);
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

describe("path guards, sparse-checkout grammars, and rollback index reconciliation", () => {
  // ------------------------------------------------------------------
  // absorbed from wave81-audit-and-demo40-42-regression (5 tests)
  // ------------------------------------------------------------------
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

  // ------------------------------------------------------------------
  // absorbed from wave83-audit-and-demo46-48-regression (9 tests)
  // ------------------------------------------------------------------
  it('W83-01: composite TS project references run via in-memory VFS SolutionBuilder with ZERO disk writes (even with external outDir)', async () => {
      const outer = makeTempDir('w83-01-outer-');
      const repo = join(outer, 'repo');
      const externalOut = join(outer, 'escaped-out');
      mkdirSync(repo, { recursive: true });

      writeFiles(repo, {
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            declaration: true,
          },
        }, null, 2),
        'packages/core/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
          compilerOptions: { composite: true, rootDir: 'src', outDir: '../../../escaped-out/core' },
          include: ['src/**/*.ts'],
        }, null, 2),
        'packages/billing/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
          compilerOptions: { composite: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
          references: [{ path: '../core' }],
        }, null, 2),
        'packages/core/src/index.ts': 'export function fee(n: number): number { return n * 2; }\n',
        'packages/billing/src/index.ts': 'import { fee } from "../../core/src/index.js";\nexport const total: number = fee(5);\n',
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './packages/core' }, { path: './packages/billing' }],
        }, null, 2),
      });
      initGitRepo(repo);
      mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
      symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));

      const specs = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
      const tscSpec = specs.find((s) => s.name === 'tsc');
      expect(tscSpec?.command).toBe('node');
      expect(tscSpec?.args).not.toContain('-b');

      // Clean pass must create ZERO files inside repo or in externalOut!
      const clean = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
      expect(clean.ok).toBe(true);
      expect(clean.findings).toEqual([]);
      expect(existsSync(externalOut)).toBe(false);
      expect(existsSync(join(repo, 'packages/billing/dist'))).toBe(false);
      expect(git(repo, ['status', '--porcelain', '--ignored=no']).replace(/^\?\? node_modules\/\n?/, '')).toBe('');

      // Cross-package type error caught without emitting any files to disk
      writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): string { return String(n); }\n', 'utf8');
      const broken = await runNativeAnalyzers(repo, ['packages/core/src/index.ts', 'packages/billing/src/index.ts']);
      expect(broken.ok).toBe(false);
      expect(broken.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
      expect(existsSync(externalOut)).toBe(false);
      expect(existsSync(join(repo, 'packages/billing/dist'))).toBe(false);
    });

  it('W83-02: unauthorized `git rm --cached` on clean tracked & locked files restores index AND keeps files intact on disk', async () => {
      const repo = makeTempDir('w83-02-');
      const lockedContent = 'export const LOCKED = "keep-me-forever";\n';
      const cleanContent = 'export const CLEAN = "keep-me-too";\n';
      writeFiles(repo, {
        'src/allowed.ts': 'export const a = 1;\n',
        'src/locked.ts': lockedContent,
        'src/clean.ts': cleanContent,
      });
      initGitRepo(repo);

      const engine = new GitWorkspaceEngine();
      const snap = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);

      // Unauthorized agent runs `git rm --cached` on both locked and clean out-of-lease files
      git(repo, ['rm', '--cached', 'src/locked.ts', 'src/clean.ts']);
      expect(existsSync(join(repo, 'src/locked.ts'))).toBe(true);
      expect(existsSync(join(repo, 'src/clean.ts'))).toBe(true);

      const res = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snap,
        allowedWriteGlobs: ['src/allowed.ts'],
        lockedPaths: ['src/locked.ts'],
        forbiddenGlobs: [],
      });

      expect(res.ok).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.detail).not.toContain('rollback failed');
      expect(res.rolledBackPaths).toEqual(['src/clean.ts', 'src/locked.ts']);
      expect(existsSync(join(repo, 'src/locked.ts'))).toBe(true);
      expect(existsSync(join(repo, 'src/clean.ts'))).toBe(true);
      expect(readFileSync(join(repo, 'src/locked.ts'), 'utf8')).toBe(lockedContent);
      expect(readFileSync(join(repo, 'src/clean.ts'), 'utf8')).toBe(cleanContent);
      expect(git(repo, ['status', '--porcelain'])).toBe('');
    });

  it('W83-03: pre-dispatch staged `git mv` preserves deleted orig in index when unauthorized agent resurrects orig via checkout or add', async () => {
      const repo = makeTempDir('w83-03-');
      writeFiles(repo, {
        'src/allowed.ts': 'export const a = 1;\n',
        'src/old.ts': 'export const orig = 42;\n',
      });
      initGitRepo(repo);

      // Human has a pre-dispatch staged rename: `git mv src/old.ts src/renamed.ts`
      git(repo, ['mv', 'src/old.ts', 'src/renamed.ts']);
      expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');

      const engine = new GitWorkspaceEngine();

      // Case A: Unauthorized agent resurrects `src/old.ts` via `git checkout HEAD -- src/old.ts`
      const snapA = await engine.capturePreDispatchSnapshot(repo, []);
      git(repo, ['checkout', 'HEAD', '--', 'src/old.ts']);
      const resA = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snapA,
        allowedWriteGlobs: ['src/allowed.ts'],
        lockedPaths: [],
        forbiddenGlobs: [],
      });
      expect(resA.ok).toBe(false);
      expect(resA.detail).not.toContain('rollback failed');
      expect(existsSync(join(repo, 'src/old.ts'))).toBe(false);
      expect(existsSync(join(repo, 'src/renamed.ts'))).toBe(true);
      expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');

      // Case B: Unauthorized agent writes and stages `src/old.ts` via `git add src/old.ts`
      const snapB = await engine.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'src/old.ts'), 'export const resurrected = true;\n', 'utf8');
      git(repo, ['add', 'src/old.ts']);
      const resB = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snapB,
        allowedWriteGlobs: ['src/allowed.ts'],
        lockedPaths: [],
        forbiddenGlobs: [],
      });
      expect(resB.ok).toBe(false);
      expect(resB.detail).not.toContain('rollback failed');
      expect(existsSync(join(repo, 'src/old.ts'))).toBe(false);
      expect(existsSync(join(repo, 'src/renamed.ts'))).toBe(true);
      expect(git(repo, ['status', '--porcelain'])).toBe('R  src/old.ts -> src/renamed.ts');
    });

  it('Demo #46 Bugs 1 & 2: ContextPrewarmer surrogate-safe export truncation + non-ASCII FTS tokenization', async () => {
      const repo = makeTempDir('w83-prewarm-');
      const dbPath = join(makeTempDir('w83-prewarm-db-'), 'state.db');

      // Place a 4-byte emoji ('🎓') straddling UTF-16 indices 94-95 of the extracted signature
      const prefix = 'export function gradeCourseWithVeryLongSignatureName(';
      const padLen = 94 - prefix.length;
      const emojiExport = `${prefix}${'a'.repeat(padLen)}🎓🏆: string): number { return 1; }\n`;
      writeFiles(repo, {
        'src/emoji-export.ts': emojiExport,
        '课程/评分.ts': 'export function score(x: number): number { return x; }\n',
        'دورة/تقييم.ts': 'export function arScore(x: number): number { return x; }\n',
      });
      initGitRepo(repo);

      const extracted = extractPublicExports(emojiExport);
      expect(extracted.length).toBe(1);
      expect(LONE_SURROGATE_RE.test(extracted[0]!)).toBe(false);
      expect(extracted[0]!).not.toContain('\uFFFD');

      const store = SqliteStateStore.open({ dbPath });
      try {
        const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
        prewarmer.recordGreenExports(repo, ['src/emoji-export.ts']);
        const catalog = prewarmer.compileSliceReuseCatalog('run-1');
        expect(LONE_SURROGATE_RE.test(catalog)).toBe(false);
        expect(catalog).not.toContain('\uFFFD');

        store.upsertLedgerNote(repo, {
          noteId: 'ruling:zh-1',
          kind: 'ruling_precedent',
          scopePath: '课程/评分.ts',
          title: '中文课程评分规则',
          summary: '中文评分必须四舍五入并保留有效区间',
          status: 'active',
        });
        store.upsertLedgerNote(repo, {
          noteId: 'ruling:ar-1',
          kind: 'ruling_precedent',
          scopePath: 'دورة/تقييم.ts',
          title: 'قواعد التقييم',
          summary: 'التحقق من درجات الدورة',
          status: 'active',
        });

        const zhPack = await prewarmer.buildSubagentPack({
          repoRoot: repo,
          runId: 'run-1',
          unitId: '课程-评分',
          targetPaths: ['课程/评分.ts'],
          maxBytes: PREWARM_PACK_MAX_BYTES,
        });
        expect(zhPack.relevantNotes.length).toBeGreaterThan(0);
        expect(zhPack.relevantNotes.some((n) => n.includes('中文课程评分规则'))).toBe(true);
        expect(LONE_SURROGATE_RE.test(JSON.stringify(zhPack))).toBe(false);

        const arPack = await prewarmer.buildSubagentPack({
          repoRoot: repo,
          runId: 'run-1',
          unitId: 'دورة-تقييم',
          targetPaths: ['دورة/تقييم.ts'],
          maxBytes: PREWARM_PACK_MAX_BYTES,
        });
        expect(arPack.relevantNotes.length).toBeGreaterThan(0);
        expect(arPack.relevantNotes.some((n) => n.includes('قواعد التقييم'))).toBe(true);
      } finally {
        store.close();
      }
    });

  it('Demo #46 Bug 3: fitRecoveryBriefing strictly caps overlong activeUnitId/runId/crashRef <= 1,536B with zero lone surrogates', async () => {
      const repo = makeTempDir('w83-forensics-');
      writeFiles(repo, { 'src/a.ts': 'export const a = 1;\n' });
      initGitRepo(repo);

      const plan = await recoverCrashNonDestructively({
        repoRoot: repo,
        runId: `run-${'🚀'.repeat(200)}`,
        state: 'EXECUTING',
        activeUnitId: '🎓'.repeat(420),
        managedPaths: [],
        preRunWipPaths: [],
        lastEventsSummary: ['short'],
        isPidAlive: () => false,
      });

      const json = JSON.stringify(plan.briefing);
      expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
      expect(LONE_SURROGATE_RE.test(json)).toBe(false);
      expect(json).not.toContain('\uFFFD');
    });

  it('Demo #46 Bug 4: computeTestClosureHashes follows multi-level & array tsconfig.json `extends` chains outside ancestor dirs', () => {
      const repo = makeTempDir('w83-closure-tsconfig-');
      writeFiles(repo, {
        'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
        'config/tsconfig.strict.json': '// JSONC comment\n{\n  "extends": "../tsconfig.base.json",\n  "compilerOptions": { "noUncheckedIndexedAccess": true, },\n}\n',
        'config/tsconfig.extra.json': JSON.stringify({ compilerOptions: { noImplicitOverride: true } }, null, 2),
        'packages/lms-assessment/tsconfig.json': JSON.stringify({
          extends: ['../../config/tsconfig.strict', '../../config/tsconfig.extra.json'],
        }, null, 2),
        'packages/lms-assessment/tests/assessment.test.ts': 'export const ok = true;\n',
      });

      const hashes = computeTestClosureHashes(repo, ['packages/lms-assessment/tests/assessment.test.ts']);
      expect(hashes).toHaveProperty('packages/lms-assessment/tsconfig.json');
      expect(hashes).toHaveProperty('config/tsconfig.strict.json');
      expect(hashes).toHaveProperty('config/tsconfig.extra.json');
      expect(hashes).toHaveProperty('tsconfig.base.json');
    });

  it('Demo #46 Bug 5: berry_step(record_ruling) & berry_recall(record_debt) truncate 4-byte emoji boundaries without lone surrogates or U+FFFD', async () => {
      const repo = makeTempDir('w83-tools-surrogate-');
      const dbPath = join(makeTempDir('w83-tools-db-'), 'state.db');
      writeFiles(repo, { '课程/评分.ts': 'export const x = 1;\n' });
      const headSha = initGitRepo(repo);

      const store = SqliteStateStore.open({ dbPath });
      try {
        const state = new BerrycodeRuntimeState();
        const service = new BerrycodeServiceImpl(state);
        const runId = 'run-surrogate-46';
        store.createRun({
          runId,
          workspaceRoot: repo,
          ownerSessionId: 'sess-1',
          ownerPid: process.pid,
          leaseMs: 60_000,
          tier: 3,
          state: 'EXECUTING',
          originalObjective: 'test surrogate summary',
          baseCommitSha: headSha,
        });
        state.stores.set(repo, store);
        state.latchSessionRun('sess-1', runId, repo, 3);

        const defs = createBerryToolDefinitions(service, state);
        const stepTool = defs.find((d) => d.name === 'berry_step')!;
        const recallTool = defs.find((d) => d.name === 'berry_recall')!;
        const straddle = `${'r'.repeat(399)}🎓🏆📝中文`;
        const exec = { agent: { id: 'lead', sessionId: 'sess-1', workspaceRoot: repo } };

        const rulingOut = JSON.parse((await stepTool.execute({ action: 'record_ruling', scopePath: '课程/评分.ts', title: 'Ruling', summary: straddle }, exec)).content) as { ok: boolean; noteId: string };
        expect(rulingOut.ok).toBe(true);
        const rulingNote = store.listLedgerNotes(repo, 'ruling_precedent').find((n) => n.noteId === rulingOut.noteId)!;
        expect(LONE_SURROGATE_RE.test(rulingNote.summary)).toBe(false);
        expect(rulingNote.summary).not.toContain('\uFFFD');
        expect(Buffer.byteLength(rulingNote.summary, 'utf8')).toBeLessThanOrEqual(400);

        const debtOut = JSON.parse((await recallTool.execute({ action: 'record_debt', scopePath: '课程/评分.ts', title: 'Debt', summary: straddle, ceiling: 'max 1', upgradePlan: 'fix' }, exec)).content) as { ok: boolean; noteId: string };
        expect(debtOut.ok).toBe(true);
        const debtNote = store.listLedgerNotes(repo, 'debt').find((n) => n.noteId === debtOut.noteId)!;
        expect(LONE_SURROGATE_RE.test(debtNote.summary)).toBe(false);
        expect(debtNote.summary).not.toContain('\uFFFD');
        expect(Buffer.byteLength(debtNote.summary, 'utf8')).toBeLessThanOrEqual(400);
      } finally {
        store.close();
      }
    });

  it('Demo #47 Bug 6: cross-lease `git mv <locked> <allowed>` rolls back BOTH locked orig AND renamed dest cleanly', async () => {
      const repo = makeTempDir('w83-git-mv-cross-');
      const canaryBody = 'export const CANARY = "locked-rule";\n';
      writeFiles(repo, {
        'rules/locked/canary_rule.ts': canaryBody,
        'rules/detection/ok.ts': 'export const ok = 1;\n',
      });
      initGitRepo(repo);

      const engine = new GitWorkspaceEngine();
      const snap = await engine.capturePreDispatchSnapshot(repo, ['rules/locked/canary_rule.ts']);

      git(repo, ['mv', 'rules/locked/canary_rule.ts', 'rules/detection/canary_moved.ts']);
      const res = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snap,
        allowedWriteGlobs: ['rules/detection/**'],
        lockedPaths: ['rules/locked/canary_rule.ts'],
        forbiddenGlobs: [],
      });

      expect(res.ok).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.detail).not.toContain('rollback failed');
      expect(existsSync(join(repo, 'rules/locked/canary_rule.ts'))).toBe(true);
      expect(readFileSync(join(repo, 'rules/locked/canary_rule.ts'), 'utf8')).toBe(canaryBody);
      expect(existsSync(join(repo, 'rules/detection/canary_moved.ts'))).toBe(false);
      expect(git(repo, ['status', '--porcelain'])).toBe('');
    });

  it('Demo #47 Bug 7: runDiffGuard catches SECURITY_GUARD_REGRESSION across `git mv` rename from security path to benign path', () => {
      const renameBypassDiff = [
        'diff --git a/rules/auth/siem_token_guard.ts b/rules/detection/token_helper_util.ts',
        'similarity index 65%',
        'rename from rules/auth/siem_token_guard.ts',
        'rename to rules/detection/token_helper_util.ts',
        '--- a/rules/auth/siem_token_guard.ts',
        '+++ b/rules/detection/token_helper_util.ts',
        '@@ -1,4 +1,3 @@',
        ' export function enforce(req: { signatureValid: boolean; tenantId: string }): string {',
        '-  if (!req.signatureValid) throw new Error("unauthorized");',
        '   return req.tenantId;',
        ' }',
        '',
      ].join('\n');

      const report = runDiffGuard({ diffText: renameBypassDiff });
      expect(report.ok).toBe(false);
      expect(report.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      // Custom securityCriticalGlobs matching only the `rename from` path must also catch it
      const customGlobReport = runDiffGuard({
        diffText: renameBypassDiff.replace(/rules\/auth\/siem_token_guard\.ts/g, 'rules/custom_vault/check.ts'),
        securityCriticalGlobs: ['rules/custom_vault/**'],
      });
      expect(customGlobReport.ok).toBe(false);
      expect(customGlobReport.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

      // Clean R100 rename of a security file with zero removed guards must pass cleanly (0 FP)
      const cleanRenameDiff = [
        'diff --git a/rules/auth/siem_token_guard.ts b/rules/detection/token_helper_util.ts',
        'similarity index 100%',
        'rename from rules/auth/siem_token_guard.ts',
        'rename to rules/detection/token_helper_util.ts',
        '',
      ].join('\n');
      expect(runDiffGuard({ diffText: cleanRenameDiff }).ok).toBe(true);
    });

  // ------------------------------------------------------------------
  // absorbed from wave84-audit-and-demo49-51-regression (7 tests)
  // ------------------------------------------------------------------
  it('W84-01: TS_VFS_BUILD_SCRIPT loads typescript via pnpm-style shell shim (target path & NODE_PATH) outside monorepo', async () => {
      for (const mode of ['target-path', 'node-path'] as const) {
        const repo = makeTempDir(`w84-01-${mode}-`);
        writeFiles(repo, {
          'package.json': JSON.stringify({ name: `w84-01-${mode}`, private: true }, null, 2),
          'tsconfig.json': JSON.stringify({
            files: [],
            references: [{ path: './packages/core' }, { path: './packages/app' }],
          }, null, 2),
          'packages/core/tsconfig.json': JSON.stringify({
            compilerOptions: { composite: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
            include: ['src/**/*.ts'],
          }, null, 2),
          'packages/app/tsconfig.json': JSON.stringify({
            compilerOptions: { composite: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
            include: ['src/**/*.ts'],
            references: [{ path: '../core' }],
          }, null, 2),
          'packages/core/src/index.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
          'packages/app/src/index.ts': "import { add } from '../../core/src/index';\nexport const total: number = add(2, 3);\n",
        });

        const shimPath = join(repo, 'node_modules', '.bin', 'tsc');
        mkdirSync(dirname(shimPath), { recursive: true });
        const shimBody = mode === 'target-path'
          ? `#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "${REAL_TS_BIN}" "$@"\n`
          : `#!/bin/sh\nNODE_PATH="${REAL_TS_NODE_MODULES}:$NODE_PATH"\nexport NODE_PATH\nexec node -e "require('typescript/bin/tsc')" "$@"\n`;
        writeFileSync(shimPath, shimBody, 'utf8');
        chmodSync(shimPath, 0o755);

        const cleanRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
        const tscFindings = cleanRep.findings.filter((f) => f.analyzer === 'tsc');
        expect(tscFindings, `${mode} clean build should pass without MODULE_NOT_FOUND`).toEqual([]);
        expect(cleanRep.ok).toBe(true);
        expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
        expect(existsSync(join(repo, 'packages/app/dist'))).toBe(false);

        // Inject cross-reference type error and verify VFS SolutionBuilder catches TS2322
        writeFileSync(
          join(repo, 'packages/app/src/index.ts'),
          "import { add } from '../../core/src/index';\nexport const total: string = add(2, 3);\n",
          'utf8',
        );
        const errRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
        expect(errRep.ok).toBe(false);
        expect(errRep.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
        expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
      }
    });

  it('W84-02: TS_VFS_BUILD_SCRIPT canonicalizes symlinked workspace ancestors and sys.realpath so clean-dist workspace refs resolve in VFS', async () => {
      const repo = makeTempDir('w84-02-ws-symlink-');
      writeFiles(repo, {
        'package.json': JSON.stringify({ name: 'w84-02-ws', private: true }, null, 2),
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './packages/core' }, { path: './packages/app' }],
        }, null, 2),
        'packages/core/package.json': JSON.stringify({
          name: '@scope/core',
          version: '1.0.0',
          type: 'module',
          types: './dist/index.d.ts',
          exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
        }, null, 2),
        'packages/core/tsconfig.json': JSON.stringify({
          compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
        }, null, 2),
        'packages/core/src/index.ts': 'export function formatAmount(cents: number): string { return `${cents}`; }\n',
        'packages/app/package.json': JSON.stringify({
          name: '@scope/app',
          version: '1.0.0',
          type: 'module',
          dependencies: { '@scope/core': 'workspace:*' },
        }, null, 2),
        'packages/app/tsconfig.json': JSON.stringify({
          compilerOptions: { composite: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, skipLibCheck: true, declaration: true, rootDir: 'src', outDir: 'dist' },
          include: ['src/**/*.ts'],
          references: [{ path: '../core' }],
        }, null, 2),
        'packages/app/src/index.ts': "import { formatAmount } from '@scope/core';\nexport const label: string = formatAmount(42);\n",
      });

      // Wire .bin/tsc and workspace symlink packages/app/node_modules/@scope/core -> ../../../core (with NO dist/ on disk!)
      mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
      symlinkSync(REAL_TS_BIN, join(repo, 'node_modules', '.bin', 'tsc'));
      mkdirSync(join(repo, 'packages/app/node_modules/@scope'), { recursive: true });
      symlinkSync('../../../core', join(repo, 'packages/app/node_modules/@scope/core'));

      const cleanRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
      expect(cleanRep.ok, `Unexpected TS2307/diagnostics: ${JSON.stringify(cleanRep.findings)}`).toBe(true);
      expect(cleanRep.findings.filter((f) => f.analyzer === 'tsc')).toEqual([]);
      expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);

      // Mutate downstream call to mismatch upstream type and confirm TS2345 is caught through symlinked workspace package
      writeFileSync(
        join(repo, 'packages/app/src/index.ts'),
        "import { formatAmount } from '@scope/core';\nexport const label: string = formatAmount('not-a-number');\n",
        'utf8',
      );
      const badRep = await runNativeAnalyzers(repo, ['packages/app/src/index.ts']);
      expect(badRep.ok).toBe(false);
      expect(badRep.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2345'))).toBe(true);
      expect(existsSync(join(repo, 'packages/core/dist'))).toBe(false);
    });

  it('W84-03: reconcilePostDispatch rolls back orphan destination on two-step git mv (orig -> prevDest pre-staged, prevDest -> allowed dest in dispatch)', async () => {
      const repo = makeTempDir('w84-03-twostep-mv-');
      const dshHome = makeTempDir('w84-03-dsh-');
      writeFiles(repo, {
        'locked/orig.ts': 'export const secret = 1;\n',
        'allowed/keep.ts': 'export const ok = true;\n',
      });
      initGitRepo(repo);

      // Step 1 (pre-dispatch human WIP): git mv locked/orig.ts locked/prev-dest.ts
      git(repo, ['mv', 'locked/orig.ts', 'locked/prev-dest.ts']);

      const engine = new GitWorkspaceEngine({ dshHome });
      const snap = await engine.capturePreDispatchSnapshot(repo, []);

      // Step 2 (unauthorized dispatch): git mv locked/prev-dest.ts allowed/orphan-dest.ts
      git(repo, ['mv', 'locked/prev-dest.ts', 'allowed/orphan-dest.ts']);

      const rec = await engine.reconcilePostDispatch({
        repoRoot: repo,
        snapshot: snap,
        allowedWriteGlobs: ['allowed/**'],
        lockedPaths: [],
        forbiddenGlobs: [],
      });

      expect(rec.ok).toBe(false);
      expect(rec.violationCode).toBe('FIREWALL_BLOCKED');
      expect(rec.detail).toContain('R2_RENAME_DEST(locked/prev-dest.ts -> allowed/orphan-dest.ts)');
      expect(rec.rolledBackPaths).toContain('locked/prev-dest.ts');
      expect(rec.rolledBackPaths).toContain('allowed/orphan-dest.ts');

      // Disk & index must be restored to pre-dispatch state: prev-dest present, orphan-dest deleted, orig absent
      expect(existsSync(join(repo, 'locked/prev-dest.ts'))).toBe(true);
      expect(readFileSync(join(repo, 'locked/prev-dest.ts'), 'utf8')).toBe('export const secret = 1;\n');
      expect(existsSync(join(repo, 'allowed/orphan-dest.ts'))).toBe(false);
      expect(existsSync(join(repo, 'locked/orig.ts'))).toBe(false);

      const status = git(repo, ['status', '--porcelain']);
      expect(status).toContain('R  locked/orig.ts -> locked/prev-dest.ts');
      expect(status).not.toContain('allowed/orphan-dest.ts');
    });

  it('W84-04: followTs hashes non-relative workspace & in-repo node_modules tsconfig extends (direct, .json, exports, tsconfig, main) and catches tampering', () => {
      const repo = makeTempDir('w84-04-ts-pkg-extends-');
      writeFiles(repo, {
        'packages/tsconfig/package.json': JSON.stringify({
          name: '@org/tsconfig',
          exports: { '.': './bare-entry.json', './strict': { default: './configs/strict.json' } },
        }, null, 2),
        'packages/tsconfig/base.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
        'packages/tsconfig/bare-entry.json': JSON.stringify({ extends: './base.json' }, null, 2),
        'packages/tsconfig/configs/strict.json': JSON.stringify({ compilerOptions: { noImplicitAny: true } }, null, 2),
        'node_modules/@tsconfig/node22/tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022' } }, null, 2),
        'node_modules/legacy-cfg/package.json': JSON.stringify({ name: 'legacy-cfg', tsconfig: './custom.json' }, null, 2),
        'node_modules/legacy-cfg/custom.json': JSON.stringify({ compilerOptions: { isolatedModules: true } }, null, 2),
        'packages/app/tsconfig.json': JSON.stringify({
          extends: ['@org/tsconfig', '@org/tsconfig/strict', '@tsconfig/node22/tsconfig.json', 'legacy-cfg'],
        }, null, 2),
        'packages/app/app.test.ts': 'export const ok = true;\n',
      });

      mkdirSync(join(repo, 'node_modules/@org'), { recursive: true });
      symlinkSync('../../packages/tsconfig', join(repo, 'node_modules/@org/tsconfig'));

      const hashes = computeTestClosureHashes(repo, ['packages/app/app.test.ts']);
      expect(hashes['packages/tsconfig/bare-entry.json']).toBeTruthy();
      expect(hashes['packages/tsconfig/base.json']).toBeTruthy();
      expect(hashes['packages/tsconfig/configs/strict.json']).toBeTruthy();
      expect(hashes['node_modules/@tsconfig/node22/tsconfig.json']).toBeTruthy();
      expect(hashes['node_modules/legacy-cfg/custom.json']).toBeTruthy();
      expect(Object.values(hashes)).not.toContain('SYMLINK_ESCAPE');

      expect(verifyTestClosureHashes(repo, hashes).ok).toBe(true);

      // Tamper with workspace extended config -> verifyTestClosureHashes MUST catch it
      writeFileSync(join(repo, 'packages/tsconfig/base.json'), JSON.stringify({ compilerOptions: { strict: false } }), 'utf8');
      const tampered = verifyTestClosureHashes(repo, hashes);
      expect(tampered.ok).toBe(false);
      expect(tampered.tamperedPaths).toContain('packages/tsconfig/base.json');
    });

  it('W84-05: followTs resolves in-repo symlinked directory extends cleanly without false SYMLINK_ESCAPE, while failing closed on escaping dir symlinks', () => {
      const outer = makeTempDir('w84-05-outer-');
      const repo = join(outer, 'repo');
      const outsideCfg = join(outer, 'outside-cfg');
      mkdirSync(repo, { recursive: true });
      writeFiles(outsideCfg, { 'tsconfig.json': '{"compilerOptions":{"strict":false}}\n' });
      writeFiles(repo, {
        'shared-cfg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
        'packages/app/tsconfig.json': JSON.stringify({ extends: './cfg' }, null, 2),
        'packages/app/app.test.ts': 'export const ok = true;\n',
      });

      // Legitimate in-repo directory symlink: packages/app/cfg -> ../../shared-cfg
      symlinkSync('../../shared-cfg', join(repo, 'packages/app/cfg'));

      const hashes = computeTestClosureHashes(repo, ['packages/app/app.test.ts']);
      expect(hashes['shared-cfg/tsconfig.json']).toBeTruthy();
      expect(hashes['packages/app/cfg']).toBeUndefined();
      expect(Object.values(hashes)).not.toContain('SYMLINK_ESCAPE');
      expect(verifyTestClosureHashes(repo, hashes).ok).toBe(true);

      // Tamper with shared-cfg/tsconfig.json -> caught!
      writeFileSync(join(repo, 'shared-cfg/tsconfig.json'), '{"compilerOptions":{"strict":false}}\n', 'utf8');
      expect(verifyTestClosureHashes(repo, hashes).ok).toBe(false);

      // Escaping directory symlink must still fail closed with SYMLINK_ESCAPE
      const escapeRepo = makeTempDir('w84-05-escape-');
      writeFiles(escapeRepo, {
        'tsconfig.json': JSON.stringify({ extends: './evil-cfg' }, null, 2),
        'app.test.ts': 'export const ok = true;\n',
      });
      symlinkSync(outsideCfg, join(escapeRepo, 'evil-cfg'));

      const escapeHashes = computeTestClosureHashes(escapeRepo, ['app.test.ts']);
      expect(escapeHashes['evil-cfg']).toBe('SYMLINK_ESCAPE');
      expect(verifyTestClosureHashes(escapeRepo, escapeHashes).ok).toBe(false);
    });

  it('W84-06: ContextPrewarmerEngine preserves Unicode combining marks (Devanagari & macOS NFD) in FTS5 token search', async () => {
      const repo = makeTempDir('w84-06-unicode-marks-');
      const dshHome = makeTempDir('w84-06-dsh-');
      const nfdDir = 'src/re\u0301sume\u0301';
      const nfdFile = `${nfdDir}/nai\u0308ve.ts`;
      const indicFile = 'src/हिंदी/विद्यार्थी.ts';

      writeFiles(repo, {
        [indicFile]: 'export function score(): number { return 100; }\n',
        [nfdFile]: 'export function parse(): string { return "ok"; }\n',
      });
      initGitRepo(repo);

      const dbPath = join(dshHome, 'state.db');
      const store = SqliteStateStore.open({ dbPath });
      try {
        store.upsertLedgerNote(repo, {
          noteId: 'note-indic-1',
          kind: 'ruling_precedent',
          scopePath: 'src/हिंदी',
          title: 'हिंदी विद्यार्थी grading contract',
          summary: 'Preserve matras and viramas when indexing Devanagari modules.',
          status: 'active',
        });
        store.upsertLedgerNote(repo, {
          noteId: 'note-nfd-1',
          kind: 'ruling_precedent',
          scopePath: nfdDir,
          title: 're\u0301sume\u0301 parser',
          summary: 'Handle macOS NFD decomposed filenames for nai\u0308ve tokenizer.',
          status: 'active',
        });

        const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repo });
        const indicPack = await prewarmer.buildSubagentPack({
          repoRoot: repo,
          runId: 'run-w84-06',
          unitId: 'u-विद्यार्थी',
          targetPaths: [indicFile],
        });
        expect(indicPack.relevantNotes.some((n) => n.includes('हिंदी') || n.includes('विद्यार्थी'))).toBe(true);

        const nfdPack = await prewarmer.buildSubagentPack({
          repoRoot: repo,
          runId: 'run-w84-06',
          unitId: 'u-nfd',
          targetPaths: [nfdFile],
        });
        expect(nfdPack.relevantNotes.some((n) => n.includes('nai\u0308ve') || n.includes('re\u0301sume\u0301'))).toBe(true);
      } finally {
        store.close();
      }
    });

  it('W84-07: parseUnifiedDiff resets current on unmatched diff --git (--no-prefix / custom prefix) so rename from never poisons previous file', () => {
      const noPrefixNoFpDiff = [
        'diff --git src/ui.ts src/ui.ts',
        '--- src/ui.ts',
        '+++ src/ui.ts',
        '@@ -1,2 +1,2 @@',
        '-if (!ready) throw new Error("wait");',
        '+if (ready) return render();',
        'diff --git src/auth/guard.ts src/util/moved.ts',
        'similarity index 90%',
        'rename from src/auth/guard.ts',
        'rename to src/util/moved.ts',
        '--- src/auth/guard.ts',
        '+++ src/util/moved.ts',
        '@@ -1,2 +1,2 @@',
        '-export const version = 1;',
        '+export const version = 2;',
      ].join('\n');

      const cleanRep = runDiffGuard({ diffText: noPrefixNoFpDiff });
      expect(cleanRep.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toEqual([]);
      expect(cleanRep.ok).toBe(true);

      // Custom prefix diff where the renamed security file ITSELF strips a guard MUST still be caught via pendingOld
      const customPrefixTruePosDiff = [
        'diff --git i/src/ui.ts w/src/ui.ts',
        '--- i/src/ui.ts',
        '+++ w/src/ui.ts',
        '@@ -1,1 +1,1 @@',
        '-if (!flag) throw new Error("ui");',
        '+return null;',
        'diff --git i/src/auth/token.ts w/src/helpers/plain.ts',
        'similarity index 80%',
        'rename from src/auth/token.ts',
        'rename to src/helpers/plain.ts',
        '--- i/src/auth/token.ts',
        '+++ w/src/helpers/plain.ts',
        '@@ -1,2 +1,2 @@',
        '-if (!verifyToken(req)) throw new Error("denied");',
        '+return true;',
      ].join('\n');

      const caughtRep = runDiffGuard({ diffText: customPrefixTruePosDiff });
      const secFindings = caughtRep.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');
      expect(secFindings).toHaveLength(1);
      expect(secFindings[0]!.path).toBe('w/src/helpers/plain.ts');
      expect(secFindings.some((f) => f.path.includes('ui.ts'))).toBe(false);
    });

});
