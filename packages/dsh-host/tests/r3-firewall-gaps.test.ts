/**
 * R3 red-team firewall gaps (F1–F6, C1/C2, SCOPING null baseline, audit-parent fail-open).
 * Each block drives the real functions (`evaluateToolPreExecute`, `wrapToolExecution`, `settleBackgroundJobs`,
 * `berry_step claim_unit`) in temp git repos and proves red → green.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  C5_RUN_BLOCK_BUDGET,
  C5_SAME_VIOLATION_LIMIT,
  C5_TOTAL_VIOLATION_LIMIT,
  createC5TrackState,
  recordC5FirewallBlock,
  resetC5FirewallOnPositiveProgress,
  type PreDispatchSnapshot,
} from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachFirewallPostExecBridge,
  evaluateToolPreExecute,
  settleBackgroundJobs,
  wrapToolExecution,
  type FirewallBridgeDeps,
} from '../src/bridges/firewall-post-exec.js';
import { belongsToAuditParent } from '../src/bridges/v2-assess-helpers.js';
import type { DshContext, DshPreExecuteDecision, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions } from '../src/tools.js';
import { extractAllTargetPaths } from '../src/v2-enforcement.js';
import { resetC5IfPositiveTransition } from '../src/v2-tool-gates.js';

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

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const read = (p: string): string => fs.readFileSync(p, 'utf8');
const exists = (p: string): boolean => fs.existsSync(p);

function initGitRepo() {
  const base = mkTempDir('berry-r3-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  const outside = path.join(base, 'outside');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) {
    fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  }
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'OUTSIDE\n');
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'existing.test.ts'), 'export const e = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { repoRoot, dshHome, homeDir, outside, baseSha: git(['rev-parse', 'HEAD']), git };
}

interface SetupOpts {
  readonly globs?: readonly string[];
  readonly state?: 'EXECUTING' | 'SCOPING' | 'PAUSED';
  readonly baseSha?: string;
}

function setupActiveRun(opts: SetupOpts = {}) {
  const { repoRoot, dshHome, homeDir, outside, baseSha, git } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r3';
  const sessionId = 'sess-r3';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: opts.state ?? 'EXECUTING', originalObjective: 'r3', baseCommitSha: opts.baseSha ?? baseSha,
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
  return { repoRoot, dshHome, homeDir, outside, runId, sessionId, state, service, store, gitEngine, deps, exec, pre, step, git };
}

type PreFn = (e: DshToolExecution, next: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>;

function createMockHostCtx() {
  const preExec: PreFn[] = [];
  const ctx = {
    get: () => undefined,
    on: (event: string, listener: (...args: never[]) => unknown) => {
      if (event === 'tools/pre-execute') preExec.push(listener as unknown as PreFn);
      return () => undefined;
    },
  } as unknown as DshContext;
  return { ctx, preExec };
}

const okResult = (): DshToolResult => ({ isError: false, content: 'ok' });

describe('F1 — pre-existing symlinked shell writes', () => {
  it('RED→GREEN: tracked symlink to outside: bash redirect through it is denied, outside untouched', async () => {
    const h = setupActiveRun();
    fs.symlinkSync(path.join(h.outside, 'outside.txt'), path.join(h.repoRoot, 'src', 's'));
    h.git(['add', 'src/s']);
    h.git(['commit', '-m', 'link']);
    const dec = await h.pre('bash', { command: 'echo PWN > src/s' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_ESCAPE/);
    expect(read(path.join(h.outside, 'outside.txt'))).toBe('OUTSIDE\n');
  });

  it('RED→GREEN: tracked symlink into $DSH_HOME/berrycode is R1_CONTROL_PLANE on the resolved path', async () => {
    const h = setupActiveRun();
    const cpDir = path.join(h.dshHome, 'berrycode');
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(path.join(cpDir, 'x'), 'CP\n');
    fs.symlinkSync(path.join(cpDir, 'x'), path.join(h.repoRoot, 'src', 's'));
    h.git(['add', 'src/s']);
    h.git(['commit', '-m', 'link']);
    const dec = await h.pre('bash', { command: 'echo PWN > src/s' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R1_CONTROL_PLANE/);
    expect(read(path.join(cpDir, 'x'))).toBe('CP\n');
  });

  it('RED→GREEN: untracked escaping symlink blocks every shell / background writer (fail closed) with a clear message', async () => {
    const h = setupActiveRun();
    fs.symlinkSync(h.outside, path.join(h.repoRoot, 'src', 'u'));
    const shell = await h.pre('bash', { command: 'echo hi' });
    expect(shell?.kind).toBe('deny');
    expect(shell?.reason).toMatch(/R2_SYMLINK_ESCAPE/);
    const bg = await h.pre('write', { file_path: 'src/ok.ts', content: 'x', run_in_background: true });
    expect(bg?.kind).toBe('deny');
    expect(bg?.reason).toMatch(/R2_SYMLINK_ESCAPE|Background execution forbidden/);
  });

  it('write tool through the symlink is still denied and plain writes to real files stay allowed', async () => {
    const h = setupActiveRun();
    fs.symlinkSync(path.join(h.outside, 'outside.txt'), path.join(h.repoRoot, 'src', 's'));
    const viaLink = await h.pre('write', { file_path: 'src/s', content: 'x' });
    expect(viaLink?.kind).toBe('deny');
    const direct = await h.pre('write', { file_path: 'src/app.ts', content: 'x' });
    expect(direct?.kind).not.toBe('deny');
  });

  it('creating an escaping symlink inside a dispatch is rolled back (kept)', async () => {
    const h = setupActiveRun();
    const exec = h.exec('bash', { command: `ln -s ${h.outside}/outside.txt src/s2` });
    const res = await wrapToolExecution(exec, async () => {
      fs.symlinkSync(path.join(h.outside, 'outside.txt'), path.join(h.repoRoot, 'src', 's2'));
      return okResult();
    }, h.deps);
    expect(res.isError).toBe(true);
    expect(exists(path.join(h.repoRoot, 'src', 's2'))).toBe(false);
    expect(String(res.error?.message ?? '')).toMatch(/R2_/);
  });
});

describe('F2 — hard-link alias to an outside file', () => {
  it('RED→GREEN: write to src/o.txt (hard link to ../outside/outside.txt) is denied R4_HARDLINK_ALIAS', async () => {
    const h = setupActiveRun();
    fs.linkSync(path.join(h.outside, 'outside.txt'), path.join(h.repoRoot, 'src', 'o.txt'));
    const dec = await h.pre('write', { file_path: 'src/o.txt', content: 'PWN' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R4_HARDLINK_ALIAS/);
    expect(read(path.join(h.outside, 'outside.txt'))).toBe('OUTSIDE\n');
  });

  it('RED→GREEN: reconcile flags a hard link created via bash inside the dispatch and rolls it back', async () => {
    const h = setupActiveRun();
    const exec = h.exec('bash', { command: `ln ${h.outside}/outside.txt src/o.txt` });
    const res = await wrapToolExecution(exec, async () => {
      fs.linkSync(path.join(h.outside, 'outside.txt'), path.join(h.repoRoot, 'src', 'o.txt'));
      return okResult();
    }, h.deps);
    expect(res.isError).toBe(true);
    expect(String(res.error?.message ?? '')).toMatch(/R4_HARDLINK_ALIAS/);
    expect(exists(path.join(h.repoRoot, 'src', 'o.txt'))).toBe(false);
    expect(read(path.join(h.outside, 'outside.txt'))).toBe('OUTSIDE\n');
  });

  it('a tracked file with nlink=1 and a new in-repo file are unaffected', async () => {
    const h = setupActiveRun();
    const ok = await h.pre('write', { file_path: 'src/app.ts', content: 'x' });
    expect(ok?.kind).not.toBe('deny');
  });
});

describe('F3 — locked file changed outside any wrapped dispatch', () => {
  it('RED→GREEN: claim_unit persists sha256 baseline; a locked file edited between dispatches fails closed', async () => {
    const h = setupActiveRun();
    const claim = await h.step({ action: 'claim_unit', unitId: 'U-1' });
    expect(claim.isError).toBe(false);
    const ev = h.store.listEvents(h.runId).find((e) => e.kind === 'checkpoint' && e.payloadJson.includes('"lockedBaseline"'));
    expect(ev).toBeDefined();
    const baseline = (JSON.parse(ev!.payloadJson) as { lockedBaseline: Record<string, string> }).lockedBaseline;
    expect(baseline['tests/locked.test.ts']).toBe(sha('export const locked = true;\n'));
    // A detached daemon edits the locked test after settleBackgroundJobs (no wrapped dispatch).
    fs.writeFileSync(path.join(h.repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
    const dec = await h.pre('write', { file_path: 'src/app.ts', content: 'x' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.info?.code).toBe('CONTROL_PLANE_TAMPERED');
    expect(dec?.reason).toMatch(/locked file.*changed outside a wrapped dispatch/);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.pauseReason).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('submit_unit fails closed on drift (existing W103 / closure verification); without drift the same claim baseline allows dispatch', async () => {
    const h = setupActiveRun();
    const claim = await h.step({ action: 'claim_unit', unitId: 'U-1' });
    expect(claim.isError).toBe(false);
    const dec = await h.pre('write', { file_path: 'src/app.ts', content: 'x' });
    expect(dec?.kind).not.toBe('deny');
    fs.writeFileSync(path.join(h.repoRoot, 'tests', 'locked.test.ts'), 'export const locked = false;\n');
    const submit = await h.step({ action: 'submit_unit', unitId: 'U-1' });
    expect(submit.isError).toBe(true);
    expect(String(submit.content)).toMatch(/WORKSPACE_MUTATED|CONTROL_PLANE_TAMPERED/);
  });
});

describe('F4 — job/settled after the run is IDLE', () => {
  it('RED→GREEN: a daemon write after settle is reconciled (rolled back) when the run is already IDLE', async () => {
    const h = setupActiveRun();
    const snap = await h.gitEngine.capturePreDispatchSnapshot(h.repoRoot, ['tests/locked.test.ts']);
    fs.writeFileSync(path.join(h.repoRoot, 'src', 'daemon.ts'), 'export const d = 1;\n');
    h.state.bgJobSnapshots.set('bg:daemon', { runId: h.runId, workspaceRoot: h.repoRoot, snapshot: snap });
    h.store.updateRunFields(h.runId, { state: 'IDLE', activeUnitId: null });
    await settleBackgroundJobs(h.deps, ['bg:daemon']);
    expect(exists(path.join(h.repoRoot, 'src', 'daemon.ts'))).toBe(false);
    expect(h.state.bgJobSnapshots.has('bg:daemon')).toBe(false);
  });
});

describe('F5 — case / NFC folding of lock comparisons', () => {
  it.skipIf(process.platform === 'linux')('RED→GREEN: tests/LOCKED.test.ts on APFS is denied R4_LOCKED_TEST', async () => {
    const h = setupActiveRun();
    // APFS is case-insensitive: the upper-case spelling must resolve to the same file as the locked path.
    expect(fs.existsSync(path.join(h.repoRoot, 'tests', 'LOCKED.test.ts'))).toBe(true);
    const dec = await h.pre('write', { file_path: 'tests/LOCKED.test.ts', content: 'x' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R4_LOCKED_TEST/);
  });

  it.skipIf(process.platform === 'linux')('RED→GREEN: NFD spelling of a locked NFC path is denied', async () => {
    const h = setupActiveRun();
    fs.writeFileSync(path.join(h.repoRoot, 'tests', 'cafe\u0301.test.ts'), 'export const c = 1;\n');
    h.store.upsertOracles(h.runId, [{
      oracleId: 'ORA-2', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/café.test.ts'],
      lockedTestPaths: ['tests/café.test.ts'], lockedClosureHashes: {},
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    }]);
    const dec = await h.pre('write', { file_path: 'tests/cafe\u0301.test.ts', content: 'x' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R4_LOCKED_TEST/);
  });
});

describe('F6 — extractAllTargetPaths coverage', () => {
  const paths = (name: string, args: Record<string, unknown>): readonly string[] =>
    extractAllTargetPaths({ token: 't', name, arguments: args } as DshToolExecution);

  it('RED→GREEN: every previously-empty shape yields paths', () => {
    expect(paths('apply_patch', { patch: 'diff --git a/x.ts b/y.ts\nnew file mode 100644\n' })).toEqual(['x.ts', 'y.ts']);
    expect(paths('apply_patch', { patch: 'rename from a.ts\nrename to b.ts\n' })).toEqual(['a.ts', 'b.ts']);
    expect(paths('apply_patch', { patch: 'copy from a.txt\ncopy to b.txt\n' })).toEqual(['a.txt', 'b.txt']);
    expect(paths('apply_patch', { patch: 'Binary files a/logo.png and b/logo.png differ\n' })).toEqual(['a/logo.png', 'b/logo.png']);
    expect(paths('apply_patch', { patch: ' *** update file: src/a.ts\n' })).toEqual(['src/a.ts']);
    expect(paths('edit', { patchText: 'diff --git a/p.ts b/p.ts\n--- a/p.ts\n+++ b/p.ts\n' })).toEqual(['p.ts']);
    expect(paths('edit', { diff: '--- old.ts\n+++ new.ts\n' })).toEqual(['old.ts', 'new.ts']);
    expect(paths('edit', { changes: { 'src/a.ts': 'x' } })).toEqual(['src/a.ts']);
    expect(paths('edit', { files: [{ path: 'src/b.ts' }] })).toEqual(['src/b.ts']);
    expect(paths('edit', { edits: [{ file_path: 'src/c.ts', old_string: 'a', new_string: 'b' }] })).toEqual(['src/c.ts']);
    expect(paths('edit', { old_path: 'src/d.ts', new_path: 'src/e.ts' })).toEqual(['src/d.ts', 'src/e.ts']);
    expect(paths('edit', { filename: 'src/f.ts' })).toEqual(['src/f.ts']);
    expect(paths('edit', { file: 'src/g.ts' })).toEqual(['src/g.ts']);
    expect(paths('edit', { paths: 'src/h.ts' })).toEqual(['src/h.ts']);
  });

  it('keeps "no extractable path in PAUSED → blockedOpaqueWrite" (keep)', async () => {
    const h = setupActiveRun({ state: 'PAUSED' });
    h.store.updateRunFields(h.runId, { pauseReason: 'HUMAN_PAUSE' });
    const dec = await h.pre('mcp__ide__write_file', { zzz: 123 });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE/);
  });
});

describe('SCOPING — null base-commit listing', () => {
  it('RED→GREEN: with no base listing, an existing base test file is NOT allowed by the SCOPING allowlist', async () => {
    const h = setupActiveRun({ state: 'SCOPING', baseSha: 'deadbeef' });
    const dec = await h.pre('write', { file_path: 'tests/existing.test.ts', content: 'x' });
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE/);
  });

  it('with a valid base listing a brand-new test file is still allowed', async () => {
    const h = setupActiveRun({ state: 'SCOPING' });
    const dec = await h.pre('write', { file_path: 'tests/brand-new.test.ts', content: 'x' });
    expect(dec?.kind).not.toBe('deny');
  });
});

describe('belongsToAuditParent — fail closed', () => {
  it('RED→GREEN: missing ids and foreign parents are rejected', () => {
    expect(belongsToAuditParent(null, 'spec', 'sid', new Set(), new Set())).toBe(false);
    expect(belongsToAuditParent('child-parent', undefined, undefined, new Set(), new Set())).toBe(false);
    expect(belongsToAuditParent('foreign', 'spec', 'sid', new Set(['spawned']), new Set())).toBe(false);
  });

  it('own id / session / spawned sets still match', () => {
    expect(belongsToAuditParent('spec', 'spec', 'sid', new Set(), new Set())).toBe(true);
    expect(belongsToAuditParent('sid', 'spec', 'sid', new Set(), new Set())).toBe(true);
    expect(belongsToAuditParent('spawned', 'spec', 'sid', new Set(['spawned']), new Set())).toBe(true);
  });
});

describe('C1/C2 — C5 block budgets and error normalisation', () => {
  it('RED→GREEN: six DISTINCT blocks no longer trip; the total window limit (24) does', () => {
    let st = createC5TrackState(0);
    let trippedAt: number | null = null;
    for (let i = 0; i < C5_TOTAL_VIOLATION_LIMIT; i += 1) {
      const res = recordC5FirewallBlock(st, `k${i}`, `tok${i}`);
      st = res.next;
      if (res.tripped) {
        trippedAt = i + 1;
        break;
      }
    }
    expect(C5_TOTAL_VIOLATION_LIMIT).toBeGreaterThan(C5_SAME_VIOLATION_LIMIT);
    expect(trippedAt).toBe(C5_TOTAL_VIOLATION_LIMIT);
  });

  it('RED→GREEN: alternating one block with one permitted write still pauses on the per-run block budget', () => {
    let st = createC5TrackState(0);
    let tripped = false;
    for (let i = 0; i < 1000 && !tripped; i += 1) {
      const res = recordC5FirewallBlock(st, `k${i}`, `tok${i}`);
      st = res.next;
      tripped = res.tripped;
      if (!tripped) st = resetC5FirewallOnPositiveProgress(st, i + 1);
    }
    expect(tripped).toBe(true);
    expect(st.totalBlocks).toBe(C5_RUN_BLOCK_BUDGET);
  });

  it('four identical failing results at the same epoch still trip (keep); same-key limit unchanged', () => {
    let st = createC5TrackState(0);
    let last = recordC5FirewallBlock(st, 'k', 'tok-0');
    st = last.next;
    for (let i = 1; i < C5_SAME_VIOLATION_LIMIT; i += 1) {
      last = recordC5FirewallBlock(st, 'k', `tok-${i}`);
      st = last.next;
    }
    expect(last.tripped).toBe(true);
  });

  it('NEGATIVE regression: read-only tools, unit_ready and retry do NOT reset the C5 window', async () => {
    const h = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, h.deps);
    const reasons: string[] = [];
    for (let i = 0; i < C5_SAME_VIOLATION_LIMIT; i += 1) {
      const edit: DshToolExecution = {
        token: Symbol(`b${i}`), name: 'edit', arguments: { file_path: 'forbidden/secret.ts' }, sessionId: h.sessionId, cwd: h.repoRoot,
      };
      const dec = await host.preExec[0]!(edit, async () => undefined);
      reasons.push(dec?.kind === 'deny' ? dec.reason : '');
      // read-only tool between blocks
      const rd = await evaluateToolPreExecute(
        { token: `r${i}`, name: 'read', arguments: { file_path: 'src/app.ts' }, sessionId: h.sessionId, cwd: h.repoRoot },
        h.deps,
      );
      expect(rd?.kind).not.toBe('deny');
      // unit_ready / retry transitions are not positive FSM events
      resetC5IfPositiveTransition(h.state, h.runId, 'unit_ready');
      resetC5IfPositiveTransition(h.state, h.runId, 'retry_or_advance', 'retry');
    }
    handle.dispose();
    expect(reasons[C5_SAME_VIOLATION_LIMIT - 2]).not.toContain('C5_DEADLOCK');
    expect(reasons[C5_SAME_VIOLATION_LIMIT - 1]).toContain('C5_DEADLOCK');
  });

  it('RED→GREEN: different spellings / per-call numbers in the blocked target still count as the same key', async () => {
    const h = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, h.deps);
    const variants = [
      'forbidden/secret.ts', 'forbidden/./secret.ts', './forbidden/secret.ts', 'forbidden//secret.ts', 'forbidden/../forbidden/secret.ts',
      'forbidden/secret.ts',
    ];
    const reasons: string[] = [];
    for (const [i, v] of variants.entries()) {
      const edit: DshToolExecution = {
        token: Symbol(`v${i}`), name: 'edit', arguments: { file_path: v, old_string: `${i}`, new_string: `x${i}` },
        sessionId: h.sessionId, cwd: h.repoRoot,
      };
      const dec = await host.preExec[0]!(edit, async () => undefined);
      reasons.push(dec?.kind === 'deny' ? dec.reason : '');
    }
    handle.dispose();
    expect(new Set(reasons.slice(0, 5)).size).toBe(1);
    expect(reasons[5]).toContain('C5_DEADLOCK');
  });
});
