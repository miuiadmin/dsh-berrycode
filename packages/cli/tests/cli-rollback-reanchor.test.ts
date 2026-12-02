/**
 * V2-R3 S1 escape hatch: `berrycode rollback --reanchor` (TTY-gated, human-only) re-establishes the rollback anchor from
 * the CURRENT state.db and clears CONTROL_PLANE_TAMPERED pause_reason for runs whose rows/events are internally consistent.
 * A DB that is still internally inconsistent is refused.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExternalDbPath, SqliteStateStore } from '@berrycode/engines';
import { runCli } from '../src/bin.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function setup(): { repo: string; dshHome: string; dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-cli-reanchor-'));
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

const tr = (event: string, from: string, to: string, extra: Record<string, unknown> = {}) => JSON.stringify({ event, from, to, ...extra });

function seedPausedRun(dbPath: string, ws: string): void {
  const s = SqliteStateStore.open({ dbPath, now: () => 1_000 });
  s.createRun({ runId: 'run-1', workspaceRoot: ws, ownerSessionId: 's1', ownerPid: 1, leaseMs: 1, tier: 2, originalObjective: 'o', baseCommitSha: 'a' });
  s.runInShortTx((tx) => {
    tx.updateRunState('run-1', 'PAUSED', null);
    tx.appendEvent('run-1', 'transition', tr('pause_or_stop', 'SCOPING', 'PAUSED', { reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' }));
    s.updateRunFields('run-1', { pauseReason: 'HUMAN_PAUSE' });
  });
  s.close();
}

const human = { isTty: true, ppidChain: [99999, 88888] };

describe('berrycode rollback --reanchor (human escape hatch after a repaired state.db)', () => {
  it('re-anchors a restored older copy so status/resume work again', async () => {
    const { repo, dshHome, dbPath, dir } = setup();
    seedPausedRun(dbPath, realpathSync(repo));
    const s = SqliteStateStore.open({ dbPath });
    s.takeoverRunLease('run-1', 's2', process.pid, 60_000);
    s.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"tail":1}'));
    s.close();
    const older = join(dir, 'older.db');
    copyFileSync(dbPath, older); // the operator's "known good" backup
    // Live DB moves ahead, then the operator restores the older copy by hand -> rollback detected.
    const s2 = SqliteStateStore.open({ dbPath, now: () => Date.now() + 1_800_002 });
    s2.takeoverRunLease('run-1', 's3', process.pid, 60_000);
    s2.runInShortTx((tx) => tx.appendEvent('run-1', 'checkpoint', '{"tail":2}'));
    s2.close();
    copyFileSync(older, dbPath);
    expect((await runCli(['status'], { cwd: repo, dshHome })).stderr).toContain('CONTROL_PLANE_TAMPERED');

    // Not a TTY / model-child caller -> refused, nothing changed.
    expect((await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome })).stderr).toMatch(/TTY/);
    expect((await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, isTty: true, ppidChain: [] })).exitCode).toBe(1);

    const res = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, ...human });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('Re-anchored');
    const status = await runCli(['status'], { cwd: repo, dshHome });
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.stdout).toContain('run=run-1');
    // The anchor now matches the restored copy; a further rollback of the same tail is detected again.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("DELETE FROM events WHERE run_id='run-1' AND seq=(SELECT MAX(seq) FROM events WHERE run_id='run-1')").run();
    } finally {
      db.close();
    }
    expect((await runCli(['status'], { cwd: repo, dshHome })).stderr).toMatch(/CONTROL_PLANE_TAMPERED.*[Rr]ollback/);
  });

  it('clears CONTROL_PLANE_TAMPERED back to the pause transition\'s reason for internally consistent runs', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo));
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE runs SET pause_reason='CONTROL_PLANE_TAMPERED' WHERE run_id='run-1'").run();
    } finally {
      db.close();
    }
    const res = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, ...human });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/cleared CONTROL_PLANE_TAMPERED.*run-1/);
    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((after.prepare("SELECT pause_reason FROM runs WHERE run_id='run-1'").get() as { pause_reason: string }).pause_reason).toBe('HUMAN_PAUSE');
      // The clear is a hash-chained transition (not a silent row edit), so the DB stays internally consistent.
      const last = after.prepare("SELECT kind,payload_json FROM events WHERE run_id='run-1' ORDER BY seq DESC LIMIT 1").get() as { kind: string; payload_json: string };
      expect(last.kind).toBe('transition');
      expect(JSON.parse(last.payload_json)).toMatchObject({ event: 'tamper_cleared', to: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
    } finally {
      after.close();
    }
  });

  it('refuses a DB that is still internally inconsistent (state != last transition)', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo));
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE runs SET state='EXECUTING', pause_reason=NULL WHERE run_id='run-1'").run();
    } finally {
      db.close();
    }
    const res = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, ...human });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/CONTROL_PLANE_TAMPERED.*inconsistent/);
    expect((await runCli(['status'], { cwd: repo, dshHome })).exitCode).toBe(1);
  });

  it('refuses when the caller descends from an active owner pid (model child process)', async () => {
    const { repo, dshHome, dbPath } = setup();
    seedPausedRun(dbPath, realpathSync(repo));
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE runs SET owner_pid=424242 WHERE run_id='run-1'").run();
    } finally {
      db.close();
    }
    const res = await runCli(['rollback', '--reanchor'], { cwd: repo, dshHome, isTty: true, ppidChain: [99999, 424242] });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('424242');
  });
});
