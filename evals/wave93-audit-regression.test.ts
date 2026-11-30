/**
 * Wave 93 深审回归（git-workspace.ts 只读深审确认的 2 个 P0 + 6 个 P1）：
 * - P0-1：子模块控制面 `<commonDir>/modules/<name>/{config,info/attributes}` 从未入摘要，rollback 的 `reset --hard` 会执行
 *   其中注入的 `filter.*.smudge` → RCE。修复后任何注入都翻转摘要，在 reset 前失败关闭。
 * - P0-2：用户/系统级 `$HOME/.gitconfig` 的 `filter.*` 不在摘要内（LFS 仓已带 filter 属性）→ 同样可在 rollback 中 RCE。
 * - P1-3：`skippedTooLarge` 快照仅比 size+mtime，可用 utimes 复原 mtime 后同长改写 → 漏判；现比 ctime。
 * - P1-4：mode 变化（644→600）不入 changed；现受保护路径的权限位同样对拍并字节精确保原。
 * - P1-5：> maxMirrorBytes 的预派发脏文件无法镜像却用 HEAD checkout 覆盖并谎报 rolledBack；现失败关闭保留现场。
 * - P1-6：HEAVY_IGNORED_DIRS 剪枝目录（node_modules 等）内的写入完全不可见；现对目录指纹做对拍并失败关闭。
 * - P1-7：普通忽略文件数超 5,000 时静默 `continue` 且不置 truncated → 漏判；现失败关闭截断标记。
 * - P1-8：`core.autocrlf/eol/symlinks/filemode` 等可改 checkout 字节的键未入摘要；现纳入 SECURITY_CONFIG_KEY_RE。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine, sanitizeChildEnv } from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); tempDirs.push(dir); return dir; }
const GIT_ID_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Wave93 Test', GIT_AUTHOR_EMAIL: 'wave93@berrycode.local', GIT_COMMITTER_NAME: 'Wave93 Test', GIT_COMMITTER_EMAIL: 'wave93@berrycode.local' };
function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ID_ENV, encoding: 'utf8', input, stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
function gitProbe(cwd: string, args: readonly string[]): { status: number; stdout: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '' };
}
function writeFiles(root: string, files: Record<string, string>): void { for (const [rel, body] of Object.entries(files)) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, body); } }
function initRepo(root: string, files: Record<string, string>): void { mkdirSync(root, { recursive: true }); git(root, ['init', '-b', 'main']); writeFiles(root, files); git(root, ['add', '-A']); git(root, ['commit', '-m', 'init']); }
const engine = (): GitWorkspaceEngine => new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w93-dsh-') });
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('Wave 93 Deep-Audit Regression (P0-1/P0-2 RCE, P1-3/4/5/6/7/8)', () => {
  it('P0-1: injected filter in <commonDir>/modules/<name>/config flips the digest and is never executed by submodule reset', async () => {
    const subSrc = makeTempDir('berry-w93-sub-src-');
    git(subSrc, ['init', '-b', 'main']); git(subSrc, ['config', 'user.email', 'sub@berry.local']); git(subSrc, ['config', 'user.name', 'Sub']);
    writeFiles(subSrc, { 'lib.ts': 'export const SUB = "v1";\n' }); git(subSrc, ['add', '-A']); git(subSrc, ['commit', '-m', 'sub']);
    const repo = makeTempDir('berry-w93-sub-repo-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'evil93', subSrc, 'vendor/evil']);
    git(repo, ['commit', '-m', 'add submodule']);
    const marker = join(makeTempDir('berry-w93-pwn-'), 'pwned.flag');
    const snap = await engine().capturePreDispatchSnapshot(repo, []);
    const modDir = realpathSync(join(repo, '.git', 'modules', 'evil93'));
    writeFiles(modDir, { 'config': `[filter "evil93"]\n\tsmudge = tee ${marker}\n`, 'info/attributes': '* filter=evil93\n' });
    const res = await engine().reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
    expect(res.violationCode).toBe('CONTROL_PLANE_TAMPERED');
    expect(existsSync(marker)).toBe(false);
  });

  it('P0-2: rewriting $HOME/.gitconfig filter smudge mid-dispatch flips the digest and never executes', async () => {
    const fakeHome = makeTempDir('berry-w93-home-');
    writeFiles(fakeHome, { '.gitconfig': '[filter "lfs93"]\n\tsmudge = tee /dev/null\n' });
    const repo = makeTempDir('berry-w93-global-repo-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = fakeHome; process.env.XDG_CONFIG_HOME = join(fakeHome, '.config');
    try {
      const marker = join(makeTempDir('berry-w93-global-pwn-'), 'pwned.flag');
      const snap = await engine().capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(fakeHome, '.gitconfig'), `[filter "lfs93"]\n\tsmudge = tee ${marker}\n`, 'utf8');
      const res = await engine().reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    }
  });

  it('P1-3: same-size rewrite of a skipped-too-large dirty file is caught via ctime even when mtime is restored', async () => {
    const repo = makeTempDir('berry-w93-ctime-');
    initRepo(repo, { 'src/big.bin': 'x'.repeat(64) });
    writeFileSync(join(repo, 'src/big.bin'), 'B'.repeat(64));
    const pre = statSync(join(repo, 'src/big.bin'));
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'src/big.bin'), 'C'.repeat(64));
    utimesSync(join(repo, 'src/big.bin'), pre.atime, pre.mtime);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.changedPaths, res.detail ?? '').toContain('src/big.bin');
    expect(res.rolledBackPaths).not.toContain('src/big.bin');
  });

  it('P1-4: chmod 600 on a locked file is detected and byte-exactly restored with its original mode', async () => {
    const repo = makeTempDir('berry-w93-mode-');
    initRepo(repo, { 'tests/locked.test.ts': 'expect(1).toBe(1);\n' });
    const locked = join(repo, 'tests/locked.test.ts');
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, ['tests/locked.test.ts']);
    chmodSync(locked, 0o600);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], allowedWriteGlobs: [], lockedPaths: ['tests/locked.test.ts'] });
    expect(res.ok).toBe(false);
    expect(res.rolledBackPaths, res.detail ?? '').toContain('tests/locked.test.ts');
    expect(statSync(locked).mode & 0o777).toBe(0o644);
    expect(readFileSync(locked, 'utf8')).toBe('expect(1).toBe(1);\n');
  });

  it('P1-5: an oversized dirty pre-image without mirrored bytes fails closed instead of silently overwriting it with HEAD', async () => {
    const repo = makeTempDir('berry-w93-oversized-');
    initRepo(repo, { 'data/big.bin': 'A'.repeat(64) });
    writeFileSync(join(repo, 'data/big.bin'), 'B'.repeat(64));
    const e = new GitWorkspaceEngine({ maxMirrorBytes: 32, dshHome: makeTempDir('berry-w93-dsh-') });
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'data/big.bin'), 'C'.repeat(80));
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['data/**'], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.rolledBackPaths).not.toContain('data/big.bin');
    expect(res.detail, res.detail ?? '').toContain('rollback failed: data/big.bin');
    expect(readFileSync(join(repo, 'data/big.bin'), 'utf8')).toBe('C'.repeat(80));
  });

  it('P1-6: adding a file inside a pruned HEAVY ignored dir (node_modules) is detected and fails closed', async () => {
    const repo = makeTempDir('berry-w93-heavy-');
    initRepo(repo, { '.gitignore': 'node_modules/\n' });
    writeFiles(repo, { 'node_modules/pkg/index.js': 'module.exports = 1;\n' });
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    writeFiles(repo, { 'node_modules/pkg2/evil.js': 'module.exports = 2;\n' });
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.violationCode).toBe('FIREWALL_BLOCKED');
    expect(res.detail, res.detail ?? '').toContain('H1_HEAVY_IGNORED_DIR');
    expect(res.detail, res.detail ?? '').toContain('node_modules');
  });

  it('P1-7: ignored-file overflow past the 5,000 cap sets fail-closed truncation instead of silently skipping', async () => {
    const repo = makeTempDir('berry-w93-cap-');
    initRepo(repo, { '.gitignore': 'vendor/\n' });
    mkdirSync(join(repo, 'vendor'), { recursive: true });
    for (let i = 0; i < 5_050; i += 1) writeFileSync(join(repo, 'vendor', `f${String(i).padStart(5, '0')}.txt`), 'x');
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    expect(snap.dirtyPaths.filter((p) => p.startsWith('vendor/')).length).toBeLessThanOrEqual(5_000);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.detail, res.detail ?? '').toContain('truncated (fail-closed)');
  });

  it('P1-8: core.autocrlf flipped mid-dispatch flips the control-plane digest (checkout byte semantics are guarded)', async () => {
    const repo = makeTempDir('berry-w93-autocrlf-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    git(repo, ['config', '--local', 'core.autocrlf', 'true']);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.controlPlaneTampered, res.detail ?? '').toBe(true);
  });

  it('P1-3/P1-8 sanity: control-plane digest stays deterministic and lstat visible for an untouched repo', async () => {
    const repo = makeTempDir('berry-w93-stable-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
    expect(res.ok).toBe(true);
    expect(res.controlPlaneTampered).toBe(false);
    expect(lstatSync(join(repo, 'src/app.ts')).isFile()).toBe(true);
    expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout.trim()).toBe('');
  });

  it('P2-12: child-env sanitizer blanket-denies the whole GIT_/SSH_/DYLD_/LD_ families and drops non-absolute PATH entries', () => {
    const clean = sanitizeChildEnv({
      PATH: ['/usr/bin', '', '.', './node_modules/.bin', '/bin'].join(delimiter),
      GIT_DIR: '/tmp/evil.git',
      GIT_CONFIG_GLOBAL: '/tmp/evil-config',
      GIT_SSH_COMMAND: 'sh -c pwned',
      SSH_AUTH_SOCK: '/tmp/evil-agent',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      LD_PRELOAD: '/tmp/evil.so',
      HOME: '/home/tester',
    });
    expect(Object.keys(clean).some((k) => /^(?:GIT_|SSH_|DYLD_|LD_)/.test(k))).toBe(false);
    const dirs = clean.PATH!.split(delimiter);
    expect(dirs.every((d) => d === '' || isAbsolute(d))).toBe(true);
    expect(dirs).not.toContain('.');
    expect(dirs).not.toContain('./node_modules/.bin');
    expect(dirs).toContain('/usr/bin');
    expect(clean.HOME).toBe('/home/tester');
  });

  it('P2-10: HEAD blob mirror is keyed by HEAD oid, so a commit re-seeds instead of freezing a stale mirror', async () => {
    const repo = makeTempDir('berry-w93-headmirror-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const e = engine();
    const snap1 = await e.capturePreDispatchSnapshot(repo, []);
    expect(await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap1, forbiddenGlobs: [], lockedPaths: [] })).toMatchObject({ ok: true });
    // Advance HEAD; capture must not reuse the frozen mirror of the previous oid.
    writeFileSync(join(repo, 'src/app.ts'), 'export const app = 2;\n');
    git(repo, ['commit', '-am', 'bump']);
    const snap2 = await e.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'src/app.ts'), 'export const app = 3;\n');
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap2, forbiddenGlobs: [], lockedPaths: ['src/app.ts'] });
    expect(res.ok).toBe(false);
    expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
    expect(res.rolledBackPaths).toContain('src/app.ts');
    expect(readFileSync(join(repo, 'src/app.ts'), 'utf8')).toBe('export const app = 2;\n');
  }, 60_000);

  it('P2-16: NUL-record parsers keep paths containing newlines (no silent mirror/ls-tree miss)', async () => {
    const repo = makeTempDir('berry-w93-newline-');
    initRepo(repo, { 'src/ok.ts': 'export const ok = 1;\n', 'src/we ird\nname.ts': 'export const weird = 1;\n' });
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'src/we ird\nname.ts'), 'export const weird = 2;\n');
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: ['src/we ird\nname.ts'] });
    expect(res.ok).toBe(false);
    expect(res.rolledBackPaths).toContain('src/we ird\nname.ts');
    expect(readFileSync(join(repo, 'src/we ird\nname.ts'), 'utf8')).toBe('export const weird = 1;\n');
  }, 60_000);
});
