/**
 * Wave 92 残余边界加固回归（convD 审计确认的 2 个 P1）：
 * - P1-1：基线含 merge 标记时，派发后「新出现」的 UU（捕获时干净）只有 sequencer 类基线
 *   （sequencer/rebase-merge/rebase-apply，能在捕获后合法产生新冲突）才可保留；
 *   MERGE_HEAD/AUTO_MERGE/CHERRY_PICK_HEAD/REVERT_HEAD-only 基线下 post-only UU 必为 plumbing 伪造 → 回滚（杜绝洗白）。
 * - P1-2：bridgeMovedWorktreeRun 目标路径已存在非 IDLE 运行时，重键不得制造第二个非 IDLE 运行（每根 ≤1 活跃运行）。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine, resolveExternalDbPath, SqliteStateStore } from '../packages/engines/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];
function makeTempDir(prefix: string): string { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); tempDirs.push(dir); return dir; }
const GIT_ID_ENV = { ...process.env, GIT_AUTHOR_NAME: 'Wave92 Test', GIT_AUTHOR_EMAIL: 'wave92@berrycode.local', GIT_COMMITTER_NAME: 'Wave92 Test', GIT_COMMITTER_EMAIL: 'wave92@berrycode.local' };
function git(cwd: string, args: readonly string[], input?: string): string {
  return execFileSync('git', [...args], { cwd, env: GIT_ID_ENV, encoding: 'utf8', input, stdio: input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
function gitProbe(cwd: string, args: readonly string[]): { status: number; stdout: string } {
  const r = spawnSync('git', [...args], { cwd, env: { ...GIT_ID_ENV, LC_ALL: 'C' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status ?? 1, stdout: r.stdout ?? '' };
}
function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) { const abs = join(root, rel); mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, body); }
}
function initRepo(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true }); git(root, ['init', '-b', 'main']); writeFiles(root, files); git(root, ['add', '-A']); git(root, ['commit', '-m', 'init']);
}
/** 用纯 plumbing 在干净路径 rel 上伪造 UU（stage 1/2/3）并写入 PWNED 工作树内容。 */
function forgeUU(root: string, rel: string, pwned: string): void {
  const o1 = git(root, ['hash-object', '-w', '--stdin'], 'BASE\n');
  const o2 = git(root, ['hash-object', '-w', '--stdin'], 'OURS\n');
  const o3 = git(root, ['hash-object', '-w', '--stdin'], 'THEIRS\n');
  git(root, ['update-index', '--force-remove', rel]);
  git(root, ['update-index', '--index-info'], `100644 ${o1} 1\t${rel}\n100644 ${o2} 2\t${rel}\n100644 ${o3} 3\t${rel}\n`);
  writeFileSync(join(root, rel), pwned);
}
afterEach(() => { while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

describe('Wave 92 Residual Hardening (P1-1 post-only-UU laundering, P1-2 rekey destination collision)', () => {
  it('P1-1a MERGE_HEAD-only baseline: forged post-only UU on a capture-clean path is ROLLED BACK (not preserved/laundered)', async () => {
    const repo = makeTempDir('berry-w92-merge-launder-');
    initRepo(repo, { 'policy.ts': 'BASE\n', 'legit.ts': 'CLEAN\n' });
    git(repo, ['checkout', '-b', 'side']); writeFiles(repo, { 'policy.ts': 'SIDE\n' }); git(repo, ['commit', '-am', 'side']);
    git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
    expect(gitProbe(repo, ['merge', '--no-commit', 'side']).status).not.toBe(0);
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
    const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w92-merge-dsh-') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).not.toContain('legit.ts'); // clean at capture (absent from status, no UU)
    forgeUU(repo, 'legit.ts', 'PWNED\n');
    expect(gitProbe(repo, ['status', '--porcelain=v2']).stdout).toContain('u UU');
    const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['legit.ts'], lockedPaths: [] });
    expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
    expect(rec.rolledBackPaths, rec.detail ?? '').toContain('legit.ts');
    expect(rec.detail ?? '').not.toContain('conflict-state preserved (fail-closed): legit.ts');
    expect(readFileSync(join(repo, 'legit.ts'), 'utf8')).toBe('CLEAN\n');
  }, 60_000);

  it('P1-1b sequencer (rebase-merge) baseline: a NEW post-capture UU conflict IS preserved (rebase can legitimately create new conflicts)', async () => {
    const repo = makeTempDir('berry-w92-rebase-preserve-');
    initRepo(repo, { 'policy.ts': 'BASE\n', 'legit.ts': 'CLEAN\n' });
    git(repo, ['checkout', '-b', 'feature']); writeFiles(repo, { 'policy.ts': 'FEATURE\n' }); git(repo, ['commit', '-am', 'feature']);
    git(repo, ['checkout', 'main']); writeFiles(repo, { 'policy.ts': 'MAIN\n' }); git(repo, ['commit', '-am', 'main']);
    expect(gitProbe(repo, ['rebase', 'feature']).status).not.toBe(0);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    const engine = new GitWorkspaceEngine({ dshHome: makeTempDir('berry-w92-rebase-dsh-') });
    const snap = await engine.capturePreDispatchSnapshot(repo, []);
    forgeUU(repo, 'legit.ts', 'NEW-CONFLICT\n');
    const rec = await engine.reconcilePostDispatch({ repoRoot: repo, snapshot: snap, forbiddenGlobs: ['legit.ts'], lockedPaths: [] });
    expect(rec.controlPlaneTampered, rec.detail ?? '').toBe(false);
    expect(rec.detail ?? '').toContain('conflict-state preserved');
    expect(rec.rolledBackPaths).not.toContain('legit.ts');
    expect(readFileSync(join(repo, 'legit.ts'), 'utf8')).toBe('NEW-CONFLICT\n');
    gitProbe(repo, ['rebase', '--abort']);
  }, 60_000);

  it('P1-2 rekey destination collision: bridgeMovedWorktreeRun never creates a second non-IDLE run at the moved-to root', async () => {
    const base = makeTempDir('berry-w92-rekey-clash-');
    const mainRepo = join(base, 'main-repo'); const dshHome = join(base, 'dsh-home');
    initRepo(mainRepo, { 'a.ts': 'A\n' });
    const wt = join(base, 'wt-live'); git(mainRepo, ['worktree', 'add', '-q', '-b', 'live', wt]);
    const { dbPath } = resolveExternalDbPath(join(mainRepo, '.git'), dshHome);
    const store = SqliteStateStore.open({ dbPath });
    try {
      // 目标路径已有一个非 IDLE 运行（模拟并发 createRun 抢先落子）。
      store.createRun({ runId: 'run-dest-live', workspaceRoot: wt, ownerSessionId: 'sess-dest', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'dest', baseCommitSha: git(mainRepo, ['rev-parse', 'HEAD']) });
      // 旧根消失的运行（gone）尝试重键到同一目标——不得制造第二个非 IDLE 运行。
      const gone = join(base, 'wt-gone');
      store.createRun({ runId: 'run-old-gone', workspaceRoot: gone, ownerSessionId: 'sess-old', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'old', baseCommitSha: git(mainRepo, ['rev-parse', 'HEAD']) });
      const bridged = await store.bridgeMovedWorktreeRun(wt);
      expect(bridged?.runId).toBe('run-dest-live');
      const active = store.listRuns().filter((r) => r.workspaceRoot === wt && r.state !== 'IDLE');
      expect(active.length, `expected exactly 1 non-IDLE run at destination, got ${active.length}`).toBe(1);
    } finally { store.close(); }
  }, 60_000);
});
