/**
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

describe('berrycode status: pending_git_undo block (read-only)', () => {
  it('prints captured HEAD, current HEAD, offenders and the next step; does not write the DB', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE'); // operator already ran `rollback --reanchor`
    appendEvent(dbPath, pendingPayload(repo));
    const before = readFileSync(dbPath);

    const res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.exitCode, res.stderr).toBe(0);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const captured = git(repo, ['rev-parse', 'HEAD~1']);
    expect(res.stdout).toContain('pending_git_undo');
    expect(res.stdout).toContain(`captured=${captured.slice(0, 12)}`);
    expect(res.stdout).toContain(`head=${head.slice(0, 12)}`);
    for (const o of ['packages/locked/a.ts', 'docs/forbidden.md']) expect(res.stdout).toContain(o);
    expect(res.stdout).toMatch(/\/berry resume.*rollback --reanchor/);
    expect(readFileSync(dbPath).equals(before), 'status must not write the state DB').toBe(true);
  });

  it('names the withheld step while the run is still CONTROL_PLANE_TAMPERED', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE');
    appendEvent(dbPath, pendingPayload(repo));
    setPauseReason(dbPath, 'CONTROL_PLANE_TAMPERED');
    const res = await runCli(['status'], { cwd: repo, dshHome });
    // The DB itself is consistent, so status opens; the block points at the human step.
    expect(res.stdout).toContain('rollback --reanchor');
  });

  it('omits the block once a pending_git_undo_resolved marker follows', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE');
    appendEvent(dbPath, pendingPayload(repo));
    appendEvent(dbPath, { action: 'pending_git_undo_resolved', applied: true });
    const res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('run=run-1');
    expect(res.stdout).not.toContain('pending_git_undo');
  });

  it('readPendingGitUndo returns the latest unresolved record and null when none', () => {
    const { repo, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo), 'HUMAN_PAUSE');
    let s = SqliteStateStore.open({ dbPath });
    expect(readPendingGitUndo('run-1', s)).toBeNull();
    s.close();
    appendEvent(dbPath, pendingPayload(repo));
    s = SqliteStateStore.open({ dbPath });
    const rec = readPendingGitUndo('run-1', s);
    expect(rec).not.toBeNull();
    expect(rec!.offenders).toEqual(['packages/locked/a.ts', 'docs/forbidden.md']);
    expect(rec!.head).toBe(git(repo, ['rev-parse', 'HEAD']));
    s.close();
    appendEvent(dbPath, { action: 'pending_git_undo_resolved', applied: true });
    s = SqliteStateStore.open({ dbPath });
    expect(readPendingGitUndo('run-1', s)).toBeNull();
    s.close();
  });
});
