/**
 * Wave 96 coverage-gap regression（源自只读覆盖率审计的「最高风险未测分支」清单）。
 *
 * 本文件只锁定失败关闭（fail-closed）语义，优先级是「任何可能静默变成 fail-open 的路径」：
 * - attrsTrusted 批量视图：(a) 任一视图非零退出、(b) check-attr 输出截断/乱序/只回第二路径、
 *   (d) 全部候选被过滤时懒批量不得 spawn check-attr、以及 (e) N>1 候选时逐路径归因。
 * - governed git status：(c) 300 字符截断 + 空白折叠（不泄漏无界 stderr）、
 *   (d) 直接面向 CLI 的 listDirtyPaths 仍以 GitStatusUnavailableError/FIREWALL_BLOCKED 受控抛出。
 *
 * 手法：在 PATH 最前面放一个 `git` 垫片，默认把所有子命令原样委派给真实 git，只对被测子命令
 * （check-attr 或 status）注入失败/畸形输出。这样引擎的其它 Git 调用（rev-parse/config/ls-tree/
 * checkout/cat-file…）保持真实，分支被精确钉住。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitStatusUnavailableError, GitWorkspaceEngine, listDirtyPaths } from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
const BASE_PATH = process.env.PATH;
const REAL_GIT = (() => {
  try {
    return execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  } catch {
    return '/usr/bin/git';
  }
})();

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const GIT_ID_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Wave96 Test',
  GIT_AUTHOR_EMAIL: 'wave96@berrycode.local',
  GIT_COMMITTER_NAME: 'Wave96 Test',
  GIT_COMMITTER_EMAIL: 'wave96@berrycode.local',
};

function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], {
    cwd,
    env: GIT_ID_ENV,
    encoding: 'utf8',
    input,
    stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function gitTry(cwd: string, args: readonly string[]): { readonly status: number; readonly stdout: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '' };
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function initRepo(root: string, files: Record<string, string | Buffer>): void {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'init']);
}

const engine = (options: { readonly maxMirrorBytes?: number } = {}): GitWorkspaceEngine =>
  new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w96-dsh-'), ...options });

/** PATH 垫片：记录每次 git argv，最后原样 exec 真实 git；body 可在 exec 前注入失败/畸形输出。 */
function installGitShim(body: string): { readonly bin: string; readonly log: string } {
  const bin = makeTempDir('berry-w96-bin-');
  const log = join(bin, 'git.log');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nREAL_GIT='${REAL_GIT}'\nprintf '%s\\n' "$*" >> '${log}'\n${body}\nexec "$REAL_GIT" "$@"\n`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  return { bin, log };
}

async function withShimPath<T>(bin: string, run: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${BASE_PATH ?? ''}`;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
}

const SHIM_FAIL_ALL_ATTRS = `case "$*" in *check-attr*) exit 1;; esac`;
const SHIM_FAIL_HEAD_ATTRS = `attr=0; head=0
for a in "$@"; do
  [ "$a" = "check-attr" ] && attr=1
  [ "$a" = "--source=HEAD" ] && head=1
done
if [ "$attr" = "1" ] && [ "$head" = "1" ]; then exit 1; fi`;
const ATTR_NAMES = ['filter', 'working-tree-encoding', 'text', 'eol', 'ident', 'crlf'] as const;
const attrTriples = (path: string, attrs: readonly string[], values: readonly string[]): string =>
  attrs.map((a, i) => `${path}\0${a}\0${values[i] ?? 'unspecified'}`).join('\0');

/** malformed 垫片：只拦截 check-attr，按变体打印畸形 stdout（其它子命令照常委派）。 */
function malformedAttrsShim(payload: string): string {
  return `attr=0
for a in "$@"; do [ "$a" = "check-attr" ] && attr=1; done
if [ "$attr" = "1" ]; then
  printf '${payload}'
  exit 0
fi`;
}

const UNSPECIFIED = ATTR_NAMES.map(() => 'unspecified');

