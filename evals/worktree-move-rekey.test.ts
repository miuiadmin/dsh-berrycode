import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import { SqliteStateStore } from '../packages/engines/src/sqlite-store.js';

const tempDirs: string[] = [];
const openStores: SqliteStateStore[] = [];
const track = (s: SqliteStateStore): SqliteStateStore => { openStores.push(s); return s; };
const temp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const git = (cwd: string, args: readonly string[]): string => execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

afterEach(() => {
  while (openStores.length > 0) { try { openStores.pop()?.close(); } catch { /* already closed */ } }
  while (tempDirs.length > 0) { const d = tempDirs.pop(); if (d) rmSync(d, { recursive: true, force: true }); }
});

interface MoveFixture { readonly base: string; readonly mainRepo: string; readonly wtOld: string; readonly wtNew: string; readonly wtSib: string; readonly dshHome: string; readonly dbPath: string; readonly headSha: string; }

/** Main repo + two LEGIT sibling linked worktrees; an ACTIVE run + debt note keyed at wtOld and a separate ACTIVE run at wtSib; then `git worktree move wtOld wtNew` (unless doMove=false). */
function makeMoveFixture(doMove = true): MoveFixture {
  const base = temp('berry-wt-rekey-');
  const mainRepo = join(base, 'main'), wtOld = join(base, 'wt-old'), wtNew = join(base, 'wt-moved'), wtSib = join(base, 'wt-sib'), dshHome = join(base, 'dsh');
  mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, ['init', '-b', 'main']);
  git(mainRepo, ['config', 'user.name', 'WT Rekey Test']);
  git(mainRepo, ['config', 'user.email', 'wt-rekey@berrycode.local']);
  writeFileSync(join(mainRepo, 'app.ts'), 'export const v = 1;\n');
  git(mainRepo, ['add', '-A']);
  git(mainRepo, ['commit', '-m', 'seed']);
  const headSha = git(mainRepo, ['rev-parse', 'HEAD']);
  git(mainRepo, ['worktree', 'add', '-b', 'feat-old', wtOld]);
  git(mainRepo, ['worktree', 'add', '-b', 'feat-sib', wtSib]);
  const writer = track(SqliteStateStore.open({ gitCommonDir: join(mainRepo, '.git'), dshHome }));
  const dbPath = writer.dbPath;
  writer.createRun({ runId: 'run-moved', workspaceRoot: wtOld, ownerSessionId: 'sess-old', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'Run keyed at pre-move worktree path', baseCommitSha: headSha });
  writer.upsertLedgerNote(wtOld, { noteId: 'debt-moved', kind: 'debt', scopePath: 'app.ts', title: 'Pre-move debt', summary: 'Ledger note keyed at the old worktree root', ceiling: null, dueAt: null, maxFileLoc: null, upgradePlan: null, status: 'active' });
  writer.createRun({ runId: 'run-sib', workspaceRoot: wtSib, ownerSessionId: 'sess-sib', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'Sibling worktree run must stay isolated', baseCommitSha: headSha });
  writer.close();
  if (doMove) {
    git(mainRepo, ['worktree', 'move', wtOld, wtNew]);
    expect(existsSync(wtOld)).toBe(false);
  }
  return { base, mainRepo, wtOld, wtNew, wtSib, dshHome, dbPath, headSha };
}

