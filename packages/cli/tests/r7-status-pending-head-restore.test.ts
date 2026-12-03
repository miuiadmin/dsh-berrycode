/**
 * R7: `berrycode status` surfaces a `checkpoint{action:'pending_git_head_restore'}` (HEAD moved to a non-child commit inside a
 * dispatch) as a read-only block: captured/current HEAD, "HEAD is not moved automatically", human decision. Same harness as
 * r5-status-pending-git-undo; the V2-R5 header below describes that harness.
 * V2-R5: `berrycode status` surfaces a pending F7 git undo (R4 residual). A `checkpoint{action:'pending_git_undo'}`
 * event without a later `pending_git_undo_resolved` prints a `pending_git_undo` block (captured HEAD, current HEAD,
 * offenders, next step). Status stays read-only: the DB bytes and the event count are unchanged by the read.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExternalDbPath, SqliteStateStore } from '@berrycode/engines';
import { readPendingGitUndo } from '../src/v2-commands.js';
import { runCli } from '../src/bin.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const git = (repo: string, args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function setup(): { repo: string; dshHome: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-cli-pending-undo-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'T']);
  git(repo, ['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(repo, ['add', 'a.ts']);
  git(repo, ['commit', '-m', 'init']);
  const dshHome = join(dir, 'dsh');
  const { dbPath } = resolveExternalDbPath(realpathSync(join(repo, '.git')), dshHome);
  return { repo, dshHome, dbPath };
}

const tr = (event: string, from: string, to: string, extra: Record<string, unknown> = {}) => JSON.stringify({ event, from, to, ...extra });

function seedPausedRun(dbPath: string, ws: string, pauseReason: 'HUMAN_PAUSE' | 'CONTROL_PLANE_TAMPERED'): void {
  const s = SqliteStateStore.open({ dbPath, now: () => 1_000 });
  s.createRun({ runId: 'run-1', workspaceRoot: ws, ownerSessionId: 's1', ownerPid: 1, leaseMs: 1, tier: 2, originalObjective: 'o', baseCommitSha: 'a' });
  s.runInShortTx((tx) => {
    tx.updateRunState('run-1', 'PAUSED', null);
    tx.appendEvent('run-1', 'transition', tr('pause_or_stop', 'SCOPING', 'PAUSED', { reason: pauseReason, pauseReason }));
    s.updateRunFields('run-1', { pauseReason });
  });
  s.close();
}

function appendEvent(dbPath: string, payload: Record<string, unknown>): void {
  const s = SqliteStateStore.open({ dbPath });
  s.takeoverRunLease('run-1', 's2', process.pid, 60_000);
  s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', JSON.stringify(payload)));
  s.close();
}

function setPauseReason(dbPath: string, pauseReason: string): void {
  const s = SqliteStateStore.open({ dbPath });
  s.takeoverRunLease('run-1', 's2', process.pid, 60_000);
  s.updateRunFields('run-1', { pauseReason });
  s.close();
}

function pendingPayload(repo: string): Record<string, unknown> {
  const captured = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'b.ts'), 'export const b = 2;\n');
  git(repo, ['add', 'b.ts']);
  git(repo, ['commit', '-m', 'in-dispatch commit carrying locked paths']);
  return {
    action: 'pending_git_undo',
    runId: 'run-1',
    workspaceRoot: realpathSync(repo),
    capturedHead: captured,
    head: git(repo, ['rev-parse', 'HEAD']),
    offenders: ['packages/locked/a.ts', 'docs/forbidden.md'],
    reason: 'CONTROL_PLANE_TAMPERED',
  };
}


function headRestorePayload(repo: string): Record<string, unknown> {
  const captured = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['commit', '--allow-empty', '-qm', 'later']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['reset', '--hard', '-q', captured]);
  git(repo, ['checkout', '-q', '--detach', head]);
  return {
    action: 'pending_git_head_restore',
    runId: 'run-1',
    workspaceRoot: realpathSync(repo),
    capturedHead: captured,
    head,
    offenders: [],
    reason: 'HEAD moved inside a dispatch (reset --hard to a non-child commit)',
  };
}

describe('berrycode status: pending_git_head_restore block (R7, read-only)', () => {
  it('readPendingGitUndo surfaces the head_restore record with its action and no offenders', () => {
    const { repo, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'CONTROL_PLANE_TAMPERED');
    appendEvent(dbPath, headRestorePayload(repo));
    const s = SqliteStateStore.open({ dbPath });
    const rec = readPendingGitUndo('run-1', s);
    s.close();
    expect(rec).not.toBeNull();
    expect(rec!.action).toBe('pending_git_head_restore');
    expect(rec!.offenders).toEqual([]);
    expect(rec!.head).toBe(git(repo, ['rev-parse', 'HEAD']));
    expect(rec!.capturedHead).toBe(git(repo, ['rev-parse', 'HEAD^']));
  });

  it('prints captured/current HEAD, says HEAD is never moved automatically, and does not write the DB', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE');
    const payload = headRestorePayload(repo);
    appendEvent(dbPath, payload);
    const before = readFileSync(dbPath);
    const headBefore = git(repo, ['rev-parse', 'HEAD']);

    const res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('pending_git_head_restore');
    expect(res.stdout).toContain(`captured=${String(payload.capturedHead).slice(0, 12)}`);
    expect(res.stdout).toContain(`current=${headBefore.slice(0, 12)}`);
    expect(res.stdout).toMatch(/not moved automatically/i);
    expect(res.stdout).not.toMatch(/offender:/);
    expect(readFileSync(dbPath).equals(before), 'status must not write the state DB').toBe(true);
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('a later pending_git_undo_resolved marker clears it; a F7 record is still rendered the F7 way', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE');
    appendEvent(dbPath, headRestorePayload(repo));
    appendEvent(dbPath, pendingPayload(repo));
    let res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.stdout).toContain('in-dispatch commit');
    expect(res.stdout).not.toContain('pending_git_head_restore');
    appendEvent(dbPath, { action: 'pending_git_undo_resolved', applied: true });
    res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.stdout).not.toContain('pending_git_');
  });
});