afterEach(() => {
  if (BASE_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = BASE_PATH;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Wave 96 — attrsTrusted batch must fail closed, never silently check out untrusted bytes', () => {
  it('(a) any non-zero check-attr view (all, or only --source=HEAD) collapses views to null and preserves tampered bytes', async () => {
    for (const [label, body] of [
      ['every check-attr call fails', SHIM_FAIL_ALL_ATTRS],
      ['only the --source=HEAD view fails', SHIM_FAIL_HEAD_ATTRS],
    ] as const) {
      const repo = makeTempDir('berry-w96-attr-fail-');
      initRepo(repo, { 'tracked.txt': 'original\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      const tampered = Buffer.from(`tampered-${label.length}\n`);
      writeFileSync(join(repo, 'tracked.txt'), tampered);
      const { bin } = installGitShim(body);
      const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
      expect(res.ok, `${label}: attrs must never be trusted`).toBe(false);
      expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.rolledBackPaths, `${label}: must never report rolledBack`).not.toContain('tracked.txt');
      expect(readFileSync(join(repo, 'tracked.txt')).equals(tampered), `${label}: fail-closed must preserve tampered bytes`).toBe(true);
      expect(res.detail ?? '', `${label}: rollback must be reported failed`).toContain('rollback failed: tracked.txt');
    }
  }, 60_000);

  it('(b) truncated / garbled / second-path-only check-attr stdout fails closed, while a well-formed control still rolls back', async () => {
    const variants = [
      ['one record fewer', malformedAttrsShim(attrTriples('tracked.txt', ATTR_NAMES.slice(0, 5), UNSPECIFIED.slice(0, 5)))],
      ['extra garbled record', malformedAttrsShim(`garbage\0filter\0unspecified\0${attrTriples('tracked.txt', ATTR_NAMES, UNSPECIFIED)}`)],
    ] as const;
    for (const [label, body] of variants) {
      const repo = makeTempDir('berry-w96-attr-bad-');
      initRepo(repo, { 'tracked.txt': 'original\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      const tampered = Buffer.from('TAMPERED\n');
      writeFileSync(join(repo, 'tracked.txt'), tampered);
      const { bin } = installGitShim(body);
      const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
      expect(res.ok, label).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.rolledBackPaths, `${label}: malformed attrs must not be laundered as rolledBack`).not.toContain('tracked.txt');
      expect(readFileSync(join(repo, 'tracked.txt')).equals(tampered), `${label}: bytes must be preserved`).toBe(true);
      expect(res.detail ?? '', label).toContain('rollback failed: tracked.txt');
    }

    // 第三变体：两个候选，只回第二个路径的三元组 —— 首个路径解析失败必须让整批不可信。
    {
      const repo = makeTempDir('berry-w96-attr-two-');
      initRepo(repo, { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      const tamperedA = Buffer.from('TAMPERED-A\n'), tamperedB = Buffer.from('TAMPERED-B\n');
      writeFileSync(join(repo, 'a.txt'), tamperedA);
      writeFileSync(join(repo, 'b.txt'), tamperedB);
      const { bin } = installGitShim(malformedAttrsShim(attrTriples('b.txt', ATTR_NAMES, UNSPECIFIED)));
      const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['a.txt', 'b.txt'], lockedPaths: [] }));
      expect(res.ok).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.rolledBackPaths).toEqual([]);
      expect(readFileSync(join(repo, 'a.txt')).equals(tamperedA)).toBe(true);
      expect(readFileSync(join(repo, 'b.txt')).equals(tamperedB)).toBe(true);
      expect(res.detail ?? '').toContain('rollback failed: a.txt, b.txt');
    }

    // 阳性对照：同一夹具下垫片只做日志委派 → 属性视图一致，回滚照常成功。
    {
      const repo = makeTempDir('berry-w96-attr-control-');
      initRepo(repo, { 'tracked.txt': 'original\n' });
      const e = engine();
      const snap = await e.capturePreDispatchSnapshot(repo, []);
      writeFileSync(join(repo, 'tracked.txt'), 'control-tamper\n');
      const { bin } = installGitShim('');
      const res = await withShimPath(bin, () => e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['tracked.txt'], lockedPaths: [] }));
      expect(res.ok).toBe(false);
      expect(res.rolledBackPaths).toContain('tracked.txt');
      expect(readFileSync(join(repo, 'tracked.txt'), 'utf8')).toBe('original\n');
      expect(res.detail ?? '').not.toContain('rollback failed');
    }
  }, 60_000);

  it('(e) N>1 candidates are attributed per path: the diverging path fails closed while the sibling rolls back', async () => {
    const repo = makeTempDir('berry-w96-attr-perpath-');
    initRepo(repo, { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
    // 未跟踪 .gitattributes 只改写 a.txt；把 a.txt 规范成 UTF-16LE，使捕获时工作树是 git-clean 的。
    writeFiles(repo, { '.gitattributes': 'a.txt working-tree-encoding=UTF-16LE\n' });
    git(repo, ['checkout', '--', 'a.txt']);
    expect(git(repo, ['status', '--porcelain', '--', 'a.txt', 'b.txt'])).toBe('');
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);
    const tamperedA = Buffer.from('TAMPERED-A\n'), tamperedB = Buffer.from('TAMPERED-B\n');
    writeFileSync(join(repo, 'a.txt'), tamperedA);
    writeFileSync(join(repo, 'b.txt'), tamperedB);
    const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['a.txt', 'b.txt'], lockedPaths: [] });
    expect(res.ok).toBe(false);
    expect(res.controlPlaneTampered, res.detail ?? '').toBe(false);
    // 批量结果必须按路径归因，而不是「一个不一致就把整批报成失败/成功」。
    expect(res.rolledBackPaths, res.detail ?? '').toContain('b.txt');
    expect(res.rolledBackPaths).not.toContain('a.txt');
    expect(readFileSync(join(repo, 'a.txt')).equals(tamperedA), 'untrusted a.txt must keep tampered bytes').toBe(true);
    expect(readFileSync(join(repo, 'b.txt'), 'utf8'), 'trusted b.txt must be byte-exactly restored').toBe('beta\n');
    expect(res.detail ?? '').toContain('rollback failed: a.txt');
  }, 60_000);

  it('(d) lazy batch: untracked-delete / restoreSnap / skippedTooLarge / conflict-preserved never spawn check-attr', async () => {
    const { bin, log } = installGitShim('');
    await withShimPath(bin, async () => {
      const cases: { readonly label: string; readonly run: () => Promise<{ readonly ok: boolean; readonly code: string; readonly detail: string; readonly rolled: readonly string[] }> }[] = [];

      // 1) 新出现的未跟踪文件：rmSync 分支，属性面无关。
      {
        const repo = makeTempDir('berry-w96-lazy-untracked-');
        initRepo(repo, { 'keep.txt': 'keep\n' });
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'new.txt'), 'pwned\n');
        cases.push({
          label: 'untracked-delete',
          run: async () => {
            const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['new.txt'], lockedPaths: [] });
            expect(existsSync(join(repo, 'new.txt'))).toBe(false);
            return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
          },
        });
      }

      // 2) 捕获时已是脏文件（有字节镜像）→ restoreSnap 分支。
      {
        const repo = makeTempDir('berry-w96-lazy-restore-');
        initRepo(repo, { 'dirty.txt': 'HEAD\n' });
        writeFileSync(join(repo, 'dirty.txt'), 'captured\n');
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'dirty.txt'), 'tampered\n');
        cases.push({
          label: 'restoreSnap',
          run: async () => {
            const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['dirty.txt'], lockedPaths: [] });
            expect(readFileSync(join(repo, 'dirty.txt'), 'utf8')).toBe('captured\n');
            return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
          },
        });
      }

      // 3) 超过 maxMirrorBytes 的脏预镜像 → skippedTooLarge 分支（失败关闭保留现场）。
      {
        const repo = makeTempDir('berry-w96-lazy-oversized-');
        initRepo(repo, { 'big.bin': 'A'.repeat(64) });
        writeFileSync(join(repo, 'big.bin'), 'B'.repeat(64));
        const e = engine({ maxMirrorBytes: 32 });
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'big.bin'), 'C'.repeat(80));
        cases.push({
          label: 'skippedTooLarge',
          run: async () => {
            const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['big.bin'], lockedPaths: [] });
            expect(readFileSync(join(repo, 'big.bin'), 'utf8')).toBe('C'.repeat(80));
            return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
          },
        });
      }

      // 4) 捕获时已处于真实 merge 冲突（UU + MERGE_HEAD 基线）→ conflict-preserved 分支。
      {
        const repo = makeTempDir('berry-w96-lazy-conflict-');
        initRepo(repo, { 'policy.ts': 'BASE\n' });
        git(repo, ['checkout', '-b', 'side']);
        writeFiles(repo, { 'policy.ts': 'SIDE\n' });
        git(repo, ['commit', '-am', 'side']);
        git(repo, ['checkout', 'main']);
        writeFiles(repo, { 'policy.ts': 'MAIN\n' });
        git(repo, ['commit', '-am', 'main']);
        expect(gitTry(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
        expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
        expect(gitTry(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
        const e = engine();
        const snap = await e.capturePreDispatchSnapshot(repo, []);
        writeFileSync(join(repo, 'policy.ts'), 'HUMAN-RESOLUTION-IN-PROGRESS\n');
        cases.push({
          label: 'conflict-preserved',
          run: async () => {
            const r = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['policy.ts'], lockedPaths: [] });
            expect(readFileSync(join(repo, 'policy.ts'), 'utf8')).toBe('HUMAN-RESOLUTION-IN-PROGRESS\n');
            expect(r.detail ?? '').toContain('conflict-state preserved');
            return { ok: r.ok, code: r.violationCode ?? '', detail: r.detail ?? '', rolled: r.rolledBackPaths };
          },
        });
      }

      const results: { label: string; ok: boolean; code: string; rolled: readonly string[] }[] = [];
      for (const c of cases) {
        const r = await c.run();
        expect(r.ok, `${c.label}: every filtered branch must still fail closed`).toBe(false);
        expect(r.code, c.label).toBe('FIREWALL_BLOCKED');
        results.push({ label: c.label, ok: r.ok, code: r.code, rolled: r.rolled });
      }
      // 懒批量语义：全部候选被过滤时，check-attr 一次都不该 spawn。
      const attrCalls = readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('check-attr'));
      expect(attrCalls, `unexpected eager check-attr spawn(s): ${attrCalls.join(' | ')}`).toEqual([]);
      // 「相同结果」= 四条过滤分支都维持 ok:false / FIREWALL_BLOCKED 的受控形态。
      expect(new Set(results.map((r) => `${r.ok}:${r.code}`))).toEqual(new Set(['false:FIREWALL_BLOCKED']));
    });
  }, 60_000);
});

