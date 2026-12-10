/**
 * 路径比较键推广（gitPathKey）——剩余高风险比较点的回归：
 *  (a) `git-rollback` 的 F7 派发内 commit 越权判定：`git diff --name-only -z` 输出与 `evaluateWrite` 违规路径两侧都过
 *      `gitPathKey`，且 diff 调用带 `--literal-pathspecs`。用真实临时仓 + 真实 `GitWorkspaceEngine`：
 *      先做派发前快照，再在派发内提交，锁定测试改动的路径以 `./` 前缀拼写注入 `lockedPaths`，仍必须命中（旧实现漏报）。
 *  (b) `native-analyzers` 的 `isCuriaPath` 先过 `gitPathKey` 再判：`./docs/x.md` 等拼写必须命中，`docs-evil/` 不行。
 *  (c) `native-analyzers` 的 `ls-tree` 解析出的 syms/subs 与 status 路径比较两侧都过 `gitPathKey`，且 ls-tree 带 `--literal-pathspecs`。
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorkspaceEngine } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { detectNativeAnalyzers, runNativeAnalyzers } from '../src/native-analyzers.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const mkTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
const gitIn = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function initRollbackRepo() {
  const base = mkTempDir('berry-pathkey-rollback-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  for (const d of ['src', 'tests', 'forbidden']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  for (const d of [dshHome, homeDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 0;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 0;\n');
  const git = (args: string[]): string => gitIn(repoRoot, args);
  git(['init', '-q', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  const capturedHead = git(['rev-parse', 'HEAD']);
  return { repoRoot, dshHome, homeDir, capturedHead, git };
}

describe('gitPathKey at the remaining high-risk comparison points', () => {
  it('(a) F7 committed offenders still match when the locked path is spelled "./"-prefixed', async () => {
    const { repoRoot, dshHome, homeDir, capturedHead, git } = initRollbackRepo();
    const engine = new GitWorkspaceEngine({ dshHome, homeDir });
    const snap = await engine.capturePreDispatchSnapshot(repoRoot, []);
    // 派发内：把锁定测试改弱并提交（直接子提交，新树仍含锁定改动）。
    fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
    git(['add', '.']);
    git(['commit', '-qm', 'weaken locked test']);
    // 锁定路径按 `./` 前缀拼写注入：旧实现两侧都未归一 → 漏报（null）。
    const rec = await engine.pendingGitUndoFor(repoRoot, snap.mirrorId, ['./tests/locked.test.ts'], []);
    expect(rec).not.toBeNull();
    expect(rec?.capturedHead).toBe(capturedHead);
    expect(rec?.head).toBe(git(['rev-parse', 'HEAD']));
    expect(rec?.offenders).toEqual(['tests/locked.test.ts']);
  });

  it('(a) F7 keeps returning null for a commit that carries no locked/forbidden change', async () => {
    const { repoRoot, dshHome, homeDir, git } = initRollbackRepo();
    const engine = new GitWorkspaceEngine({ dshHome, homeDir });
    const snap = await engine.capturePreDispatchSnapshot(repoRoot, []);
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
    git(['add', '.']);
    git(['commit', '-qm', 'legit edit']);
    expect(await engine.pendingGitUndoFor(repoRoot, snap.mirrorId, ['./tests/locked.test.ts'], [])).toBeNull();
  });

  it('(b) isCuriaPath normalizes "./" and path separators before classifying Curia paths', () => {
    const repo = mkTempDir('berry-pathkey-curia-');
    fs.mkdirSync(path.join(repo, 'evals', 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'evals', 'fixtures', 'check-docs.mjs'), 'export {};\n');
    for (const f of ['docs/x.md', '.agents/plans/mod/design.md', 'AGENTS.md', 'docs-evil/x.md', 'src/app.ts']) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), 'x\n');
    }
    const names = (changed: string[]): string[] => detectNativeAnalyzers(repo, changed).map((s) => s.name);

    expect(names(['./docs/x.md'])).toEqual(['curia-docs']);
    expect(names(['docs/x.md'])).toEqual(['curia-docs']);
    expect(names(['.//docs/x.md'])).toEqual(['curia-docs']);
    // 平台分隔符拼写（macOS / Windows 的 `\`）：路径组件按平台解析，归一后仍须命中。
    expect(names([`.${path.sep}docs${path.sep}x.md`])).toEqual(['curia-docs']);
    expect(names(['./.agents/plans/mod/design.md'])).toEqual(['curia-docs']);
    expect(names(['./AGENTS.md'])).toEqual(['curia-docs']);
    // 不改变判定语义：同前缀但不同目录仍不算 Curia 路径。
    expect(names(['docs-evil/x.md'])).toEqual([]);
    expect(names(['./docs-evil/x.md'])).toEqual([]);
    expect(names(['src/app.ts'])).toEqual([]);
  });

  it('(b) shouldWarnMissingCuriaDocs also sees "./"-prefixed Curia paths (no checker present)', async () => {
    const repo = mkTempDir('berry-pathkey-curia-warn-');
    for (const d of ['docs', '.agents']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'x.md'), '# x\n');
    const report = await runNativeAnalyzers(repo, ['./docs/x.md'], {
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    expect(report.findings.some((f) => f.message.includes('check-docs'))).toBe(true);
  });

  it('(c) tsc head-special symlink/submodule paths are compared with status paths through gitPathKey', async () => {
    const base = mkTempDir('berry-pathkey-lstree-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'pkg', 'mod.ts'), 'export const mod = 1;\n');
    // 仓库内置 node_modules/.bin/tsc + tsconfig 让 tsc 分析器注册；注入 execCommand 后 useCache=false，
    // 摘要缓存失效 → 本次必然真正走 head-specials 摘要（ls-tree + status 两条路径）。
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // 真实临时仓里的子模块（`git ls-tree` 报 160000）与符号链接（120000）。
    const subSrc = mkTempDir('berry-pathkey-subsrc-');
    gitIn(subSrc, ['init', '-q']);
    fs.writeFileSync(path.join(subSrc, 'f'), 'x\n');
    gitIn(subSrc, ['add', 'f']);
    gitIn(subSrc, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 's']);
    gitIn(repo, ['init', '-q', '-b', 'main']);
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
    gitIn(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'pkg/sub']);
    fs.symlinkSync('mod.ts', path.join(repo, 'pkg', 'link.ts'));
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    // 前置事实：HEAD 树里确有子模块与符号链接特殊项（ls-tree 才是本用例的输入）。
    for (const [mode, name] of [['160000', 'pkg/sub'], ['120000', 'pkg/link.ts']]) {
      const rec = gitIn(repo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD'])
        .split('\0')
        .find((r) => r.startsWith(`${mode} `));
      expect(rec, `${mode} ${name} missing from HEAD tree`).toBeDefined();
      expect(rec?.endsWith(`\t${name}`), String(rec)).toBe(true);
    }

    // 只替换 tsc 自己的命令行（真跑会因缺类型库报错）；git 保持真实执行，`--literal-pathspecs` 由真实 argv 校验。
    const tscCall = { argv: [] as string[] };
    const execCommand = async (input: { readonly command: string; readonly args: readonly string[] }) => {
      if (input.command !== 'git') {
        tscCall.argv = [...input.args];
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      try {
        return { exitCode: 0, stdout: execFileSync(input.command, [...input.args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }), stderr: '' };
      } catch (err) {
        const e = err as { status?: number | null; stdout?: string; stderr?: string };
        return { exitCode: typeof e.status === 'number' ? e.status : 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
      }
    };
    const report = await runNativeAnalyzers(repo, ['pkg/mod.ts'], {
      execCommand: execCommand as never,
      hasBinary: (name: string) => name === 'node' || name === 'tsc',
    });
    expect(report.ok).toBe(true);
    expect(report.analyzersRun).toContain('tsc');
    expect(tscCall.argv.length, JSON.stringify(tscCall.argv)).toBeGreaterThan(0);
  });
});
