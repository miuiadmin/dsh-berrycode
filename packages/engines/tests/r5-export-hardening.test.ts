/**
 * R5 — `/berry export` / CLI `export` hardening: the flight exporter writes into the repo (`.agents/research`,
 * `.agents/notes/implemented`) and into the private export dir. Probes: pre-planted symlink at the target path
 * (escaping to ~/.ssh), overwriting an existing tracked Curia note, and exporting a TAMPERED run into Curia.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStateStore } from '../src/sqlite-store.js';
import { exportFlightReport } from '../src/flight-exporter.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];
afterEach(() => {
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
const mkTemp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  tempDirs.push(d);
  return d;
};

function seedRun(store: SqliteStateStore, runId: string, workspaceRoot: string): void {
  store.createRun({
    runId, workspaceRoot, ownerSessionId: 'sess-r5', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'IDLE',
    originalObjective: 'r5 export', currentObjective: 'r5 export',
    baseCommitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', maxBudgetUsd: 1, maxHours: 1,
  });
  store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'x', revisionIntroduced: 1 }]);
  store.upsertOracles(runId, [{ oracleId: 'o1', reqIds: ['REQ-1'], kind: 'unit', argv: ['true'], lockedTestPaths: [], lockedClosureHashes: {}, proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
}

function gitRepo(): string {
  const repo = mkTemp('berry-r5-export-');
  execFileSync('mkdir', ['-p', join(repo, '.agents', 'research'), join(repo, '.agents', 'notes', 'implemented')]);
  const git = (a: string[]) => execFileSync('git', a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@l', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@l' }, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  return repo;
}

const CURIA_FILE = '2026-12-03-berrycode-run-run-export.md';
const opts = (root: string, runId = 'run-export') => ({ runId, exportDir: join(root, 'exports'), date: '2026-12-03' });

describe('R5 — export: symlinks, overwrite, tampered runs', () => {
  it('RED: a symlink planted at the Curia note path does not redirect the write outside the repo', () => {
    const root = mkTemp('berry-r5-export-symlink-');
    const repo = gitRepo();
    const victim = join(root, 'authorized_keys');
    writeFileSync(victim, 'ORIGINAL\n');
    symlinkSync(victim, join(repo, '.agents', 'notes', 'implemented', CURIA_FILE));
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, 'run-export', repo);
    expect(() => exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents') })).toThrow(/symlink/i);
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL\n');
  });

  it('RED: a symlink planted at the external export target does not redirect the write', () => {
    const root = mkTemp('berry-r5-export-symlink2-');
    const repo = gitRepo();
    const victim = join(root, 'authorized_keys');
    writeFileSync(victim, 'ORIGINAL\n');
    execFileSync('mkdir', ['-p', join(root, 'exports')]);
    symlinkSync(victim, join(root, 'exports', 'run-export.json'));
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, 'run-export', repo);
    expect(() => exportFlightReport({ store, ...opts(root) })).toThrow(/symlink|exists/i);
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL\n');
  });

  it('RED: an existing git-tracked Curia note is not silently overwritten without an explicit flag', () => {
    const root = mkTemp('berry-r5-export-tracked-');
    const repo = gitRepo();
    const notePath = join(repo, '.agents', 'notes', 'implemented', CURIA_FILE);
    writeFileSync(notePath, '# tracked\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@l', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@l' } });
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, 'run-export', repo);
    expect(() => exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents') })).toThrow(/tracked|overwrite/i);
    expect(readFileSync(notePath, 'utf8')).toBe('# tracked\n');
    // Explicit flag allows it.
    const res = exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents'), overwriteCuria: true });
    expect(readFileSync(res.curiaNotePath!, 'utf8')).toMatch(/Agent Note/);
  });

  it('RED: a TAMPERED run (broken event chain) is refused a Curia write; the private export still reports it', () => {
    const root = mkTemp('berry-r5-export-tamper-');
    const repo = gitRepo();
    const dbPath = join(root, 'state.db');
    const s1 = SqliteStateStore.open({ dbPath });
    seedRun(s1, 'run-export', repo);
    s1.runInShortTx((tx) => {
      tx.appendEvent('run-export', 'checkpoint', JSON.stringify({ a: 1 }));
      tx.appendEvent('run-export', 'checkpoint', JSON.stringify({ b: 2 }));
    });
    s1.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE events SET event_hash = ? WHERE run_id = 'run-export' AND seq = 2").run('0'.repeat(64));
    raw.close();
    const store = SqliteStateStore.open({ dbPath, readOnly: true, forensic: true });
    openStores.push(store);
    expect(() => exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents') })).toThrow(/tamper|chain/i);
    expect(existsSync(join(repo, '.agents', 'notes', 'implemented', CURIA_FILE))).toBe(false);
    const res = exportFlightReport({ store, ...opts(root) });
    expect(res.eventChainValid).toBe(false);
    expect(readFileSync(res.mdPath, 'utf8')).toMatch(/失败|BROKEN/i);
  });

  it('untracked, non-tracked existing Curia note is overwritten only with the flag (no data loss by default)', () => {
    const root = mkTemp('berry-r5-export-existing-');
    const repo = gitRepo();
    const notePath = join(repo, '.agents', 'notes', 'implemented', CURIA_FILE);
    writeFileSync(notePath, '# untracked\n');
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, 'run-export', repo);
    expect(() => exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents') })).toThrow(/exists|overwrite/i);
    expect(readFileSync(notePath, 'utf8')).toBe('# untracked\n');
  });

  it('hard-link alias to an outside file at the Curia path is refused too', () => {
    const root = mkTemp('berry-r5-export-hardlink-');
    const repo = gitRepo();
    const victim = join(root, 'authorized_keys');
    writeFileSync(victim, 'ORIGINAL\n');
    linkSync(victim, join(repo, '.agents', 'notes', 'implemented', CURIA_FILE));
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, 'run-export', repo);
    expect(() => exportFlightReport({ store, ...opts(root), writeCuriaDir: join(repo, '.agents'), overwriteCuria: true })).toThrow(/hard link|link/i);
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL\n');
  });

  it('a runId with path separators cannot escape the export dir (pinned)', () => {
    const root = mkTemp('berry-r5-export-escape-');
    const repo = gitRepo();
    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    seedRun(store, '../../etc/evil', repo);
    const res = exportFlightReport({ store, ...opts(root, '../../etc/evil') });
    expect(res.jsonPath.startsWith(join(root, 'exports'))).toBe(true);
    expect(existsSync(join(root, 'etc'))).toBe(false);
  });
});