describe('Wave 96 — governed git status stays bounded and typed at every public edge', () => {
  it('(c) status stderr is whitespace-collapsed and hard-bounded to 300 chars (no unbounded stderr leak)', async () => {
    const repo = makeTempDir('berry-w96-status-bound-');
    initRepo(repo, { 'tracked.txt': 'clean\n' });
    const e = engine();
    const snap = await e.capturePreDispatchSnapshot(repo, []);

    const noisy = `fatal: unable to read index\n\n\t   ${'junk '.repeat(400)}\nSUPERSECRET-TOKEN-TAIL\n`;
    expect(noisy.length).toBeGreaterThan(1024);
    const expectedBounded = noisy.trim().replace(/\s+/g, ' ').slice(0, 300);
    expect(expectedBounded).toHaveLength(300);

    const { bin } = installGitShim('');
    const stderrFile = join(bin, 'status.stderr');
    writeFileSync(stderrFile, noisy);
    // 重写垫片：仅 status 子命令失败，其余委派。
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase "$*" in *status*) cat '${stderrFile}' >&2; exit 128;; esac\nexec '${REAL_GIT}' "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);

    await withShimPath(bin, async () => {
      const err = await listDirtyPaths(repo).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(GitStatusUnavailableError);
      const typed = err as GitStatusUnavailableError;
      const expected = `git status unavailable: exit 128: ${expectedBounded}`;
      expect(typed.message).toBe(expected);
      expect(typed.detail).toBe(`exit 128: ${expectedBounded}`);
      expect(typed.code).toBe('FIREWALL_BLOCKED');
      // 折叠后不得残留换行/制表/连续空白；尾部秘密必须被截断，不随无界 stderr 泄漏。
      expect(expectedBounded).not.toMatch(/[\n\t]/);
      expect(expectedBounded).not.toMatch(/\s{2,}/);
      expect(typed.message.length).toBeLessThan(400);
      expect(typed.message).not.toContain('SUPERSECRET-TOKEN-TAIL');

      const res = await e.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: [], lockedPaths: [] });
      expect(res.ok).toBe(false);
      expect(res.violationCode).toBe('FIREWALL_BLOCKED');
      expect(res.controlPlaneTampered).toBe(false);
      expect(res.detail, 'reconcile must rewrap the exact same bounded text').toBe(expected);
      expect(res.detail).not.toContain('SUPERSECRET-TOKEN-TAIL');
    });
  }, 60_000);

  it('(d) listDirtyPaths rethrows the typed GitStatusUnavailableError/FIREWALL_BLOCKED contract', async () => {
    const repo = makeTempDir('berry-w96-status-direct-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Wave96 Test']);
    git(repo, ['config', 'user.email', 'wave96@berrycode.local']);
    git(repo, ['config', 'status.renames', 'true']);
    writeFileSync(join(repo, 'aa.txt'), 'same-content-for-rename\n', 'utf8');
    writeFileSync(join(repo, 'bb.txt'), 'same-content-for-rename\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);
    git(repo, ['update-index', '--index-version', '2']);
    corruptIndexDuplicateRenameTargets(join(repo, '.git', 'index'));
    expect(git(repo, ['ls-files']).split('\n').filter(Boolean)).toEqual(['cc.txt', 'cc.txt']);
    expect(gitTry(repo, ['status', '--porcelain=v2', '-z', '-uall', '--ignored=matching', '--ignore-submodules=none']).status).not.toBe(0);

    await expect(listDirtyPaths(repo)).rejects.toMatchObject({
      name: 'GitStatusUnavailableError',
      code: 'FIREWALL_BLOCKED',
    });
    const err = await listDirtyPaths(repo).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GitStatusUnavailableError);
    expect((err as Error).message).toContain('git status unavailable:');
    expect((err as Error).message).toContain('BUG: wt-status.c');
  }, 60_000);
});

