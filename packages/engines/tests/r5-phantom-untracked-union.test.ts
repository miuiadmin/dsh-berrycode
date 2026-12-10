/**
 * R5 幻影未跟踪交叉核对——多源并集加固回归（保守修复，不改真实未跟踪条目的保留行为）。
 *
 * 已知缺陷：旧实现只在存在 `?` 条目时跑一次 `git ls-files -z`，用「索引内路径」当已跟踪集合。当 status 整体把已跟踪
 * 文件报成未跟踪、且 `ls-files` 读到的是同一份问题索引时，已跟踪集合为空，于是整体放弃（全部漏掉）。修复要求：
 * `ls-files -z` ∪ `ls-tree -r -z --name-only HEAD` 作为已跟踪集合；并集为空时绝不丢弃（fail-closed）；只有
 * 「未跟踪条目 100% 命中并集」才整体丢弃，否则仅删逐个命中项。
 *
 * 复现方式（本文件 (A0) 用例）：本机 git 2.54 + 删除 `.git/index` 后，`git status --porcelain=v2 -uall` 会把**全部已
 * 跟踪文件**报成 `?` 与 `D.`，同时 `git ls-files -z` 因索引缺失退出非零（旧的已跟踪集合为空）——正是故障形态，且
 * 无需 mock 真实 git。该形态下 `ls-tree -r -z --name-only HEAD` 仍给出完整 HEAD 树，因此并集非空、命中项可被精确删除
 * （未跟踪 `?` 与「索引里已不存在但 HEAD 里仍有」的 `D.` 都算幻影；真实未跟踪文件保持原样）。
 *
 * 真实 `git` 通过 `execFileSync` 的独立绑定调用（本文件不 mock `node:child_process`）；只 mock `execHardenedGit`
 * 的两个子命令，用于「构造 porcelain 输出」的解析层用例。
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** 仅拦截 `ls-files` / `ls-tree`；未设置的那一项转调真实实现（真实临时仓、真实 argv）。 */
const gitExec = vi.hoisted(() => ({
  intercept: false,
  /** 注入「交叉核对来源抛裸异常」：模拟 spawn/加固层 reject（真实实现多为 resolve 出 exitCode，此路径是一次未覆盖的逃逸）。 */
  throwOn: new Set<string>(),
  lsFiles: null as null | { readonly stdout: string; readonly exitCode?: number },
  lsTree: null as null | { readonly stdout: string; readonly exitCode?: number },
}));

vi.mock('../src/git-exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git-exec.js')>();
  return {
    ...actual,
    execHardenedGit: async (root: string, args: readonly string[], opts?: unknown) => {
      if (gitExec.intercept) {
        // 只命中交叉核对的两条精确 argv（`resolveHeadGitlinks` 的 ls-tree 等其他调用点不受影响）。
        if (gitExec.throwOn.has('ls-files') && args.join(' ') === '--literal-pathspecs ls-files -z') {
          throw new Error('injected ls-files spawn failure');
        }
        if (gitExec.throwOn.has('ls-tree') && args.join(' ') === '--literal-pathspecs ls-tree -r -z --name-only HEAD') {
          throw new Error('injected ls-tree spawn failure');
        }
        if (args.includes('ls-files') && gitExec.lsFiles) {
          return { stdout: gitExec.lsFiles.stdout, stderr: '', exitCode: gitExec.lsFiles.exitCode ?? 0 };
        }
        if (args.includes('ls-tree') && gitExec.lsTree) {
          return { stdout: gitExec.lsTree.stdout, stderr: '', exitCode: gitExec.lsTree.exitCode ?? 0 };
        }
      }
      return (actual.execHardenedGit as never as (r: string, a: readonly string[], o?: unknown) => Promise<unknown>)(root, args, opts);
    },
  };
});

const { dropPhantomUntracked, listDirtyPaths, phantomCompareKey } = await import('../src/git-status.js');
/** 被 mock 的 `git-exec` 模块：用来反证注入的 reject 确实发生（否则 (B3)/(B4) 是空转）。 */
const { execHardenedGit: mockedExecGit } = await import('../src/git-exec.js');
const gitExecCall = (repo: string) => mockedExecGit(repo, ['--literal-pathspecs', 'ls-files', '-z']);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@t',
};
const tempDirs: string[] = [];
const git = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const mkTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
const fmt = (entries: readonly { path: string; status: string }[]): string[] =>
  entries.map((d) => `${d.status} ${d.path}`).sort();
