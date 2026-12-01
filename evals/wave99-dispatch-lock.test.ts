import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspaceEngine } from '../packages/engines/src/index.js';

const tempDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `berry99-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
function git(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function initRepo(): string {
  const repo = tmp('repo');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@local']);
  git(repo, ['config', 'user.name', 'T']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  return repo;
}
const lockPathOf = (repo: string): string => join(repo, '.git', 'berrycode-dispatch.lock');
const reconcile = (engine: GitWorkspaceEngine, repo: string, snapshot: Awaited<ReturnType<GitWorkspaceEngine['capturePreDispatchSnapshot']>>) =>
  engine.reconcilePostDispatch({ repoRoot: repo, snapshot, forbiddenGlobs: [], lockedPaths: [] });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Wave 99 — per-process re-entrant workspace dispatch lock', () => {
  it('(a) two concurrent captures in the SAME process both succeed and both reconcile (no self-deadlock)', async () => {
    const repo = initRepo();
    const e1 = new GitWorkspaceEngine(), e2 = new GitWorkspaceEngine();
    const [a, b] = await Promise.all([e1.capturePreDispatchSnapshot(repo, []), e2.capturePreDispatchSnapshot(repo, [])]);
    expect(a.mirrorId).not.toBe(b.mirrorId);
    expect(existsSync(lockPathOf(repo))).toBe(true);
    expect((await reconcile(e1, repo, a)).ok).toBe(true);
    expect(existsSync(lockPathOf(repo)), 'dispatch A reconcile must not release the lock owned by in-flight dispatch B').toBe(true);
    expect((await reconcile(e2, repo, b)).ok).toBe(true);
    expect(existsSync(lockPathOf(repo))).toBe(false);
  });

  it('(b) a lock owned by a live, heartbeating FOREIGN process blocks capture with a clear error after the bounded wait', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 300, dispatchLockStaleMs: 60_000 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(
      new RegExp(`Workspace dispatch lock held by live process ${process.ppid}.*waited 300ms refusing concurrent capture->reconcile`),
    );
    expect(existsSync(lockPath), 'a foreign live lock must not be reclaimed').toBe(true);
  });

  it('(c) a lock owned by a dead process is reclaimed', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = child.pid;
    expect(deadPid).toBeTypeOf('number');
    await once(child, 'close');
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() }));
    const engine = new GitWorkspaceEngine();
    const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snapshot.repoRoot).toBeTruthy();
    expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('(d) nested capture/reconcile (capture, capture, reconcile inner, reconcile outer) keeps the lock until the outer finishes', async () => {
    const repo = initRepo();
    const engine = new GitWorkspaceEngine();
    const outer = await engine.capturePreDispatchSnapshot(repo, []);
    const inner = await engine.capturePreDispatchSnapshot(repo, []);
    expect((await reconcile(engine, repo, inner)).ok).toBe(true);
    expect(existsSync(lockPathOf(repo)), 'reconciling the inner dispatch must keep the outer lock held').toBe(true);
    expect((await reconcile(engine, repo, outer)).ok).toBe(true);
    expect(existsSync(lockPathOf(repo))).toBe(false);
  });

  it('(e) fails closed when lock ownership/liveness cannot be determined (no fail-open reclaim)', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    writeFileSync(lockPath, 'not-json');
    await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 300 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/unknown owner \(fail-closed\)/);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('(f) W100: a foreign holder that releases mid-wait is picked up (queues instead of failing immediately)', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    const timer = setTimeout(() => rmSync(lockPath, { force: true }), 250);
    try {
      const engine = new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 5_000, dispatchLockStaleMs: 60_000 });
      const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
      expect(snapshot.repoRoot).toBeTruthy();
      expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally { clearTimeout(timer); }
  });

  it('(g) W100: a live same-host holder whose heartbeat went stale is reclaimed (hang recovery)', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    // host 字段留空 = 旧格式锁，按同机处理；at 已过期 → 判定挂死并回收。
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() - 60_000 }));
    const engine = new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 5_000, dispatchLockStaleMs: 1_000 });
    const started = Date.now();
    const snapshot = await engine.capturePreDispatchSnapshot(repo, []);
    expect(snapshot.repoRoot).toBeTruthy();
    expect(Date.now() - started, 'stale-lock reclaim must not wait for the full budget').toBeLessThan(5_000);
    expect((await reconcile(engine, repo, snapshot)).ok).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('(h) W100: a remote-host holder is never reclaimed by stale heartbeat (cross-machine safety)', async () => {
    const repo = initRepo(), lockPath = lockPathOf(repo);
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now() - 60_000, host: 'remote-host-id' }));
    await expect(new GitWorkspaceEngine({ dispatchLockMaxWaitMs: 400, dispatchLockStaleMs: 1_000 }).capturePreDispatchSnapshot(repo, [])).rejects.toThrow(/live process .*remote host/);
    expect(existsSync(lockPath), 'a remote-host lock must never be reclaimed locally').toBe(true);
  });
});
