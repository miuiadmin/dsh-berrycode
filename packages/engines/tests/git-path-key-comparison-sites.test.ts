/**
 * 路径比较键推广（gitPathKey）——剩余高风险比较点的回归：
 *  (a) `git-rollback` 的 F7 派发内 commit 越权判定：`git diff --name-only -z` 输出与 `evaluateWrite` 违规路径两侧都过
 *      `gitPathKey`，且 diff 调用带 `--literal-pathspecs`。用真实临时仓 + 真实 `GitWorkspaceEngine`：
 *      先做派发前快照，再在派发内提交，锁定测试改动的路径以 `./` 前缀拼写注入 `lockedPaths`，仍必须命中（旧实现漏报）。
 *      (A) 同一归一也覆盖守卫式撤销 `applyGuardedGitUndo` 的「记录内 offender 仍在 diff 里」判定。
 *  (b) `native-analyzers` 的 `isCuriaPath` 先过 `gitPathKey` 再判：`./docs/x.md` 等拼写必须命中，`docs-evil/` 不行。
 *  (c) `native-analyzers` 的 `ls-tree` 解析出的 syms/subs 与 status 路径比较两侧都过 `gitPathKey`，且 ls-tree 带 `--literal-pathspecs`：
 *      b1 = 直接断言 head-specials ls-tree 的真实 argv 带 `--literal-pathspecs`；
 *      b2 = 临时仓里普通子模块 / 符号链接的键必须是归一形态，且这些键真的决定整个 tsc 摘要；
 *      b3 = status 里的子模块路径过 `gitPathKey` 后再查 subSet（不重复进子模块目录），摘要稳定且随子模块内容变化。
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorkspaceEngine } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testing, detectNativeAnalyzers, runNativeAnalyzers } from '../src/native-analyzers.js';
import { applyGuardedGitUndo, type PendingGitUndoRecord } from '../src/git-rollback.js';

const tempDirs: string[] = [];
/** 真实分析路径共享的 head-specials 缓存（按 `commonDir\0headOid`），用后清掉以免跨用例串味。 */
const headSpecialsCache = __testing.headSpecialsCache;
afterEach(() => {
  recordDirs.clear();
  recorded.length = 0;
  headSpecialsCache.clear();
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

/** 每次经 `execHardenedGit` 打到「被记录仓库」的 git 调用 argv，供 b1 直接断言。 */
const recorded: string[][] = [];
/**
 * 被登记仓库的两种写法：`git init` 给的 cwd、以及 `fs.realpathSync` 的结果（macOS 上 /var 与 /private/var 不等长）。
 * `execHardenedGit` 把调用方传入的 root 原样当 cwd，所以两种写法都要认。
 */
const recordDirs = { add: (dir: string): void => recordDirSet.add(dir), has: (dir: string): boolean => recordDirSet.has(dir), clear: (): void => recordDirSet.clear() };
const recordDirSet = new Set<string>();
function registerRepoRoot(repoRoot: string): void {
  recordDirs.add(repoRoot);
  try {
    recordDirs.add(fs.realpathSync(repoRoot));
  } catch {
    // 已删除的临时仓无需再登记
  }
}

/**
 * 在运行期记录经 `execHardenedGit` 打到「被登记仓库」的 git argv，执行本身原样转调真实 `execFile`
 * （真实临时仓、真实 `--literal-pathspecs` 生效），调用点（cwd、env、超时）逐字节不改。
 * `execHardenedGit` 经 `node:child_process` 的 ESM 命名空间取 `execFile`，绑定不可 spy，所以整模块 mock；
 * 同一手法已在 `r5-phantom-untracked.test.ts` 用过。测试助手 `realGitIn` 用独立的 `execFileSync`，不会被记录污染。
 * 开关是运行期状态：本文件测试体里（非顶层）才打开，避免影响同文件内的其它用例。
 */
const recordGitArgv = { enabled: false };
/** 同法门控整模块 mock：只有显式打开的用例才走 mock 版 `node:child_process`，其它用例看到的是真模块。 */
const mockGuard = { enabled: false };
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: ((file: string, args: readonly string[], opts: unknown, cb: (...r: never[]) => void) => {
      const cwd = typeof opts === 'object' && opts !== null ? String((opts as { cwd?: unknown }).cwd ?? '') : '';
      if (!mockGuard.enabled) return (actual.execFile as never as (...x: unknown[]) => unknown)(file, args, opts, cb);
      if (recordGitArgv.enabled && file === 'git' && recordDirs.has(cwd)) recorded.push([...(args ?? [])].map(String));
      return (actual.execFile as never as (...x: unknown[]) => unknown)(file, args, opts, cb);
    }) as never,
  };
});