describe('worktree-move re-key bridge (demo #64 deferred bug polish)', () => {
  it('read-only store / CLI status+debt+export refuse to re-key a moved worktree; the writable host bridge still persists the re-key and keeps siblings isolated', async () => {
    const f = makeMoveFixture();
    // Honest pre-bridge gap: the vanished old root resolves literally, so the moved checkout reads IDLE.
    const pre = track(SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }));
    expect(pre.getActiveRun(f.wtNew)).toBeNull();
    expect(pre.getActiveRun(f.wtOld)).not.toBeNull();
    await expect(pre.bridgeMovedWorktreeRun(f.wtNew)).rejects.toMatchObject({ code: 'READ_ONLY_STORE_WRITE' });
    pre.close();

    // CLI read-only paths must refuse the write with an actionable message instead of opening a hidden read-write store.
    for (const argv of [['status'], ['debt'], ['export', '--json']] as const) {
      const res = await runCli([...argv], { cwd: f.wtNew, dshHome: f.dshHome });
      expect(res.exitCode, res.stderr).toBe(1);
      expect(res.stderr).toContain('Read-only state store cannot write');
      expect(res.stderr).toContain('run from the host or run `berrycode migrate`');
      expect(res.stderr).not.toContain('CONTROL_PLANE_TAMPERED');
    }

    // Nothing was re-keyed: the moved checkout still literally has no active run and the old key is intact.
    const still = track(SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }));
    expect(still.getActiveRun(f.wtNew)).toBeNull();
    expect(still.getActiveRun(f.wtOld)?.runId).toBe('run-moved');
    still.close();

    // A writable host/store performs the bridge and persists the canonical moved path.
    const ws = track(SqliteStateStore.open({ dbPath: f.dbPath }));
    const bridged = await ws.bridgeMovedWorktreeRun(f.wtNew);
    expect(bridged?.runId).toBe('run-moved');
    expect(bridged?.workspaceRoot).toBe(realpathSync(f.wtNew));

    // The re-keyed row is visible to a brand-new read-only store via plain exact/canonWs matching; sibling stays isolated.
    const fresh = track(SqliteStateStore.open({ dbPath: f.dbPath, readOnly: true }));
    expect(fresh.getActiveRun(f.wtNew)?.runId).toBe('run-moved');
    expect(fresh.listLedgerNotes(f.wtNew, 'debt').map((n) => n.noteId)).toContain('debt-moved');
    expect(fresh.assertIntegritySentinel()).toEqual({ ok: true });
    expect((await ws.bridgeMovedWorktreeRun(f.wtSib))?.runId).toBe('run-sib');
    expect(fresh.getActiveRun(f.wtSib)?.runId).toBe('run-sib');
    // Main repo has no run of its own: the bridge must not hand it the moved worktree's run.
    expect(await ws.bridgeMovedWorktreeRun(f.mainRepo)).toBeNull();

    const st = await runCli(['status'], { cwd: f.wtNew, dshHome: f.dshHome });
    expect(st.exitCode, st.stderr).toBe(0);
    expect(st.stdout).toContain('run=run-moved');
    expect(st.stdout).toContain('sentinel=PINNED@open');
  }, 30_000);

  it('writable-store bridge re-keys via runInShortTx, fails safe on git errors, and never re-keys a REMOVED worktree run into a sibling', async () => {
    const f = makeMoveFixture();
    const ws = track(SqliteStateStore.open({ dbPath: f.dbPath }));
    // Fail-safe FIRST (vanished candidate still present): a non-git query root cannot resolve worktree metadata -> null.
    const nonGit = temp('berry-wt-rekey-nongit-');
    expect(await ws.bridgeMovedWorktreeRun(nonGit)).toBeNull();
    const bridged = await ws.bridgeMovedWorktreeRun(f.wtNew);
    expect(bridged?.runId).toBe('run-moved');
    expect(bridged?.workspaceRoot).toBe(realpathSync(f.wtNew));
    expect(ws.assertIntegritySentinel()).toEqual({ ok: true });
    // Re-key is visible to the write path: creating a second run at the moved root is refused.
    expect(() => ws.createRun({ runId: 'run-dup', workspaceRoot: f.wtNew, ownerSessionId: 'sess-old', ownerPid: process.pid, leaseMs: 60_000, tier: 2, originalObjective: 'dup', baseCommitSha: f.headSha })).toThrow(/Active run run-moved \(\w+\) already exists/);

    // REMOVED (not moved) worktree: admin dir is gone, so its ACTIVE run must NOT be re-keyed into the live sibling or main.
    const g = makeMoveFixture(false);
    const oldReal = realpathSync(g.wtOld);
    git(g.mainRepo, ['worktree', 'remove', '--force', g.wtOld]);
    const sib = track(SqliteStateStore.open({ dbPath: g.dbPath, readOnly: true }));
    expect(await sib.bridgeMovedWorktreeRun(g.mainRepo)).toBeNull();
    expect(sib.getActiveRun(g.wtSib)?.runId).toBe('run-sib');
    expect(sib.listRuns(true).find((r) => r.runId === 'run-moved')?.workspaceRoot).toBe(oldReal);
  }, 30_000);
});