/**
 * Wave 95 的确定性索引损坏配方：把两个等长 v2 索引条目改写成同一路径并重封 SHA-1 trailer，
 * 使 `git status --porcelain=v2` 在 rename detection 阶段以 `wt-status.c` BUG 非零退出。
 * 截断/乱改校验和会被 git 2.54 静默容忍或自动重建，永远到不了失败分支。
 */
function corruptIndexDuplicateRenameTargets(indexPath: string): void {
  const buf = readFileSync(indexPath);
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) throw new Error('not a git index');
  const count = buf.readUInt32BE(8), end = buf.length - 20;
  let off = 12;
  for (let i = 0; i < count; i += 1) {
    const flags = buf.readUInt16BE(off + 60), ext = (flags & 0x4000) ? 2 : 0;
    const nameStart = off + 62 + ext, nameLen = flags & 0x0fff, nul = nameLen < 0x0fff ? nameStart + nameLen : buf.indexOf(0, nameStart);
    if (nul - nameStart !== 6) throw new Error(`unexpected index path length ${nul - nameStart}`);
    buf.write('cc.txt', nameStart, 'utf8');
    off += ((nul - off) + 8) & ~7;
  }
  buf.write(createHash('sha1').update(buf.subarray(0, end)).digest().toString('hex'), end, 'hex');
  writeFileSync(indexPath, buf);
}