/** 在用例体内临时打开整模块 mock（真 `execFile` 仍被原样转调，只多一层记录），结束后恢复关。 */
async function withRecordedGit<T>(fn: () => Promise<T> | T): Promise<T> {
  mockGuard.enabled = true;
  recordGitArgv.enabled = true;
  recorded.length = 0;
  try {
    return await fn();
  } finally {
    recordGitArgv.enabled = false;
    mockGuard.enabled = false;
  }
}

/** 测试助手：不经 mock 的真实 `git`（与 `gitIn` 同义，单独命名强调「不记录」）。 */
const realGitIn = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * 真实临时仓：普通子模块（160000）、符号链接（120000）都在 HEAD 树里，并带 tsc 登记所需的 tsconfig / node_modules/.bin/tsc。
 * 无论 `.git` 是否为真目录都建一份独立的 `commonDir`（`GIT_DIR` + `--work-tree`）：`inspectGitHead` 只在真目录布局下
 * 才认得 HEAD，这样 b1/b2/b3 不依赖 `git init` 是否产出目录布局，也就不依赖运行环境。
 */
function initHeadSpecialsRepo() {
  const base = mkTempDir('berry-pathkey-head-specials-');
  const repoRoot = path.join(base, 'repo');
  const commonDir = path.join(base, 'gitcommondir');
  const subSrc = mkTempDir('berry-pathkey-subsrc-');
  const gitSub = (args: string[]): string => gitIn(subSrc, args);
  gitSub(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(subSrc, 'f'), 'x\n');
  fs.writeFileSync(path.join(subSrc, 'tracked.ts'), 'export const sub = 1;\n');
  gitSub(['add', '-A']);
  gitSub(['commit', '-qm', 's']);

  fs.mkdirSync(path.join(repoRoot, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'assets', 'site'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'pkg', 'mod.ts'), 'export const mod = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'assets', 'site', 'index.html'), '<!doctype html>\n');
  fs.writeFileSync(path.join(repoRoot, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
  fs.writeFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // 带 JS/TS 后缀、指向目录的符号链接：按契约让 tsc 摘要失效（b2 用它证明 head-specials 的键真的被用上）。
  fs.symlinkSync('../assets/site', path.join(repoRoot, 'pkg', 'link.ts'));

  // 先普通 `git init` 再把 `.git` 整个挪成 commonDir，工作区用 `.git` 文件（`gitdir:`）指回去：`inspectGitHead` 只认
  // 「HEAD / config 都在（真）目录里」的布局，这样 b1–b3 不依赖 `git init` 是否产出目录布局；也不做 bare 转换
  // （`core.bare=true` 会让 status 把工作区当纯仓而看不到文件）。
  execFileSync('git', ['init', '-q', '-b', 'main', repoRoot], { env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  fs.renameSync(path.join(repoRoot, '.git'), commonDir);
  fs.writeFileSync(path.join(repoRoot, '.git'), `gitdir: ${commonDir}\n`);
  const env = { ...GIT_ENV, GIT_DIR: commonDir, GIT_WORK_TREE: repoRoot };
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: repoRoot, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['add', '-A']);
  git(['commit', '-qm', 'base']);
  git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'pkg/sub']);
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  registerRepoRoot(repoRoot);
  return { repoRoot, commonDir: fs.realpathSync(commonDir), git };
}

/** HEAD 树里的特殊项按 ls-tree 原文拼写取出（不做任何归一），作为 b1/b2 的对照基线。 */
function rawHeadSpecials(git: (args: string[]) => string): { readonly syms: string[]; readonly subs: string[] } {
  const syms: string[] = [];
  const subs: string[] = [];
  for (const rec of git(['--literal-pathspecs', 'ls-tree', '-r', '-z', 'HEAD']).split('\0')) {
    const t = rec.indexOf('\t');
    if (t <= 0) continue;
    if (rec.startsWith('120000 ')) syms.push(rec.slice(t + 1));
    else if (rec.startsWith('160000 ')) subs.push(rec.slice(t + 1));
  }
  return { syms, subs };
}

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

  it('(A) guarded undo accepts offenders spelled "./"-prefixed against a gitPathKey-normalized diff', async () => {
    const { repoRoot, capturedHead, git } = initRollbackRepo();
    fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
    git(['add', '.']);
    git(['commit', '-qm', 'weaken locked test']);
    const head = git(['rev-parse', 'HEAD']);
    // 前置事实：归一侧（committedDiffPaths）给出的就是归一拼写。
    expect(git(['--literal-pathspecs', 'diff', '--name-only', '-z', capturedHead, head, '--']).split('\0').filter(Boolean)).toEqual([
      'tests/locked.test.ts',
    ]);
    // 旧实现直接 includes 比较 → `./` 拼写被误判「改动已消失」而拒撤销。
    const rec: PendingGitUndoRecord = { capturedHead, head, offenders: ['./tests/locked.test.ts'], reason: 'fixture' };
    const out = await applyGuardedGitUndo(repoRoot, rec);
    expect(out.ok, out.ok ? '' : out.reason).toBe(true);
    expect(git(['rev-parse', 'HEAD'])).toBe(capturedHead);
    expect(out.ok && out.restoredIndex).toEqual(['./tests/locked.test.ts']);
    // 判定不降级：HEAD 已回到 capturedHead 后，同一记录不再满足「仍是直接子提交」，仍须拒绝。
    const again = await applyGuardedGitUndo(repoRoot, rec);
    expect(again.ok).toBe(false);
    expect(git(['rev-parse', 'HEAD'])).toBe(capturedHead);
  });

  it('(A) guarded undo still refuses when the recorded offender is not in the capturedHead→head diff', async () => {
    const { repoRoot, capturedHead, git } = initRollbackRepo();
    fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
    git(['add', '.']);
    git(['commit', '-qm', 'weaken locked test']);
    const head = git(['rev-parse', 'HEAD']);
    // 归一只吸收拼写差异，不会把「不在 diff 里」的路径放进来。
    for (const offender of ['./tests/other.test.ts', 'src/other.ts', '../tests/locked.test.ts']) {
      const out = await applyGuardedGitUndo(repoRoot, { capturedHead, head, offenders: [offender], reason: 'fixture' });
      expect(out.ok, offender).toBe(false);
      expect(git(['rev-parse', 'HEAD'])).toBe(head);
    }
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

  it('(b1) the head-specials ls-tree call carries --literal-pathspecs (recorded real argv)', async () => {
    const { repoRoot, commonDir, git } = initHeadSpecialsRepo();
    await withRecordedGit(async () => {
      expect(await __testing.loadHeadSpecials(repoRoot)).not.toBeNull();
    });
    const calls = recorded.map((argv) => [...argv]);
    const lsTree = calls.filter((argv) => argv.includes('ls-tree'));
    expect(lsTree.length, JSON.stringify(calls)).toBe(1);
    // 加固 git 会在前面塞 `-c ...` 等全局选项；`--literal-pathspecs` 必须紧贴子命令之前。
    const sub = lsTree[0]!.indexOf('ls-tree');
    expect(lsTree[0]![sub - 1], JSON.stringify(lsTree)).toBe('--literal-pathspecs');
    expect(lsTree[0]![sub + 1]).toBe('-r');
    expect(commonDir).toContain('gitcommondir');
    expect(git(['rev-parse', '--show-toplevel'])).toBeTruthy();
  });

  it('(b2) head-special syms/subs keys are in gitPathKey form (no "./" prefix) and drive the tsc digest', async () => {
    const { repoRoot, commonDir, git } = initHeadSpecialsRepo();
    const specs = await __testing.loadHeadSpecials(repoRoot);
    const raw = rawHeadSpecials(git);
    // 前置事实：HEAD 里有普通子模块与符号链接，ls-tree 原文键本身不带 `./`；归一后必须逐项相等。
    expect(raw).toEqual({ syms: ['pkg/link.ts'], subs: ['pkg/sub'] });
    expect(specs).not.toBeNull();
    expect(specs?.syms).toEqual(raw.syms);
    expect(specs?.subs).toEqual(raw.subs);
    for (const key of [...(specs?.syms ?? []), ...(specs?.subs ?? [])]) {
      expect(key.startsWith('./') || key.includes('/./'), `key "${key}" keeps a "./" segment`).toBe(false);
      expect(__testing.gitPathKey(key)).toBe(key);
    }
    expect(fs.existsSync(path.join(commonDir, 'HEAD')) || fs.existsSync(path.join(commonDir, 'refs'))).toBe(true);

    // 命中缓存（与真实分析路径一致）时，这些归一键直接决定整个摘要：指向目录的符号链接让摘要失效，
    // 而同一仓里清掉 syms 的键后摘要照常产出（证明判定的就是这批键，不是别的东西）。
    const cacheKey = `${commonDir}\0${git(['rev-parse', 'HEAD'])}`;
    headSpecialsCache.set(cacheKey, specs!);
    expect(await __testing.tscRepoDigest(repoRoot)).toBeNull();
    headSpecialsCache.set(cacheKey, { syms: [], subs: specs!.subs });
    const withSubsOnly = await __testing.tscRepoDigest(repoRoot);
    expect(withSubsOnly).toEqual(expect.any(String));
    // 子模块键同样生效：子模块里的 git 抖动不改变摘要；子模块内容一变摘要就变。
    gitIn(path.join(repoRoot, 'pkg', 'sub'), ['status', '--porcelain']);
    expect(await __testing.tscRepoDigest(repoRoot)).toBe(withSubsOnly);
    fs.writeFileSync(path.join(repoRoot, 'pkg', 'sub', 'tracked.ts'), 'export const sub = 2;\n');
    expect(await __testing.tscRepoDigest(repoRoot)).not.toBe(withSubsOnly);
  });

  it('(b3) status submodule entries are keyed before the subSet lookup and give a stable digest', async () => {
    const { repoRoot, git } = initHeadSpecialsRepo();
    const subRoot = path.join(repoRoot, 'pkg', 'sub');
    expect(fs.existsSync(path.join(subRoot, 'tracked.ts'))).toBe(true);
    // 让 status 出现子模块路径：子模块工作区里有未提交改动。
    fs.writeFileSync(path.join(subRoot, 'dirty.ts'), 'export const dirty = 1;\n');
    const specs = (await __testing.loadHeadSpecials(repoRoot))!;
    const subSet = new Set(specs.subs);
    const { createHash } = await import('node:crypto');
    // 真跑摘要时 status 由引擎自己执行；这里直接复刻同一条命令，保证比较点吃的是同一份数据。
    const statusStdout = git([
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '-uall',
      '--ignored=matching',
      '--ignore-submodules=none',
    ]);
    const digestWith = async (status: string): Promise<{ readonly hex: string; readonly ok: boolean; readonly calls: string[] }> => {
      const h = createHash('sha256');
      let ok = false;
      const calls = await withRecordedGit(() => {
        ok = __testing.digestPorcelainV2ForTsc(repoRoot, status, subSet, new Set<string>(), h);
        return [...recorded.flat()];
      });
      return { hex: h.digest('hex'), ok, calls };
    };

    // 前置事实：status 里真出现了子模块路径，且记录里的路径就是 head-specials 的键（`1 ... pkg/sub`）。
    const statusRows = statusStdout.split('\0').filter(Boolean);
    const subRows = statusRows.filter((rec) => rec.startsWith('1 ') && rec.endsWith(' pkg/sub'));
    expect(subRows.length, statusRows.join(' | ')).toBe(1);
    const spelling = subRows[0]!.slice(subRows[0]!.lastIndexOf(' pkg/sub') + 1);
    expect(subSet.has(__testing.gitPathKey(spelling))).toBe(true);
    expect(__testing.gitPathKey(spelling)).toBe('pkg/sub');

    // 命中 subSet → 不再重复进子模块目录读文件；重复跑摘要稳定；子模块内容一变摘要就变。
    const first = await digestWith(statusStdout);
    expect(first.ok).toBe(true);
    expect(first.calls.filter((argv) => argv.includes('status') || argv.includes('ls-tree'))).toEqual([]);
    expect((await digestWith(statusStdout)).hex).toBe(first.hex);
    fs.writeFileSync(path.join(subRoot, 'tracked.ts'), 'export const sub = 2;\n');
    const changedStatus = git([
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '-uall',
      '--ignored=matching',
      '--ignore-submodules=none',
    ]);
    expect((await digestWith(changedStatus)).hex).not.toBe(first.hex);
  });
});
