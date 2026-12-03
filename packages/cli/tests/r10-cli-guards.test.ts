import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExternalDbPath, runSqliteMigrations, SqliteStateStore } from '@berrycode/engines';
import { runCli } from '../src/bin.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(): { repo: string; dshHome: string; dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-r10-cli-'));
  temps.push(dir);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'T']);
  git(['config', 'user.email', 't@x.local']);
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  const dshHome = join(dir, 'dsh');
  const { dbPath } = resolveExternalDbPath(realpathSync(join(repo, '.git')), dshHome);
  return { repo, dshHome, dbPath, dir };
}

function seedV1ActiveRun(dbPath: string, ws: string, ownerPid: number, leaseExpiresAt: number): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    runSqliteMigrations(db, { dbPath, targetVersion: 1 });
    const now = Date.now();
    db.prepare(
      `INSERT INTO runs (
        run_id, workspace_root, owner_session_id, owner_pid, lease_expires_at,
        tier, state, original_objective, current_objective, base_commit_sha, started_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 2, 'EXECUTING', 'obj', 'obj', 'abc123', ?, ?)`,
    ).run('run-v1', ws, 'sess-1', ownerPid, leaseExpiresAt, now, now);
  } finally {
    db.close();
  }
}

describe('R10 P1: CLI rollback --reanchor and migrate guards', () => {
  it('refuses rollback --reanchor on a tampered DB when caller descends from raw owner_pid', async () => {
    const { repo, dshHome, dbPath, dir } = setup();
    const ws = realpathSync(repo);
    const s = SqliteStateStore.open({ dbPath });
    s.createRun({
      runId: 'run-1',
      workspaceRoot: ws,
      ownerSessionId: 's1',
      ownerPid: 424242,
      leaseMs: 60_000,
      tier: 2,
      originalObjective: 'o',
      baseCommitSha: 'a',
    });
    s.runInShortTx((tx) => {
      tx.updateRunState('run-1', 'PAUSED', null);
      tx.appendEvent(
        'run-1',
        'transition',
        JSON.stringify({ event: 'pause_or_stop', from: 'SCOPING', to: 'PAUSED', reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' }),
      );
      s.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' });
    });
    s.close();

    // Save older snapshot, advance live DB, then restore older copy -> tampered rollback state
    const older = join(dir, 'older.db');
    copyFileSync(dbPath, older);
    const s2 = SqliteStateStore.open({ dbPath, now: () => Date.now() + 1_800_002 });
    s2.takeoverRunLease('run-1', 's2', 424242, 60_000);
    s2.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"tail":2}'));
    s2.close();
    copyFileSync(older, dbPath);

    expect((await runCli(['status'], { cwd: repo, dshHome })).stderr).toContain('CONTROL_PLANE_TAMPERED');

    // Descendant of owner_pid=424242 MUST be refused even though DB is tampered!
    const denied = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, isTty: true, ppidChain: [99999, 424242] });
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr).toContain('424242');

    // Legitimate human caller (not descending from 424242) can still re-anchor
    const allowed = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, isTty: true, ppidChain: [99999, 88888] });
    expect(allowed.exitCode, allowed.stderr).toBe(0);
    expect(allowed.stdout).toContain('Re-anchored');
  });

  it('migrate fails closed when an active run holds a live lease and live owner_pid, and succeeds when expired or dead', async () => {
    const liveCase = setup();
    seedV1ActiveRun(liveCase.dbPath, realpathSync(liveCase.repo), process.pid, Date.now() + 60_000);
    const blocked = await runCli(['migrate'], { cwd: liveCase.repo, dshHome: liveCase.dshHome });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stderr.toLowerCase()).toMatch(/lease|active|owner|live/);
    expect(existsSync(`${liveCase.dbPath}.v1.bak`)).toBe(false);
    const ro = new DatabaseSync(liveCase.dbPath, { readOnly: true });
    try {
      expect((ro.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1);
    } finally {
      ro.close();
    }

    const expiredCase = setup();
    seedV1ActiveRun(expiredCase.dbPath, realpathSync(expiredCase.repo), process.pid, Date.now() - 10_000);
    const migratedExpired = await runCli(['migrate'], { cwd: expiredCase.repo, dshHome: expiredCase.dshHome });
    expect(migratedExpired.exitCode, migratedExpired.stderr).toBe(0);
    expect(migratedExpired.stdout).toMatch(/v1 -> v2/);

    const deadCase = setup();
    seedV1ActiveRun(deadCase.dbPath, realpathSync(deadCase.repo), 999_999_99, Date.now() + 60_000);
    const migratedDead = await runCli(['migrate'], { cwd: deadCase.repo, dshHome: deadCase.dshHome });
    expect(migratedDead.exitCode, migratedDead.stderr).toBe(0);
    expect(migratedDead.stdout).toMatch(/v1 -> v2/);
  });
});
