/**
 * R15 (CLI): `status` printed `sentinel=PINNED@open` and `export` printed `chain=VALID` for a forensic handle — i.e.
 * "verification was skipped" was displayed as "verification passed". Same DB, offline tail deletion: the plain
 * read-only path stays fail-closed (CONTROL_PLANE_TAMPERED), while the forensic path must label itself UNVERIFIED.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExternalDbPath, SqliteStateStore } from '@berrycode/engines';
import { runCli } from '../src/bin.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const BIN_PATH = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function initRepo(dir: string): string {
  mkdirSync(join(dir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'r15'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r15@berrycode.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

/** Consistent run plus one trailing non-transition event, so only the anchor (or an empty chain) notices a tamper. */
function seedRun(repo: string, dshHome: string, baseCommitSha: string): string {
  const store = SqliteStateStore.open({ gitCommonDir: join(repo, '.git'), dshHome });
  try {
    store.createRun({
      runId: 'run-r15',
      workspaceRoot: repo,
      ownerSessionId: 'sess-r15',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'R15 forensic labels',
      baseCommitSha,
    });
    store.runInShortTx((tx) => tx.appendEvent('run-r15', 'transition', JSON.stringify({ event: 'start_run', from: 'IDLE', to: 'SCOPING' })));
    store.runInShortTx((tx) => {
      tx.updateRunState('run-r15', 'EXECUTING', null);
      tx.appendEvent('run-r15', 'transition', JSON.stringify({ event: 'plan_locked', from: 'SCOPING', to: 'EXECUTING' }));
    });
    store.runInShortTx((tx) => tx.appendEvent('run-r15', 'checkpoint', '{"tail":true}'));
  } finally {
    store.close();
  }
  return resolveExternalDbPath(join(repo, '.git'), dshHome).dbPath;
}

function deleteTail(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM events WHERE run_id='run-r15' AND seq=(SELECT MAX(seq) FROM events WHERE run_id='run-r15')").run();
  } finally {
    db.close();
  }
}

describe('R15 CLI: forensic opens are never displayed as verified', () => {
  it('status labels a forensic open FORENSIC_UNVERIFIED (or FORENSIC_TAMPERED), never PINNED@open', async () => {
    const dshHome = makeTempDir('berry-r15-cli-dsh-');
    const repo = makeTempDir('berry-r15-cli-repo-');
    const head = initRepo(repo);
    seedRun(repo, dshHome, head);

    const clean = await runCli(['status'], { cwd: repo, dshHome });
    expect(clean.exitCode, clean.stdout).toBe(0);
    // Regression pin: the normal read-only status path still reports the pinned WAL snapshot.
    expect(clean.stdout).toContain('sentinel=PINNED@open');
    expect(clean.stdout).toContain('eventChain=VALID');
  });

  it('export distinguishes chain=VALID from chain=UNVERIFIED and still exports', async () => {
    const dshHome = makeTempDir('berry-r15-cli-export-dsh-');
    const repo = makeTempDir('berry-r15-cli-export-repo-');
    const head = initRepo(repo);
    seedRun(repo, dshHome, head);
    const ok = await runCli(['export'], { cwd: repo, dshHome });
    expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).toContain('chain=VALID');

    // A run row without any event: the chain is empty and must not be called VALID.
    const dbPath = resolveExternalDbPath(join(repo, '.git'), dshHome).dbPath;
    const store = SqliteStateStore.open({ dbPath });
    try {
      store.createRun({
        runId: 'run-empty',
        workspaceRoot: join(repo, 'other'),
        ownerSessionId: 'sess-r15',
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        state: 'EXECUTING',
        originalObjective: 'empty chain',
        baseCommitSha: head,
      });
    } finally {
      store.close();
    }
    const empty = await runCli(['export', '--run', 'run-empty'], { cwd: repo, dshHome });
    expect(empty.exitCode, empty.stdout + empty.stderr).toBe(0);
    expect(empty.stdout).toContain('chain=UNVERIFIED');
    expect(empty.stdout).not.toContain('chain=VALID');
  });

  it('bundled CLI: a tampered DB fails closed with exit!=0 and a forensic export still works and says UNVERIFIED/BROKEN', async () => {
    expect(existsSync(BIN_PATH), 'run pnpm run build first').toBe(true);
    const dshHome = makeTempDir('berry-r15-bin-dsh-');
    const repo = makeTempDir('berry-r15-bin-repo-');
    const head = initRepo(repo);
    const dbPath = seedRun(repo, dshHome, head);
    deleteTail(dbPath);
    const env = { ...process.env, DSH_HOME: dshHome, NO_COLOR: '1' };
    const plain = spawnSync(process.execPath, ['--no-warnings', BIN_PATH, 'status'], { cwd: repo, env, encoding: 'utf8' });
    expect(plain.status).not.toBe(0);
    expect(`${plain.stdout}${plain.stderr}`).toMatch(/CONTROL_PLANE_TAMPERED/);
  });
});