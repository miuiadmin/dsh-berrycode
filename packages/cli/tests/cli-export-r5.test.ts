/**
 * R5 — CLI `export` path hardening: no `--out` (output is confined to $DSH_HOME/berrycode/exports and <cwd>/.agents),
 * `--curia` never overwrites an existing / tracked Curia document without the explicit `--overwrite` flag.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/bin.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
function initGitRepo(dir: string): string {
  const git = (args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry CLI Test']);
  git(['config', 'user.email', 'cli-test@berrycode.local']);
  git(['commit', '--allow-empty', '-m', 'init']);
  return git(['rev-parse', 'HEAD']);
}
function seedRun(repoDir: string, dshHome: string, baseCommitSha: string): void {
  const store = SqliteStateStore.open({ gitCommonDir: join(repoDir, '.git'), dshHome });
  try {
    store.createRun({ runId: 'run-r5', workspaceRoot: repoDir, ownerSessionId: 's', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'IDLE', originalObjective: 'r5', baseCommitSha });
  } finally {
    store.close();
  }
}

describe('R5 — CLI export', () => {
  it('has no --out: arbitrary output paths are refused (output stays in the two host-chosen dirs)', async () => {
    const dshHome = makeTempDir('berry-cli-r5-dsh-');
    const repoDir = makeTempDir('berry-cli-r5-repo-');
    seedRun(repoDir, dshHome, initGitRepo(repoDir));
    for (const bad of [['--out', '../x'], ['--out=~/.ssh/authorized_keys'], ['--out', '/dev/stdout'], ['--out']]) {
      const res = await runCli(['export', ...bad], { cwd: repoDir, dshHome });
      expect(res.exitCode, bad.join(' ')).not.toBe(0);
      expect(res.stderr).toMatch(/Unknown export option|Usage/);
    }
  });

  it('RED→GREEN: a second --curia export does not silently overwrite the first; --overwrite does', async () => {
    const dshHome = makeTempDir('berry-cli-r5-dsh2-');
    const repoDir = makeTempDir('berry-cli-r5-repo2-');
    seedRun(repoDir, dshHome, initGitRepo(repoDir));
    const first = await runCli(['export', '--curia'], { cwd: repoDir, dshHome });
    expect(first.exitCode).toBe(0);
    const notePath = /^curiaNote:\s*(.+)$/m.exec(first.stdout)?.[1]!;
    const again = await runCli(['export', '--curia'], { cwd: repoDir, dshHome });
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toMatch(/already exists|tracked/i);
    // Track it, then even --overwrite of a tracked document is explicit; without the flag it is refused.
    execFileSync('git', ['add', '.agents'], { cwd: repoDir });
    const trackedNoFlag = await runCli(['export', '--curia'], { cwd: repoDir, dshHome });
    expect(trackedNoFlag.exitCode).not.toBe(0);
    expect(trackedNoFlag.stderr).toMatch(/tracked/i);
    const forced = await runCli(['export', '--curia', '--overwrite'], { cwd: repoDir, dshHome });
    expect(forced.exitCode).toBe(0);
    expect(forced.stdout).toContain(notePath);
  });
});
