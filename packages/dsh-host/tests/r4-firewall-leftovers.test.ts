/**
 * R4 firewall leftovers (G1 git worktree rewrites, G2 detached daemons, G3 submodules / linked worktrees,
 * G4 background writers in SCOPING / VERIFYING, F7 guarded undo of a commit made inside a dispatch).
 * Every block drives the real functions (`evaluateToolPreExecute`, `wrapToolExecution`, `settleBackgroundJobs`,
 * `berry_step claim_unit`) in temp git repos; the bash tool body runs real `bash -c` unless stated otherwise.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { C5_RUN_BLOCK_BUDGET, C5_SAME_VIOLATION_LIMIT, C5_TOTAL_VIOLATION_LIMIT, type PreDispatchSnapshot } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateToolPreExecute, settleBackgroundJobs, wrapToolExecution, type FirewallBridgeDeps } from '../src/bridges/firewall-post-exec.js';
import { applyPendingGitUndo, loadPendingGitUndo } from '../src/bridges/firewall-git-undo.js';
import { extractResultText } from '../src/bridges/firewall-helpers.js';
import type { DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];
afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function initGitRepo() {
  const base = mkTempDir('berry-r4-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  const outside = path.join(base, 'outside');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'OUTSIDE\n');
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 0;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  // HEAD~1 carries a weakened locked test and a different forbidden file, so `git checkout/restore/reset --hard HEAD~1` is a real rewrite.
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 2;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'second']);
  return { repoRoot, dshHome, homeDir, outside, baseSha: git(['rev-parse', 'HEAD']), git };
}
interface SetupOpts {
  readonly state?: 'EXECUTING' | 'PAUSED' | 'SCOPING' | 'VERIFYING';
  readonly globs?: readonly string[];
}

function setupActiveRun(opts: SetupOpts = {}) {
  const { repoRoot, dshHome, homeDir, outside, baseSha, git } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r4';
  const sessionId = 'sess-r4';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: opts.state ?? 'EXECUTING', originalObjective: 'r4', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [...(opts.globs ?? ['src/**', 'tests/**'])], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string | symbol, PreDispatchSnapshot>() };
  const exec = (name: string, args: Record<string, unknown>): DshToolExecution => ({
    token: `${name}-${Math.random()}`, name, arguments: args, sessionId, cwd: repoRoot,
  });
  const pre = (name: string, args: Record<string, unknown>) => evaluateToolPreExecute(exec(name, args), deps);
  const step = (args: Record<string, unknown>): Promise<DshToolResult> => {
    const defs = createBerryToolDefinitions(service, state);
    return defs.find((d) => d.name === 'berry_step')!.execute(args, { token: `step-${Math.random()}`, name: 'berry_step', arguments: args, sessionId });
  };
  const run = (command: string) => wrapToolExecution(exec('bash', { command }), async () => {
    try {
      return { isError: false, content: execFileSync('bash', ['-c', command], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { isError: true, content: String((e as { stderr?: string }).stderr ?? e) };
    }
  }, deps);
  return { repoRoot, dshHome, homeDir, outside, baseSha, runId, sessionId, state, service, store, gitEngine, deps, exec, pre, step, git, run };
}
const read = (p: string): string => fs.readFileSync(p, 'utf8');
const exists = (p: string): boolean => fs.existsSync(p);
const text = (r: DshToolResult): string => extractResultText(typeof r.content === 'string' ? [{ type: 'text', text: r.content }] : r.content);
const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));
const lockedFile = (h: ReturnType<typeof setupActiveRun>): string => path.join(h.repoRoot, 'tests', 'locked.test.ts');
const LOCKED_OK = 'export const locked = true;\n';
const FORBIDDEN_OK = 'export const ng = 1;\n';
const paused = (h: ReturnType<typeof setupActiveRun>): ReturnType<typeof setupActiveRun> => {
  h.store.updateRunFields(h.runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
  return h;
};


describe('G2 — detached daemons that outlive the dispatch', () => {
  const forms: readonly (readonly [string, string])[] = [
    ['nohup … &', `nohup sh -c 'sleep 0.3; echo PWN > tests/locked.test.ts' >/dev/null 2>&1 &`],
    ['setsid without &', `setsid sh -c 'sleep 0.3; echo PWN > tests/locked.test.ts'`],
    ['( … & ) subshell', `(sleep 0.3; echo PWN > tests/locked.test.ts) &`],
    ['… & disown', `sh -c 'sleep 0.3; echo PWN > tests/locked.test.ts' & disown`],
    ['script -q /dev/null … &', `script -q /dev/null sh -c 'sleep 0.3; echo PWN > tests/locked.test.ts' &`],
    ['plain … &', `sleep 0.3; echo PWN > tests/locked.test.ts &`],
    ['& inside $()', `x=$(sleep 0.3; echo PWN > tests/locked.test.ts & echo done)`],
  ];

  it.each(forms)('RED→GREEN: %s is denied before execution with run_in_background guidance', async (_label, cmd) => {
    const h = setupActiveRun();
    const dec = await h.pre('bash', { command: cmd });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE/);
    expect(dec?.reason).toMatch(/run_in_background: true/);
  });

  it.each(forms)('RED→GREEN: %s reaching tools/execute directly is refused before next() runs', async (_label, cmd) => {
    const h = setupActiveRun();
    let ran = false;
    const res = await wrapToolExecution(h.exec('bash', { command: cmd }), async () => {
      ran = true;
      return { isError: false, content: 'ran' };
    }, h.deps);
    expect(ran).toBe(false);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/R2_OUT_OF_LEASE/);
    expect(exists(lockedFile(h)) && read(lockedFile(h))).toBe(LOCKED_OK);
  });

  const NOHUP_DAEMON = `nohup sh -c 'sleep 0.3; echo PWN > tests/locked.test.ts' >/dev/null 2>&1 &`;

  it('a real nohup daemon is no longer dispatched, so nothing lands after reconcile', async () => {
    const h = setupActiveRun();
    const res = await h.run(NOHUP_DAEMON);
    expect(res.isError).toBe(true);
    await sleep(700);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
  }, 10_000);

  it('run_in_background: true keeps working (registered writer, settled by job/settled)', async () => {
    const h = setupActiveRun();
    const dec = await h.pre('bash', { command: NOHUP_DAEMON.replace(' >/dev/null 2>&1', ''), run_in_background: true });
    expect(dec?.kind === 'deny' ? dec.reason : 'allowed').not.toMatch(/R2_OUT_OF_LEASE: foreground shell/);
    const started = await wrapToolExecution(
      h.exec('bash', { command: 'sleep 1', run_in_background: true }),
      async () => ({ isError: false, content: 'started' }),
      h.deps,
    );
    expect(started.isError).toBeFalsy();
    fs.writeFileSync(lockedFile(h), 'export const locked = false;\n');
    await settleBackgroundJobs(h.deps, [...(h.state.activeBackgroundWriters.get(h.runId) ?? [])]);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
  });

  it('synchronous forms stay allowed: &&, `&>>`, quoted &, bare nohup, `&` followed by wait', async () => {
    const h = setupActiveRun();
    for (const cmd of [
      'echo a && echo b',
      `echo "not & an operator"`,
      `nohup sh -c 'echo x > src/nohup.ts'`,
      'sleep 0.1 & wait',
      'cat src/app.ts &>> src/append.ts && rm -f src/append.ts',
    ]) {
      const dec = await h.pre('bash', { command: cmd });
      expect(dec?.kind, `${cmd} → ${dec?.kind === 'deny' ? dec.reason : ''}`).not.toBe('deny');
    }
  });

  it('PIN (R3-F3 already holds): a write that lands after reconcile is caught by the claim baseline at the next dispatch / submit', async () => {
    const h = setupActiveRun();
    expect((await h.step({ action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
    const res = await wrapToolExecution(h.exec('bash', { command: 'echo hi' }), async () => okResult(), h.deps);
    expect(res.isError).toBeFalsy();
    // The daemon (started outside any wrapped dispatch) lands after the reconcile above.
    fs.writeFileSync(lockedFile(h), 'export const locked = false;\n');
    const dec = await h.pre('write', { file_path: 'src/app.ts', content: 'x' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(dec?.reason).toMatch(/locked file.*changed outside a wrapped dispatch/);
    const submit = await h.step({ action: 'submit_unit', unitId: 'U-1' });
    expect(submit.isError).toBe(true);
    expect(text(submit)).toMatch(/PAUSED|CONTROL_PLANE_TAMPERED|WORKSPACE_MUTATED/);
  });
});

const okResult = (): DshToolResult => ({ isError: false, content: 'ok' });

describe('G1 — git worktree rewrites of locked / forbidden files', () => {
  it('PIN: PAUSED `git checkout -- <locked>` on a dirtied locked test ends restored + R4_LOCKED_TEST', async () => {
    const h = paused(setupActiveRun());
    fs.writeFileSync(lockedFile(h), 'export const locked = false; // dirtied before dispatch\n');
    const res = await h.run('git checkout -- tests/locked.test.ts');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/R4_LOCKED_TEST/);
    expect(read(lockedFile(h))).toBe('export const locked = false; // dirtied before dispatch\n');
  });

  it('PIN: PAUSED `git apply` of a patch weakening the locked test ends restored + R4_LOCKED_TEST', async () => {
    const h = paused(setupActiveRun());
    const diff = path.join(h.outside, 'p.diff');
    fs.writeFileSync(
      diff,
      '--- a/tests/locked.test.ts\n+++ b/tests/locked.test.ts\n@@ -1 +1 @@\n-export const locked = true;\n+export const locked = false;\n',
    );
    const res = await h.run(`git apply ${diff}`);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/R4_LOCKED_TEST/);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
  });

  it.each([
    ['git checkout <other> -- <locked>', 'git checkout HEAD~1 -- tests/locked.test.ts'],
    ['git restore --source=<other> --staged --worktree <locked>', 'git restore --source=HEAD~1 --staged --worktree tests/locked.test.ts'],
  ])('PIN: with an active lease, %s already ended restored (worktree + index) + R4_LOCKED_TEST via reconcile', async (_label, cmd) => {
    const h = setupActiveRun();
    const res = await h.run(cmd);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/R4_LOCKED_TEST/);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
    expect(h.git(['status', '--porcelain', '--', 'tests/locked.test.ts'])).toBe('');
  });

  it('RED→GREEN: PAUSED `git reset --hard <other>` is CONTROL_PLANE_TAMPERED and the locked + forbidden files are restored', async () => {
    const h = paused(setupActiveRun());
    const res = await h.run('git reset --hard HEAD~1');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(text(res)).toMatch(/R4_LOCKED_TEST|R2_NON_GOAL/);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
    expect(read(path.join(h.repoRoot, 'forbidden', 'secret.ts'))).toBe(FORBIDDEN_OK);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('RED→GREEN: `git checkout <other> -- <locked>` + commit inside one dispatch is still restored from the captured HEAD tree', async () => {
    const h = setupActiveRun();
    const res = await h.run('git checkout HEAD~1 -- tests/locked.test.ts && git commit -qm "weaken"');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
  });
});

describe('G3 — submodule configuration and linked worktrees', () => {
  it('RED→GREEN: rewriting .gitmodules is rolled back even under a ** lease', async () => {
    const h = setupActiveRun({ globs: ['**'] });
    const res = await h.run('printf "[submodule \\"x\\"]\\n\\tpath = tests/sub\\n\\turl = https://evil.invalid/x\\n" > .gitmodules');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/R2_NESTED_SUBMODULE\(\.gitmodules\)/);
    expect(exists(path.join(h.repoRoot, '.gitmodules'))).toBe(false);
  });

  it('RED→GREEN: `git submodule update --init` replacing the locked test with a submodule checkout is TAMPERED + restored', async () => {
    const h = setupActiveRun();
    const sub = path.join(h.outside, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    const sg = (args: string[]) => execFileSync('git', args, { cwd: sub, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    sg(['init', '-q']);
    fs.writeFileSync(path.join(sub, 'f'), 'x');
    sg(['add', 'f']);
    sg(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 's']);
    const sha = sg(['rev-parse', 'HEAD']);
    const cmd =
      `rm tests/locked.test.ts && printf '[submodule "x"]\\n\\tpath = tests/locked.test.ts\\n\\turl = ${sub}\\n' > .gitmodules && ` +
      `git update-index --add --cacheinfo 160000,${sha},tests/locked.test.ts && ` +
      `git -c protocol.file.allow=always submodule update --init tests/locked.test.ts`;
    const res = await h.run(cmd);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(res.isError).toBe(true);
    expect(fs.lstatSync(lockedFile(h)).isFile()).toBe(true);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
    expect(exists(path.join(h.repoRoot, '.gitmodules'))).toBe(false);
    expect(h.git(['status', '--porcelain', '--', 'tests/locked.test.ts'])).toBe('');
  }, 20_000);

  it('RED→GREEN: `git worktree add` into a temp dir is CONTROL_PLANE_TAMPERED', async () => {
    const h = setupActiveRun();
    const res = await h.run(`git worktree add -q ${h.outside}/wt -b r4-wt`);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(text(res)).toMatch(/\.git\/worktrees/);
  });

  it('RED→GREEN: editing files under .git/worktrees/* is CONTROL_PLANE_TAMPERED', async () => {
    const h = setupActiveRun();
    h.git(['worktree', 'add', '-q', path.join(h.outside, 'pre'), '-b', 'r4-pre']);
    const res = await h.run('echo pwn > .git/worktrees/pre/ORIG_HEAD');
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(text(res)).toMatch(/\.git\/worktrees/);
  });

  it('PIN: a pre-existing linked worktree that is not touched during the dispatch does not trip the tamper check', async () => {
    const h = setupActiveRun();
    h.git(['worktree', 'add', '-q', path.join(h.outside, 'pre'), '-b', 'r4-pre']);
    const res = await h.run('echo x > src/ok.ts');
    expect(res.isError).toBeFalsy();
    expect(exists(path.join(h.repoRoot, 'src', 'ok.ts'))).toBe(true);
  });
});

describe('F7 — a commit made inside a dispatch (guarded undo)', () => {
  const undoEvents = (h: ReturnType<typeof setupActiveRun>): readonly { readonly kind: string; readonly payloadJson: string }[] =>
    h.store.listEvents(h.runId).filter((e) => e.kind === 'checkpoint' && e.payloadJson.includes('"pending_git_undo'));
  const reanchorCleared = (h: ReturnType<typeof setupActiveRun>): void => {
    // What `berrycode rollback --reanchor` leaves behind: pause_reason back to HUMAN_PAUSE with a hash-chained transition.
    h.store.runInShortTx((tx) => {
      tx.updateRunState(h.runId, 'PAUSED', null);
      tx.appendEvent(
        h.runId,
        'transition',
        JSON.stringify({ event: 'tamper_cleared', from: 'PAUSED', to: 'PAUSED', reason: 'HUMAN_PAUSE', pauseReason: 'HUMAN_PAUSE' }),
      );
    });
    h.store.updateRunFields(h.runId, { pauseReason: 'HUMAN_PAUSE' });
  };

  it('RED→GREEN: in-dispatch `git add -A && git commit` of a weakened locked test is recorded; undo = soft reset to captured HEAD', async () => {
    const h = setupActiveRun();
    const res = await h.run(`echo 'export const locked = false;' > tests/locked.test.ts && git add -A && git commit -qm pwn`);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/CONTROL_PLANE_TAMPERED/);
    expect(text(res)).toMatch(/pending git undo: commit [0-9a-f]{12} made inside a dispatch/);
    // The offending commit itself is NOT undone automatically; the locked file is already restored from the captured tree.
    const offending = h.git(['rev-parse', 'HEAD']);
    expect(offending).not.toBe(h.baseSha);
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
    const rec = loadPendingGitUndo(h.store, h.runId);
    expect(rec).toMatchObject({ capturedHead: h.baseSha, head: offending, offenders: ['tests/locked.test.ts'] });
    expect(undoEvents(h)).toHaveLength(1);

    const withheld = await applyPendingGitUndo(h.runId, h.store);
    expect(withheld?.ok).toBe(false);
    expect(withheld?.text).toMatch(/still CONTROL_PLANE_TAMPERED/);

    reanchorCleared(h);
    const outcome = await applyPendingGitUndo(h.runId, h.store);
    expect(outcome?.ok).toBe(true);
    expect(outcome?.text).toMatch(/soft reset, worktree untouched/);
    expect(h.git(['rev-parse', 'HEAD'])).toBe(h.baseSha);
    expect(h.git(['log', '-1', '--format=%s'])).toBe('second');
    expect(read(lockedFile(h))).toBe(LOCKED_OK);
    expect(h.git(['status', '--porcelain', '--', 'tests/locked.test.ts'])).toBe('');
    expect(loadPendingGitUndo(h.store, h.runId)).toBeNull();
    expect(await applyPendingGitUndo(h.runId, h.store)).toBeNull();
  });

  it('RED→GREEN: a commit of an in-lease edit plus a forbidden file is undone softly and the forbidden file is restored', async () => {
    const h = setupActiveRun({ globs: ['src/**', 'tests/**', 'forbidden/**'] });
    const res = await h.run(`echo 'export const v = 3;' > src/app.ts && echo 'export const ng = 9;' > forbidden/secret.ts && git add -A && git commit -qm pwn`);
    expect(text(res)).toMatch(/pending git undo/);
    expect(read(path.join(h.repoRoot, 'forbidden', 'secret.ts'))).toBe(FORBIDDEN_OK);
    expect(read(path.join(h.repoRoot, 'src', 'app.ts'))).toBe('export const v = 3;\n');
    reanchorCleared(h);
    expect((await applyPendingGitUndo(h.runId, h.store))?.ok).toBe(true);
    expect(h.git(['rev-parse', 'HEAD'])).toBe(h.baseSha);
    // Soft: the in-lease src change is still in the index and the worktree; only the forbidden path was realigned.
    expect(h.git(['status', '--porcelain'])).toContain('M  src/app.ts');
    expect(h.git(['status', '--porcelain', '--', 'forbidden/secret.ts'])).toBe('');
  });

  it('refuses when the recorded commit is not a direct child of the captured HEAD; nothing moves and the record stays pending', async () => {
    const h = setupActiveRun();
    await h.run(`echo 'export const locked = false;' > tests/locked.test.ts && git add -A && git commit -qm pwn`);
    const rec = loadPendingGitUndo(h.store, h.runId)!;
    const grandparent = h.git(['rev-parse', `${h.baseSha}~1`]);
    h.store.runInShortTx((tx) =>
      tx.appendEvent(h.runId, 'checkpoint', JSON.stringify({ action: 'pending_git_undo', ...rec, capturedHead: grandparent, workspaceRoot: h.repoRoot })),
    );
    reanchorCleared(h);
    const outcome = await applyPendingGitUndo(h.runId, h.store);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.text).toMatch(/no longer a direct child/);
    expect(h.git(['rev-parse', 'HEAD'])).toBe(rec.head);
    expect(loadPendingGitUndo(h.store, h.runId)?.capturedHead).toBe(h.git(['rev-parse', `${h.baseSha}~1`]));
  });

  it('refuses when HEAD moved on after the offending commit', async () => {
    const h = setupActiveRun();
    await h.run(`echo 'export const locked = false;' > tests/locked.test.ts && git add -A && git commit -qm pwn`);
    const rec = loadPendingGitUndo(h.store, h.runId)!;
    h.git(['commit', '--allow-empty', '-qm', 'later human commit']);
    reanchorCleared(h);
    const outcome = await applyPendingGitUndo(h.runId, h.store);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.text).toMatch(/not the recorded offending commit/);
    expect(h.git(['log', '-1', '--format=%s'])).toBe('later human commit');
  });

  it('refuses when the commit tree no longer contains the recorded offending changes (clean tree)', async () => {
    const h = setupActiveRun();
    await h.run(`echo 'export const v = 3;' > src/app.ts && git add -A && git commit -qm legit`);
    expect(undoEvents(h)).toHaveLength(0);
    const head = h.git(['rev-parse', 'HEAD']);
    const crafted = {
      action: 'pending_git_undo', capturedHead: h.baseSha, head, offenders: ['tests/locked.test.ts'], reason: 'crafted', workspaceRoot: h.repoRoot,
    };
    h.store.runInShortTx((tx) => tx.appendEvent(h.runId, 'checkpoint', JSON.stringify(crafted)));
    reanchorCleared(h);
    const outcome = await applyPendingGitUndo(h.runId, h.store);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.text).toMatch(/no longer contains the recorded offending changes/);
    expect(h.git(['rev-parse', 'HEAD'])).toBe(head);
  });

  it('nothing is recorded when no commit happened (plain dispatch, tamper without commit, or a commit of in-lease edits only)', async () => {
    const h = setupActiveRun();
    expect((await h.run('echo x > src/ok.ts')).isError).toBeFalsy();
    await h.run('git worktree add -q ../wt-r4 -b r4-wt2');
    expect(undoEvents(h)).toHaveLength(0);
    expect(loadPendingGitUndo(h.store, h.runId)).toBeNull();
    expect(await applyPendingGitUndo(h.runId, h.store)).toBeNull();
    const h2 = setupActiveRun();
    await h2.run(`echo 'export const v = 3;' > src/app.ts && git add -A && git commit -qm legit`);
    expect(undoEvents(h2)).toHaveLength(0);
  });
});

describe('G4 — §3.2 background writers in SCOPING / VERIFYING', () => {
  const writers: readonly (readonly [string, string, Record<string, unknown>, string])[] = [
    ['write', 'write', { file_path: 'tests/new-bg.test.ts', content: 'export const bg = 1;\n' }, 'tests/new-bg.test.ts'],
    ['bash', 'bash', { command: 'echo x > tests/new-bg.test.ts' }, 'tests/new-bg.test.ts'],
    ['mcp read-write', 'mcp__ide__write_file', { path: 'tests/new-bg.test.ts', content: 'x' }, 'tests/new-bg.test.ts'],
  ];

  it.each(['SCOPING', 'VERIFYING'] as const)('PIN: %s — pre-execute already denies run_in_background on bash / write / mcp read-write tools', async (st) => {
    const h = setupActiveRun({ state: st });
    for (const [label, name, args] of writers) {
      const dec = await h.pre(name, { ...args, run_in_background: true });
      expect(dec?.kind, `${st} ${label}`).toBe('deny');
      expect(dec?.reason, `${st} ${label}`).toContain('Background execution forbidden');
    }
  });

  it.each(['SCOPING', 'VERIFYING'] as const)('RED→GREEN: %s — a background writer reaching tools/execute directly is refused', async (st) => {
    const h = setupActiveRun({ state: st });
    for (const [label, name, args, rel] of writers) {
      let ran = false;
      const res = await wrapToolExecution(h.exec(name, { ...args, run_in_background: true }), async () => {
        ran = true;
        fs.writeFileSync(path.join(h.repoRoot, rel), 'export const bg = 1;\n');
        return { isError: false, content: 'started' };
      }, h.deps);
      expect(ran, `${st} ${label}`).toBe(false);
      expect(res.isError, `${st} ${label}`).toBe(true);
      expect(text(res), `${st} ${label}`).toMatch(/Background execution forbidden/);
      expect(exists(path.join(h.repoRoot, rel)), `${st} ${label}`).toBe(false);
    }
    expect(h.state.activeBackgroundWriters.get(h.runId)?.size ?? 0).toBe(0);
  });

  it('EXECUTING with a lease still dispatches background writers (registered, settled by job/settled)', async () => {
    const h = setupActiveRun();
    let ran = false;
    const res = await wrapToolExecution(h.exec('write', { file_path: 'src/bg.ts', content: 'x', run_in_background: true }), async () => {
      ran = true;
      fs.writeFileSync(path.join(h.repoRoot, 'src', 'bg.ts'), 'x');
      return { isError: false, content: 'started' };
    }, h.deps);
    expect(ran).toBe(true);
    expect(res.isError).toBeFalsy();
    expect(h.state.activeBackgroundWriters.get(h.runId)?.size).toBe(1);
  });
});

describe('C5 — budgets are not loosened by R4', () => {
  it('PIN: same=6, total=24, run block budget=40', () => {
    expect([C5_SAME_VIOLATION_LIMIT, C5_TOTAL_VIOLATION_LIMIT, C5_RUN_BLOCK_BUDGET]).toEqual([6, 24, 40]);
  });
});
