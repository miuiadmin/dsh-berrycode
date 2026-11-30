import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import {
  detectNativeAnalyzers,
  GitWorkspaceEngine,
  runArchFitnessCheck,
  runDiffGuard,
  runNativeAnalyzers,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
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
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Wave82 Test',
      GIT_AUTHOR_EMAIL: 'wave82@berrycode.local',
      GIT_COMMITTER_NAME: 'Wave82 Test',
      GIT_COMMITTER_EMAIL: 'wave82@berrycode.local',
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

function makeDiff(relPath: string, lines: readonly string[]): string {
  return [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`, '@@ -1,6 +1,4 @@', ...lines].join('\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 82 Audit Fixes & Demos #43-#45 Bug Regressions', () => {
  it('W82-01: strips TS arrow headers with inline object return types, nested generics, and parenthesized param defaults without ReDoS', () => {
    const objReturnBypass = makeDiff('src/auth/token.ts', [
      '-export const verifyToken = (tok: string): { ok: boolean } => {',
      '-  if (!tok) throw new Error("missing");',
      '-  return { ok: true };',
      '+export const verifyToken = (tok: string): { ok: boolean } => {',
      '+  return { ok: true };',
      ' };',
    ]);
    const r1 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: objReturnBypass });
    expect(r1.ok).toBe(false);
    expect(r1.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    const nestedGenericBypass = makeDiff('src/auth/session.ts', [
      '-export const verifySession = async <T extends Record<string, unknown>>(req: T, cfg = getDefault()): Promise<{ ok: boolean; meta: { id: string } }> => {',
      '-  if (!req.sub) throw new Error("unauth");',
      '-  return { ok: true, meta: { id: "1" } };',
      '+export const verifySession = async <T extends Record<string, unknown>>(req: T, cfg = getDefault()): Promise<{ ok: boolean; meta: { id: string } }> => {',
      '+  return { ok: true, meta: { id: "1" } };',
      ' };',
    ]);
    const r2 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/session.ts'], diffText: nestedGenericBypass });
    expect(r2.ok).toBe(false);
    expect(r2.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    const pureRename = makeDiff('src/auth/token.ts', [
      '-export const verifyToken = <T extends Record<string, unknown>>(tok: T): { ok: boolean } => {',
      '+export const checkToken = <T extends Record<string, unknown>>(tok: T): { ok: boolean } => {',
      '   return { ok: true };',
      ' };',
    ]);
    const r3 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: pureRename });
    expect(r3.ok).toBe(true);
    expect(r3.findings).toEqual([]);

    // Inline single-line guard body after => must still be recognized as a real guard
    const inlineBodyRetained = makeDiff('src/auth/token.ts', [
      '-export const verifyToken = (tok: string): { ok: boolean } => { if (!tok) throw new Error("bad"); return { ok: true }; };',
      '+export const verifyToken = (tok: string): { ok: boolean } => verifyStrict(tok);',
    ]);
    const r4 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['src/auth/token.ts'], diffText: inlineBodyRetained });
    expect(r4.ok).toBe(true);
  });

  it('W82-02: strips Python def headers with parenthesized defaults (FastAPI Depends) and PEP 695 generics', () => {
    const fastapiBypass = makeDiff('api/auth/handler.py', [
      '-async def handle(user: User = Depends(get_user), verify_sig: bool = False) -> VerifyResult:',
      '-    assert user.is_admin',
      '-    return {"ok": True}',
      '+async def handle(user: User = Depends(get_user), verify_sig: bool = False) -> VerifyResult:',
      '+    return {"ok": True}',
    ]);
    const r1 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/handler.py'], diffText: fastapiBypass });
    expect(r1.ok).toBe(false);
    expect(r1.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    const pep695Bypass = makeDiff('api/auth/generic.py', [
      '-def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
      '-    assert req is not None',
      '-    return True',
      '+def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
      '+    return True',
    ]);
    const r2 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/generic.py'], diffText: pep695Bypass });
    expect(r2.ok).toBe(false);
    expect(r2.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION')).toBe(true);

    const pep695Rename = makeDiff('api/auth/generic.py', [
      '-def verify_handle[T](req: T, opts: tuple = ()) -> bool:',
      '+def run_handle[T](req: T, opts: tuple = ()) -> bool:',
      '     return True',
    ]);
    const r3 = runDiffGuard({ repoRoot: '/tmp/repo', changedPaths: ['api/auth/generic.py'], diffText: pep695Rename });
    expect(r3.ok).toBe(true);
  });

  it('W82-03: parseSparseCone fails closed on leading/trailing whitespace in info/sparse-checkout', async () => {
    const repo = makeTempDir('w82-sparse-ws-');
    writeFiles(repo, {
      'README.md': 'root\n',
      'src/app.ts': 'export const app = 1;\n',
      'secret/key.ts': 'export const secret = 1;\n',
    });
    initGitRepo(repo);
    git(repo, ['sparse-checkout', 'init', '--cone']);
    git(repo, ['sparse-checkout', 'set', 'src']);
    expect((await verifyGitControlPlane(repo)).ok).toBe(true);

    // Leading space on negation pattern makes Git fall back to non-cone matching; must fail closed!
    const spFile = join(repo, '.git', 'info', 'sparse-checkout');
    writeFileSync(spFile, '/*\n !/*/\n/src/\n', 'utf8');
    const badLead = await verifyGitControlPlane(repo);
    expect(badLead.ok).toBe(false);
    expect(badLead.detail).toContain('skip-worktree');

    // Trailing space on pattern also breaks canonical cone mode; must fail closed!
    writeFileSync(spFile, '/* \n!/*/\n/src/\n', 'utf8');
    const badTrail = await verifyGitControlPlane(repo);
    expect(badTrail.ok).toBe(false);
    expect(badTrail.detail).toContain('skip-worktree');
  });

  it('Demo #43 TS Project References: handles unbuilt composite refs, stale upstream .d.ts, and root solution tsconfig.json', async () => {
    const repo = makeTempDir('w82-tsrefs-');
    writeFiles(repo, {
      '.gitignore': 'node_modules/\n**/dist/\n*.tsbuildinfo\n',
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, skipLibCheck: true,
          declaration: true, emitDeclarationOnly: true, baseUrl: '.',
          paths: { '@acme/core': ['packages/core/src/index.ts'], '@acme/billing': ['packages/billing/src/index.ts'] },
        },
      }, null, 2),
      'packages/core/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { composite: true, rootDir: 'src', outDir: 'dist' },
        include: ['src/**/*.ts'],
      }, null, 2),
      'packages/billing/tsconfig.json': '// JSONC comment\n{\n  "extends": "../../tsconfig.base.json",\n  "compilerOptions": { "composite": true, "rootDir": "src", "outDir": "dist", },\n  "include": ["src/**/*.ts"],\n  "references": [{ "path": "../core" },],\n}\n',
      'packages/core/src/index.ts': 'export function fee(n: number): number { return n * 2; }\n',
      'packages/billing/src/index.ts': 'import { fee } from "@acme/core";\nexport const total: number = fee(10);\n',
    });
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    symlinkSync(TSC_BIN, join(repo, 'node_modules/.bin/tsc'));
    initGitRepo(repo);

    // detectNativeAnalyzers picks in-memory VFS SolutionBuilder (`node -e ... -- <cfg>`) for JSONC tsconfig with references, `-p --noEmit` for leaf without references
    const billingSpec = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']).find((s) => s.name === 'tsc');
    expect(billingSpec?.command).toBe('node');
    expect(billingSpec?.args.slice(-2)).toEqual(['--', 'packages/billing/tsconfig.json']);
    const coreSpecs = detectNativeAnalyzers(repo, ['packages/core/src/index.ts']);
    expect(coreSpecs.find((s) => s.name === 'tsc')?.args).toEqual(['-p', 'packages/core/tsconfig.json', '--noEmit']);

    // 1) Unbuilt composite refs pass cleanly (no TS6305!) with ZERO files emitted to disk
    const unbuilt = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
    expect(unbuilt.ok).toBe(true);
    expect(unbuilt.findings).toEqual([]);
    expect(git(repo, ['status', '--porcelain'])).toBe('');

    // 2) Upstream composite return-type change caught without manual `tsc -b` (no stale .d.ts blind spot!)
    writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): string { return String(n * 2); }\n', 'utf8');
    const stale = await runNativeAnalyzers(repo, ['packages/core/src/index.ts', 'packages/billing/src/index.ts']);
    expect(stale.ok).toBe(false);
    expect(stale.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);

    // Restore core and verify root solution tsconfig.json uses in-memory VFS SolutionBuilder and catches TS2322 even under same-ms mtime
    writeFileSync(join(repo, 'packages/core/src/index.ts'), 'export function fee(n: number): number { return n * 2; }\n', 'utf8');
    writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
      files: [],
      references: [{ path: './packages/core' }, { path: './packages/billing' }],
    }, null, 2), 'utf8');
    const rootSolSpec = detectNativeAnalyzers(repo, ['packages/billing/src/index.ts']).find((s) => s.name === 'tsc');
    expect(rootSolSpec?.command).toBe('node');
    expect(rootSolSpec?.args.slice(-2)).toEqual(['--', 'tsconfig.json']);
    writeFileSync(join(repo, 'packages/billing/src/index.ts'), 'import { fee } from "@acme/core";\nexport const total: string = fee(10);\n', 'utf8');
    const solution = await runNativeAnalyzers(repo, ['packages/billing/src/index.ts']);
    expect(solution.ok).toBe(false);
    expect(solution.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322'))).toBe(true);
  });

  it('Demo #43 arch-fitness: scoped glob "@acme/billing/**" catches bare barrel & subpath imports in incremental and full-repo modes', () => {
    const repo = makeTempDir('w82-arch-glob-');
    writeFiles(repo, {
      '.berrycode/arch-manifest.yaml': [
        'layers:',
        '  - name: core',
        '    globs: ["packages/core/**"]',
        '    forbid_imports: ["@acme/billing/**"]',
        '',
      ].join('\n'),
      'packages/core/src/bare.ts': "import { calc } from '@acme/billing';\nexport const a = calc;\n",
      'packages/core/src/sub.ts': "import { sub } from '@acme/billing/internal';\nexport const b = sub;\n",
      'packages/core/src/sibling.ts': "import { ok } from '@acme/billing-v2';\nexport const c = ok;\n",
    });
    initGitRepo(repo);

    const inc = runArchFitnessCheck(repo, ['packages/core/src/bare.ts', 'packages/core/src/sub.ts', 'packages/core/src/sibling.ts']);
    expect(inc.map((f) => f.path).sort()).toEqual(['packages/core/src/bare.ts', 'packages/core/src/sub.ts']);

    const full = runArchFitnessCheck(repo);
    expect(full.map((f) => f.path).sort()).toEqual(['packages/core/src/bare.ts', 'packages/core/src/sub.ts']);
  });

  it('Demo #43 CLI berrycode check: catches staged-only (AM/MM) EMPTY_CATCH and SECURITY_GUARD_REGRESSION in index', async () => {
    const repo = makeTempDir('w82-cli-staged-');
    writeFiles(repo, {
      'src/auth/guard.ts': 'export function check(ok: boolean): void {\n  if (!ok) throw new Error("denied");\n}\n',
    });
    initGitRepo(repo);

    // 1) AM split: EMPTY_CATCH staged in index, working tree overwritten cleanly
    const stagedRel = 'src/slop.ts';
    writeFileSync(join(repo, stagedRel), 'export function f(): void { try { throw new Error("x"); } catch {} }\n', 'utf8');
    git(repo, ['add', stagedRel]);
    writeFileSync(join(repo, stagedRel), 'export function f(): number { return 1; }\n', 'utf8');
    const rAm = await runCli(['check'], { cwd: repo });
    expect(rAm.exitCode).toBe(1);
    expect(rAm.stdout).toContain('EMPTY_CATCH');
    git(repo, ['reset', 'HEAD', '--', stagedRel]);
    rmSync(join(repo, stagedRel), { force: true });

    // 2) MM split: SECURITY_GUARD_REGRESSION staged in index, working tree restored to HEAD
    writeFileSync(join(repo, 'src/auth/guard.ts'), 'export function check(_ok: boolean): void {\n  return;\n}\n', 'utf8');
    git(repo, ['add', 'src/auth/guard.ts']);
    writeFileSync(join(repo, 'src/auth/guard.ts'), 'export function check(ok: boolean): void {\n  if (!ok) throw new Error("denied");\n}\n', 'utf8');
    const rMm = await runCli(['check'], { cwd: repo });
    expect(rMm.exitCode).toBe(1);
    expect(rMm.stdout).toContain('SECURITY_GUARD_REGRESSION');
  });

  it('Demo #43 GitWorkspaceEngine: preserves MM human staged index on WT clobber, restores index on rogue git add/reset, and unstages newly agent-staged files', async () => {
    const repo = makeTempDir('w82-mm-rollback-');
    const dshHome = makeTempDir('w82-mm-dsh-');
    writeFiles(repo, {
      'src/human.ts': 'export const v = 0;\n',
      'src/locked.ts': 'export const locked = true;\n',
      'src/allowed.ts': 'export const ok = 1;\n',
    });
    initGitRepo(repo);

    // Stage v1 and leave v2 in working tree (MM)
    writeFileSync(join(repo, 'src/human.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', 'src/human.ts']);
    writeFileSync(join(repo, 'src/human.ts'), 'export const v = 2;\n', 'utf8');

    const engine = new GitWorkspaceEngine({ dshHome });

    // Case A: rogue agent clobbers working tree only -> both index (v1) and WT (v2) preserved!
    const snap1 = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);
    writeFileSync(join(repo, 'src/human.ts'), 'export const v = 999;\n', 'utf8');
    const rec1 = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap1, lockedPaths: ['src/locked.ts'], forbiddenGlobs: [], allowedWriteGlobs: ['src/allowed.ts'],
    });
    expect(rec1.ok).toBe(false);
    expect(readFileSync(join(repo, 'src/human.ts'), 'utf8')).toBe('export const v = 2;\n');
    expect(git(repo, ['show', ':src/human.ts'])).toBe('export const v = 1;\n');

    // Case B: rogue agent also runs `git add` on human.ts AND stages a locked file -> human.ts index restored to v1, locked.ts unstaged!
    const snap2 = await engine.capturePreDispatchSnapshot(repo, ['src/locked.ts']);
    writeFileSync(join(repo, 'src/human.ts'), 'export const v = 888;\n', 'utf8');
    git(repo, ['add', 'src/human.ts']);
    writeFileSync(join(repo, 'src/locked.ts'), 'export const locked = false;\n', 'utf8');
    git(repo, ['add', 'src/locked.ts']);
    const rec2 = await engine.reconcilePostDispatch({
      repoRoot: repo, snapshot: snap2, lockedPaths: ['src/locked.ts'], forbiddenGlobs: [], allowedWriteGlobs: ['src/allowed.ts'],
    });
    expect(rec2.ok).toBe(false);
    expect(readFileSync(join(repo, 'src/human.ts'), 'utf8')).toBe('export const v = 2;\n');
    expect(git(repo, ['show', ':src/human.ts'])).toBe('export const v = 1;\n');
    expect(readFileSync(join(repo, 'src/locked.ts'), 'utf8')).toBe('export const locked = true;\n');
    expect(git(repo, ['diff', '--cached', '--name-only']).trim()).toBe('src/human.ts');
  });
});
