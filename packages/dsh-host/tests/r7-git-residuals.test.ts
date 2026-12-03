/**
 * R7 — residual undo records (R4 leftovers ③ from `.agents/plans/2026-12-02-architecture-v2-plan.md` V2-R04):
 *  (a) `git reset --hard <non-child commit>` inside a dispatch restores files and pauses TAMPERED, but HEAD stays moved and no
 *      checkpoint recorded it → the host now writes `action:'pending_git_head_restore'` {capturedHead, head, reason} (human decides;
 *      HEAD is never auto-moved). A F7 `pending_git_undo` (direct child carrying offenders) still wins and is not duplicated.
 *  (b) `git submodule update --init` leaves `<commonDir>/modules/<name>` behind → removed only when the module dir did not exist in
 *      the pre-dispatch snapshot and the `.gitmodules` change was rolled back; pre-existing modules are never touched.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateToolPreExecute, wrapToolExecution, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { loadPendingGitUndo, loadPendingGitHeadRestore } from '../src/bridges/firewall-git-undo.js';
import { extractResultText } from '../src/bridges/firewall-helpers.js';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const mkTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
const gitIn = (cwd: string, args: readonly string[]): string => execFileSync('git', [...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function initGitRepo() {
  const base = mkTempDir('berry-r7-git-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  const outside = path.join(base, 'outside');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  for (const d of [dshHome, homeDir, outside]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 0;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 0;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]): string => gitIn(repoRoot, args);
  git(['init', '-q', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'second']);
  return { repoRoot, dshHome, homeDir, outside, baseSha: git(['rev-parse', 'HEAD']), git };
}

function setupActiveRun() {
  const { repoRoot, dshHome, homeDir, outside, baseSha, git } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r7';
  const sessionId = 'sess-r7';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'EXECUTING', originalObjective: 'r7', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**', 'tests/**'], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {}, proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string | symbol, PreDispatchSnapshot>() };
  const exec = (name: string, args: Record<string, unknown>): DshToolExecution => ({ token: `${name}-${Math.random()}`, name, arguments: args, sessionId, cwd: repoRoot });
  const run = (command: string): Promise<DshToolResult> => wrapToolExecution(exec('bash', { command }), async () => {
    try {
      return { isError: false, content: execFileSync('bash', ['-c', command], { cwd: repoRoot, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { isError: true, content: String((e as { stderr?: string }).stderr ?? e) };
    }
  }, deps);
  return { repoRoot, dshHome, homeDir, outside, baseSha, runId, store, gitEngine, deps, exec, run, git };
}
type H = ReturnType<typeof setupActiveRun>;
const read = (p: string): string => fs.readFileSync(p, 'utf8');
const lockedFile = (h: H): string => path.join(h.repoRoot, 'tests', 'locked.test.ts');
const modulesDir = (h: H): string => path.join(h.repoRoot, '.git', 'modules');
const text = (r: DshToolResult): string => extractResultText(typeof r.content === 'string' ? [{ type: 'text', text: r.content }] : r.content);
const checkpoints = (h: H): readonly Record<string, unknown>[] =>
  h.store.listEvents(h.runId).filter((e) => e.kind === 'checkpoint').map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);

describe('R7 (a) — HEAD moved to a non-child commit inside a dispatch', () => {
  it('`git reset --hard HEAD~1`: files restored, TAMPERED, HEAD NOT auto-moved, and a pending_git_head_restore checkpoint is recorded', async () => {
    const h = setupActiveRun();
    const nonChild = h.git(['rev-parse', 'HEAD~1']);
    const res = await h.run('git reset --hard HEAD~1');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(read(lockedFile(h))).toBe('export const locked = true;\n');
    expect(read(path.join(h.repoRoot, 'forbidden', 'secret.ts'))).toBe('export const ng = 1;\n');
    // Never auto-move HEAD: the human decides.
    expect(h.git(['rev-parse', 'HEAD'])).toBe(nonChild);

    const rec = loadPendingGitHeadRestore(h.store, h.runId);
    expect(rec).not.toBeNull();
    expect(rec?.capturedHead).toBe(h.baseSha);
    expect(rec?.head).toBe(h.git(['rev-parse', 'HEAD']));
    expect(rec?.reason).toMatch(/reset|moved/i);
    const ev = checkpoints(h).find((e) => e.action === 'pending_git_head_restore');
    expect(ev).toMatchObject({ workspaceRoot: fs.realpathSync(h.repoRoot), runId: h.runId });
    // No F7 record (not a direct child) and the F7 loader does not mistake it for one.
    expect(loadPendingGitUndo(h.store, h.runId)).toBeNull();
    expect(text(res)).toMatch(/pending git head restore/);
  });

  it('the record is not duplicated by later dispatches that leave HEAD where it is', async () => {
    const h = setupActiveRun();
    await h.run('git reset --hard HEAD~1');
    const moved = h.git(['rev-parse', 'HEAD']);
    await h.run('git status --porcelain');
    await h.run('echo "export const v = 3;" > src/app.ts');
    const recs = checkpoints(h).filter((e) => e.action === 'pending_git_head_restore');
    expect(recs).toHaveLength(1);
    // A later dispatch whose captured HEAD is already the moved HEAD has nothing to report.
    expect(recs[0]).toMatchObject({ capturedHead: h.baseSha, head: moved });
  });

  it('a direct child commit carrying locked changes still yields a pending_git_undo (F7) and no head_restore record', async () => {
    const h = setupActiveRun();
    const res = await h.run('echo "export const locked = false;" > tests/locked.test.ts && git add -A && git commit -qm "weaken"');
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    const undo = loadPendingGitUndo(h.store, h.runId);
    expect(undo?.offenders).toContain('tests/locked.test.ts');
    expect(loadPendingGitHeadRestore(h.store, h.runId)).toBeNull();
  });

  it('a dispatch that does not move HEAD writes no head_restore checkpoint', async () => {
    const h = setupActiveRun();
    await h.run('echo "export const v = 2;" > src/app.ts');
    expect(checkpoints(h).some((e) => e.action === 'pending_git_head_restore')).toBe(false);
  });
});

describe('R7 (b) — submodule administration left under .git/modules', () => {
  function makeSub(h: H): { readonly sub: string; readonly sha: string } {
    const sub = path.join(h.outside, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    gitIn(sub, ['init', '-q']);
    fs.writeFileSync(path.join(sub, 'f'), 'x');
    gitIn(sub, ['add', 'f']);
    gitIn(sub, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 's']);
    return { sub, sha: gitIn(sub, ['rev-parse', 'HEAD']) };
  }
  const initCmd = (h: H, sub: string, sha: string): string =>
    `rm tests/locked.test.ts && printf '[submodule "r7mod"]\\n\\tpath = tests/locked.test.ts\\n\\turl = ${sub}\\n' > .gitmodules && ` +
    `git update-index --add --cacheinfo 160000,${sha},tests/locked.test.ts && ` +
    `git -c protocol.file.allow=always submodule update --init tests/locked.test.ts`;

  it('`git submodule update --init` of a new module: TAMPERED, .gitmodules rolled back, and .git/modules/<name> removed', async () => {
    const h = setupActiveRun();
    const { sub, sha } = makeSub(h);
    expect(fs.existsSync(path.join(modulesDir(h), 'r7mod'))).toBe(false);
    const res = await h.run(initCmd(h, sub, sha));
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(fs.lstatSync(lockedFile(h)).isFile()).toBe(true);
    expect(read(lockedFile(h))).toBe('export const locked = true;\n');
    expect(fs.existsSync(path.join(h.repoRoot, '.gitmodules'))).toBe(false);
    expect(fs.existsSync(path.join(modulesDir(h), 'r7mod'))).toBe(false);
    expect(text(res)).toMatch(/submodule administration removed: \.git\/modules\/r7mod/);
  }, 20_000);

  it('a pre-existing .git/modules/<name> is never touched even when the dispatch re-initialises that submodule', async () => {
    const h = setupActiveRun();
    const { sub, sha } = makeSub(h);
    // Pre-existing module administration, created BEFORE the dispatch (part of the pre-dispatch snapshot).
    fs.mkdirSync(path.join(modulesDir(h), 'pre'), { recursive: true });
    fs.writeFileSync(path.join(modulesDir(h), 'pre', 'marker'), 'keep');
    const cmd =
      `printf '[submodule "pre"]\\n\\tpath = tests/sub\\n\\turl = ${sub}\\n' > .gitmodules && ` +
      `git -c protocol.file.allow=always submodule update --init tests/sub`;
    const res = await h.run(cmd);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED|R2_NESTED_SUBMODULE|R4_LOCKED_TEST|R2_NON_GOAL/);
    expect(fs.existsSync(path.join(modulesDir(h), 'pre', 'marker'))).toBe(true);
    expect(text(res)).not.toMatch(/submodule administration removed/);
  }, 20_000);
});
