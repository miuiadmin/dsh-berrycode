import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

function setup(): { repo: string; dshHome: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-cli-authtamper-'));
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
  return { repo, dshHome, dbPath };
}

describe('auth-token under CONTROL_PLANE_TAMPERED', () => {
  it('still refuses an abort token when the caller descends from the recorded owner pid', async () => {
    const { repo, dshHome, dbPath } = setup();
    const store = SqliteStateStore.open({ dbPath });
    store.createRun({
      runId: 'run-t1',
      workspaceRoot: realpathSync(repo),
      ownerSessionId: 's1',
      ownerPid: 424242,
      leaseMs: 60_000,
      tier: 2,
      originalObjective: 'obj',
      baseCommitSha: 'a'.repeat(40),
    });
    store.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('CREATE TABLE planted (x);'); // schema inventory mismatch -> tampered
    raw.close();
    const status = await runCli(['status'], { cwd: repo, dshHome });
    expect(status.stderr).toContain('CONTROL_PLANE_TAMPERED');

    const fromAgent = await runCli(['auth-token', 'run-t1', 'abort'], { cwd: repo, dshHome, isTty: true, ppidChain: [99999, 424242] });
    expect(fromAgent.exitCode).toBe(1);
    expect(fromAgent.stderr).toContain('424242');
    expect(fromAgent.stdout).not.toContain('berry_auth_v1_');

    const human = await runCli(['auth-token', 'run-t1', 'abort'], { cwd: repo, dshHome, isTty: true, ppidChain: [99999, 88888] });
    expect(human.exitCode).toBe(0);
  });
});
