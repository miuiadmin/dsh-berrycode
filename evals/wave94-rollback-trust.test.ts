/**
 * Wave 94 rollback-trust audit 回归（read-only 深审确认的 2 个 P0 + 3 个 P1，本文件锁定已修复的 P0/P1）：
 * - P0-A1：`git config --global --list` 在 `~/.gitconfig` 存在时静默漏掉 XDG config
 *   （`$XDG_CONFIG_HOME/git/config`，默认 `~/.config/git/config`），而 rollback 的 `git checkout` 会读它 →
 *   只在 XDG 文件里的 `filter.*.smudge` 从未入摘要，可在回滚中执行任意命令。现以 `git var GIT_CONFIG_GLOBAL`
 *   解析真实作用域文件并把每个文件的 security-filtered 视图入摘要。
 * - P0-A2：worktree-config 门禁是字面量 `extensions.worktreeConfig=true`，而 git 接受 `yes/on/1`；用 `=yes`
 *   时 git 读取 `<gitDir>/config.worktree` 的 `[include]` 目标，但引擎不取 `--worktree` 视图，include 目标
 *   从不入摘要 → include 目标里的 `filter.*.smudge` 在回滚中执行。现按 git 布尔语义解析。
 * - P1-A4：默认回滚路径 `git checkout HEAD -- rel` 会应用工作树里（含未跟踪）`.gitattributes` 的
 *   filter/working-tree-encoding/eol/ident。未跟踪属性文件从不是摘要输入 → 回滚字节被静默改写且谎报 rolledBack。
 *   现工作树属性视图与 HEAD 树视图不一致时失败关闭保留现场（跟踪的 LFS/filter 属性仍保持 smudge 语义）。
 * - P1-A5：`-c core.attributesFile=/dev/null` 只关闭 global attributes；系统 attributes
 *   （`$(prefix)/etc/gitattributes`）仍参与 checkout，且 `pid` 环境中的 `GIT_ATTR_NOSYSTEM` 会被 sanitizer
 *   剥离。现 hardened Git 子进程显式强制 `GIT_ATTR_NOSYSTEM=1`。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execHardenedGit, GitWorkspaceEngine, verifyGitControlPlane } from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); tempDirs.push(dir); return dir; }
const GIT_ID_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Wave94 Test', GIT_AUTHOR_EMAIL: 'wave94@berrycode.local', GIT_COMMITTER_NAME: 'Wave94 Test', GIT_COMMITTER_EMAIL: 'wave94@berrycode.local' };
function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ID_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
function writeFiles(root: string, files: Record<string, string | Buffer>): void { for (const [rel, body] of Object.entries(files)) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, body); } }
function initRepo(root: string, files: Record<string, string | Buffer>): void { mkdirSync(root, { recursive: true }); git(root, ['init', '-b', 'main']); writeFiles(root, files); git(root, ['add', '-A']); git(root, ['commit', '-m', 'init']); }
const engine = (): GitWorkspaceEngine => new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w94-dsh-') });
const utf16le = (s: string): Buffer => Buffer.from(s, 'utf16le');
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('Wave 94 Rollback-Trust Audit Regression (A1/A2 P0, A4/A5 P1)', () => {
  it('P0-A1: XDG global config filter flips the digest even when ~/.gitconfig exists', async () => {
    const fakeHome = makeTempDir('berry-w94-home-');
    writeFiles(fakeHome, { '.gitconfig': '[user]\n\tname = Wave94\n', '.config/git/config': '[filter "w94xdg"]\n\tclean = cat\n' });
    const repo = makeTempDir('berry-w94-xdg-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const oldHome = process.env.HOME, oldXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = fakeHome; delete process.env.XDG_CONFIG_HOME;
    try {
      const before = await verifyGitControlPlane(repo);
      expect(before.ok, before.ok ? '' : before.detail).toBe(true);
      writeFiles(fakeHome, { '.config/git/config': '[filter "w94xdg"]\n\tclean = cat\n\tsmudge = tee /dev/null\n' });
      const after = await verifyGitControlPlane(repo);
      expect(after.ok).toBe(true);
      expect(after.digest, 'XDG-only filter.smudge must enter the control-plane digest').not.toBe(before.digest);
    } finally {
      if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
      if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    }
  });

  it('P0-A2: extensions.worktreeConfig=yes include-target filter flips the digest', async () => {
    const repo = makeTempDir('berry-w94-wt-');
    initRepo(repo, { 'src/app.ts': 'export const app = 1;\n' });
    const includePath = join(repo, 'attacker.cfg');
    writeFileSync(includePath, '[filter "w94wt"]\n\tclean = cat\n');
    git(repo, ['config', 'extensions.worktreeConfig', 'yes']);
    writeFiles(repo, { '.git/config.worktree': `[include]\n\tpath = ${includePath}\n` });
    expect(git(repo, ['config', '--worktree', '--list', '--includes'])).toContain('filter.w94wt.clean=cat');
    const before = await verifyGitControlPlane(repo);
    expect(before.ok, before.ok ? '' : before.detail).toBe(true);
    writeFileSync(includePath, '[filter "w94wt"]\n\tclean = cat\n\tsmudge = tee /dev/null\n');
    const after = await verifyGitControlPlane(repo);
    expect(after.ok).toBe(true);
    expect(after.digest, 'worktree-config include-target filter.smudge must enter the digest').not.toBe(before.digest);
  });

  it('P1-A4: untracked worktree .gitattributes diverging from HEAD fails closed instead of writing transformed bytes', async () => {
    const repo = makeTempDir('berry-w94-attr-');
    initRepo(repo, { 'sub/a.txt': 'hello\nworld\n' });
    writeFiles(repo, { 'sub/.gitattributes': 'a.txt working-tree-encoding=UTF-16LE\n' });
    // 把工作树规范成 UTF-16LE，使被植入属性下的跟踪文件在捕获时 git-clean（审计复现前置条件）。
    git(repo, ['checkout', '--', 'sub/a.txt']);
    expect(git(repo, ['status', '--porcelain', '--', 'sub/a.txt'])).toBe('');
    const e = engine(), snap = await e.capturePreDispatchSnapshot(repo, []);
    const tampered = utf16le('tampered\n');
    writeFileSync(join(repo, 'sub/a.txt'), tampered);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: ['sub/a.txt'] });
    expect(res.ok).toBe(false);
    expect(res.controlPlaneTampered).toBe(false);
    expect(res.rolledBackPaths, 'untrusted attribute bytes must never be reported as rolled back').not.toContain('sub/a.txt');
    expect(readFileSync(join(repo, 'sub/a.txt')).equals(tampered), 'fail-closed must preserve the tampered bytes, not overwrite them').toBe(true);
  });

  it('P1-A4-POS: tracked .gitattributes smudge still restores byte-exactly (no over-blocking)', async () => {
    const worktreeBytes = Buffer.from('line one\r\nline two\r\n');
    const repo = makeTempDir('berry-w94-attr-ok-');
    initRepo(repo, { '.gitattributes': '*.doc eol=crlf\n', 'manual.doc': worktreeBytes });
    const e = engine(), snap = await e.capturePreDispatchSnapshot(repo, []);
    writeFileSync(join(repo, 'manual.doc'), 'TAMPERED\n');
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['*.doc'], lockedPaths: ['manual.doc'] });
    expect(res.rolledBackPaths).toContain('manual.doc');
    expect(readFileSync(join(repo, 'manual.doc')).equals(worktreeBytes)).toBe(true);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('P1-A5: hardened Git children force GIT_ATTR_NOSYSTEM=1 (system attributes cannot steer rollback bytes)', async () => {
    const bin = makeTempDir('berry-w94-bin-');
    writeFiles(bin, { git: '#!/bin/sh\necho "NOSYS=${GIT_ATTR_NOSYSTEM-<unset>}"\n' });
    chmodSync(join(bin, 'git'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${oldPath ?? ''}`;
    try {
      const repo = makeTempDir('berry-w94-nosys-');
      mkdirSync(join(repo, '.git'), { recursive: true });
      const res = await execHardenedGit(repo, ['status']);
      expect(res.stdout.trim()).toBe('NOSYS=1');
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    }
  });
});