/** 未 mock 的真实 porcelain 记录（`-z` 按 NUL 切分）。 */
const realRecords = (repo: string): string[] =>
  git(repo, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall', '--ignored=matching'])
    .split(String.fromCharCode(0))
    .filter(Boolean);
/** 不经过真实 git 的 `split` 助手（测试内的 `-z` 列表同样按 NUL 切分）。 */
const records = (listing: string): string[] => listing.split(String.fromCharCode(0)).filter(Boolean);

afterEach(() => {
  gitExec.intercept = false;
  gitExec.throwOn.clear();
  gitExec.lsFiles = null;
  gitExec.lsTree = null;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** 基线仓：两个已跟踪文件 + 一个真实未跟踪文件（`untracked.txt`）+ 一处已跟踪改动（`tracked.txt`）。 */
function initRepo(): string {
  const repo = mkTempDir('berry-r5-union-');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'a\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'a2\n');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'b\n');
  return repo;
}

describe('R5 多源并集：ls-files ∪ ls-tree(-r --name-only HEAD)', () => {
  it('(A0) 复现：索引缺失时 status 把全部已跟踪文件报成 "?"，而 ls-files 给出空集（旧实现的漏网形态）', () => {
    const repo = initRepo();
    // 前置事实：正常工作区下 status 是准确的。
    expect(fmt(realRecords(repo).map((r) => ({ path: r.slice(r.indexOf(' ') + 1), status: r.startsWith('? ') ? '?' : r.slice(2, 4) })))).toContain(
      '? untracked.txt',
    );
    // 破坏索引（等效于 CI 上的 split-index / untrackedCache / 并发锁问题）：status 把所有已跟踪文件报成未跟踪。
    fs.rmSync(path.join(repo, '.git', 'index'));
    const raw = realRecords(repo);
    expect(raw.filter((r) => r.startsWith('? ')).map((r) => r.slice(2)).sort()).toEqual(['src/a.ts', 'tracked.txt', 'untracked.txt']);
    expect(raw.filter((r) => r.startsWith('1 D.'))).toHaveLength(2);
    // ls-files 在这份问题索引上给出空集 → 旧的「已跟踪集合」为空，于是整体放弃、全部漏掉。
    expect(git(repo, ['--literal-pathspecs', 'ls-files', '-z'])).toBe('');
    // 而 HEAD 树不受工作区索引影响：并集的另一半仍然完整。
    expect(records(git(repo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'])).sort()).toEqual(['src/a.ts', 'tracked.txt']);
  });

  it('(A) 端到端：问题索引下 listDirtyPaths 只丢弃幻影条目，真实未跟踪文件仍在', async () => {
    const repo = initRepo();
    expect(fmt(await listDirtyPaths(repo))).toEqual(['.M tracked.txt', '? untracked.txt']);
    fs.rmSync(path.join(repo, '.git', 'index'));
    // 复现形态确认：status 输出里三个 "?" 有两个其实是已跟踪文件，另有两个 "D." 其实只是索引缺失。
    expect(realRecords(repo).filter((r) => r.startsWith('? '))).toHaveLength(3);
    // 旧实现：ls-files 为空 → 整体放弃 → 5 条幻影全部保留（已跟踪文件被误判成未跟踪 / 已删除）。
    // 新实现：并集命中 4 条 → 只删命中项；真实未跟踪的 untracked.txt 原样保留。
    expect(fmt(await listDirtyPaths(repo))).toEqual(['? untracked.txt']);
  });

  it('(B) 两个来源都不可用（并集为空）时绝不丢弃任何条目（fail-closed）', async () => {
    const repo = initRepo();
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
    ];
    gitExec.intercept = true;
    gitExec.lsFiles = { exitCode: 128, stdout: '' };
    gitExec.lsTree = { exitCode: 128, stdout: '' };
    await dropPhantomUntracked(repo, out);
    expect(out).toHaveLength(2);
  });

  it('(B2) 无 HEAD（空仓首提交前）且索引不可用时同样 fail-closed', async () => {
    const repo = mkTempDir('berry-r5-union-empty-');
    git(repo, ['init', '-q']);
    fs.writeFileSync(path.join(repo, 'real.txt'), 'x\n');
    gitExec.intercept = true;
    gitExec.lsFiles = { exitCode: 128, stdout: '' };
    gitExec.lsTree = { exitCode: 128, stdout: '' };
    const out = [{ path: 'real.txt', untracked: true, status: '?' }];
    await dropPhantomUntracked(repo, out);
    expect(fmt(out)).toEqual(['? real.txt']);
  });

  it('(B3) 交叉核对来源抛裸异常时按「该来源不可用」跳过：不冒泡、保留真实未跟踪条目（回归）', async () => {
    const repo = initRepo();
    // 两个来源都 reject → 等价于两源不可用（并集为空）→ 绝不丢弃，且异常不得逃逸出 dropPhantomUntracked。
    gitExec.intercept = true;
    gitExec.throwOn.add('ls-files');
    gitExec.throwOn.add('ls-tree');
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
    ];
    await expect(dropPhantomUntracked(repo, out)).resolves.toBeUndefined();
    expect(fmt(out)).toEqual(['? tracked.txt', '? untracked.txt']);
  });

  it('(B4) 端到端：一源 reject、另一源可用 → 只按可用来源裁剪，status 成功形态不变，异常不冒泡', async () => {
    const repo = initRepo();
    expect(fmt(await listDirtyPaths(repo))).toEqual(['.M tracked.txt', '? untracked.txt']);
    fs.rmSync(path.join(repo, '.git', 'index'));
    // ls-files 抛异常（被当作不可用），ls-tree 仍从 HEAD 树给出两个已跟踪路径。
    gitExec.intercept = true;
    gitExec.throwOn.add('ls-files');
    const dirty = await listDirtyPaths(repo);
    // 幻影被删、真实未跟踪保留；绝不因为一处异常变成 FIREWALL_BLOCKED 之类的另一种错误形态。
    expect(fmt(dirty)).toEqual(['? untracked.txt']);
    expect(dirty.every((d) => !d.untracked || d.status !== '?' || d.path === 'untracked.txt')).toBe(true);
  });

  it('(B5) 注入有效性反证：同一注入直接在 execHardenedGit 处 reject，而 listDirtyPaths 不冒泡', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    gitExec.throwOn.add('ls-files');
    gitExec.throwOn.add('ls-tree');
    // 直接调用被 mock 的 execHardenedGit 证明注入生效（否则本组用例是空转）。
    await expect(gitExecCall(repo)).rejects.toThrow(/injected ls-files spawn failure/);
    // 再证明 listDirtyPaths 不会冒泡同一异常（正常返回列表，不抛出）。
    await expect(listDirtyPaths(repo)).resolves.toBeTruthy();
  });

  it('(C) 解析层：status 未跟踪条目 100% 命中并集 → 整体丢弃（R5 形态），且不碰非未跟踪条目', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    // 两源各贡献一半，证明用的是并集而不是任何单一来源。`ls-files` 对缺失索引退出码 0 且输出为空，
    // 此时 status 的 tracked / untracked 划分不可信 → 已跟踪的 `D.` 记录同样按幻影处理。
    gitExec.lsFiles = { stdout: './tracked.txt' + String.fromCharCode(0) };
    gitExec.lsTree = { stdout: 'src/a.ts' + String.fromCharCode(0) };
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'src/a.ts', untracked: true, status: '?' },
      { path: 'tracked.txt', untracked: false, status: '.M' },
      { path: 'node_modules/', untracked: true, status: '!' },
    ];
    await dropPhantomUntracked(repo, out);
    // `fmt` sorts: "! node_modules/" < ".M tracked.txt" < "? ..."
    expect(fmt(out)).toEqual(['! node_modules/', '.M tracked.txt']);
  });

  it('(C2) 解析层：只有部分未跟踪条目命中并集 → 只删逐个命中项，真实未跟踪保留', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    gitExec.lsFiles = { stdout: './tracked.txt' + String.fromCharCode(0) };
    gitExec.lsTree = { stdout: 'src/a.ts' + String.fromCharCode(0) };
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'src/a.ts', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
      { path: 'docs/note.md', untracked: true, status: '?' },
    ];
    await dropPhantomUntracked(repo, out);
    expect(fmt(out)).toEqual(['? docs/note.md', '? untracked.txt']);
  });

  it('(C3) 解析层：仅 ls-files 可用（无 HEAD）时按索引逐个删除，真实未跟踪保留', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    gitExec.lsFiles = { stdout: 'tracked.txt' + String.fromCharCode(0) + 'src/a.ts' + String.fromCharCode(0) };
    gitExec.lsTree = { exitCode: 128, stdout: '' };
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
    ];
    await dropPhantomUntracked(repo, out);
    expect(fmt(out)).toEqual(['? untracked.txt']);
  });

  it('(C4) 解析层：仅 ls-tree 可用（索引不可读）时同样按 HEAD 树逐个删除', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    gitExec.lsFiles = { exitCode: 128, stdout: '' };
    gitExec.lsTree = { stdout: 'tracked.txt' + String.fromCharCode(0) + 'src/a.ts' + String.fromCharCode(0) };
    const out = [
      { path: 'tracked.txt', untracked: true, status: '?' },
      { path: 'untracked.txt', untracked: true, status: '?' },
    ];
    await dropPhantomUntracked(repo, out);
    expect(fmt(out)).toEqual(['? untracked.txt']);
  });

  it('(C5) 解析层：索引可读时 D 记录（真的从索引删除）绝不被吞掉', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    // 索引可读（退出 0）且 tracked.txt 仍在索引里 → 它的 D 记录是调用方自己的事，不是幻影。
    const listing = 'tracked.txt' + String.fromCharCode(0) + 'src/a.ts' + String.fromCharCode(0);
    gitExec.lsFiles = { stdout: listing };
    gitExec.lsTree = { stdout: listing };
    const out = [
      { path: 'tracked.txt', untracked: false, status: 'D.' },
      { path: 'untracked.txt', untracked: true, status: '?' },
    ];
    await dropPhantomUntracked(repo, out);
    expect(fmt(out)).toEqual(['? untracked.txt', 'D. tracked.txt']);
  });

  it('(C6) 解析层：没有任何未跟踪条目时不做任何删除（保持既有快速路径）', async () => {
    const repo = initRepo();
    gitExec.intercept = true;
    // 命中即失败的可辨识 payload：若实现加了删除就会把 tracked.txt 抹掉，用例即挂。
    const listing = 'tracked.txt' + String.fromCharCode(0);
    gitExec.lsFiles = { stdout: listing };
    gitExec.lsTree = { stdout: listing };
    const clean = [{ path: 'tracked.txt', untracked: false, status: '.M' }];
    await dropPhantomUntracked(repo, clean);
    expect(fmt(clean)).toEqual(['.M tracked.txt']);
    const ignoredOnly = [{ path: 'node_modules/', untracked: true, status: '!' }];
    await dropPhantomUntracked(repo, ignoredOnly);
    expect(fmt(ignoredOnly)).toEqual(['! node_modules/']);
  });

  it('(D) 对照仓：真实未跟踪目录与已跟踪改动在并集路径下原样保留', async () => {
    const repo = initRepo();
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'note.md'), '# n\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
    expect(fmt(await listDirtyPaths(repo))).toEqual(['.M src/a.ts', '.M tracked.txt', '? docs/note.md', '? untracked.txt']);
    // 同一仓破坏索引后，真实未跟踪项必须仍然在（只有幻影被删）。
    fs.rmSync(path.join(repo, '.git', 'index'));
    expect(fmt(await listDirtyPaths(repo))).toEqual(['? docs/note.md', '? untracked.txt']);
  });

  it('(E) 比较键：两侧同一归一（"./" 前缀、重复分隔符、尾部斜杠）', () => {
    expect(phantomCompareKey('x')).toBe('x');
    expect(phantomCompareKey('./x')).toBe('x');
    expect(phantomCompareKey('././x')).toBe('x');
    expect(phantomCompareKey('./src/a.ts')).toBe('src/a.ts');
    expect(phantomCompareKey('src//a.ts')).toBe('src/a.ts');
    expect(phantomCompareKey('src/a.ts/')).toBe('src/a.ts');
  });
});
