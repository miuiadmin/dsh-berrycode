import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

function setup(): { repo: string; dshHome: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'berry-cli-schema-'));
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

describe('CLI schema errors and migrate', () => {
  it('reports SCHEMA_VERSION_TOO_NEW as its own code, not CONTROL_PLANE_TAMPERED', async () => {
    const { repo, dshHome, dbPath } = setup();
    SqliteStateStore.open({ dbPath }).close();
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA user_version = 99;');
    db.close();
    const res = await runCli(['status'], { cwd: repo, dshHome });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('SCHEMA_VERSION_TOO_NEW');
    expect(res.stderr).not.toContain('CONTROL_PLANE_TAMPERED');
  });

  it('migrate reports from/to and the backup path, then "already current" on a second run', async () => {
    const { repo, dshHome, dbPath } = setup();
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    runSqliteMigrations(db, { dbPath, targetVersion: 1 });
    db.close();
    const first = await runCli(['migrate'], { cwd: repo, dshHome });
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toMatch(/v1 -> v2/);
    expect(first.stdout).toMatch(/backup: .*\.v1\.bak/);
    const second = await runCli(['migrate'], { cwd: repo, dshHome });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain('already at v2');
  });

  it('migrate turns open errors into a CLI failure instead of throwing', async () => {
    const { repo, dshHome, dbPath } = setup();
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, 'not a sqlite database at all, just garbage bytes '.repeat(200));
    const res = await runCli(['migrate'], { cwd: repo, dshHome });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.length).toBeGreaterThan(0);
  });
});
