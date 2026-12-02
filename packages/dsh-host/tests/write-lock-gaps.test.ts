/**
 * Write-lock / C5 audit gaps (V2-R04 five-state matrix, V2-R07 dual-track C5_DEADLOCK).
 * Each block proves one audited gap: VERIFYING deny-all, PAUSED/no-lease opaque shell writes,
 * C5 no-progress wiring, C5 reset on resume/refine, slice-scoped remediation globs,
 * full-policy background settle reconcile, symbol-token dedup, interpreter heredocs, and missing coverage.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createC5TrackState, evaluateShell, type PreDispatchSnapshot, type WorkUnitRecord } from '@berrycode/core';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachFirewallPostExecBridge,
  evaluateToolPreExecute,
  settleBackgroundJobs,
  wrapToolExecution,
  type FirewallBridgeDeps,
} from '../src/bridges/firewall-post-exec.js';
import { attachFsIntentGuardBridge } from '../src/bridges/fs-intent-guard.js';
import { executeBerryCommand } from '../src/commands.js';
import type { DshContext, DshPreExecuteDecision, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { createBerryToolDefinitions, type ToolHostHooks } from '../src/tools.js';
import { resolveRemediationWriteGlobs } from '../src/v2-enforcement.js';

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
  const base = mkTempDir('berry-wlg-');
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  for (const d of ['src', 'tests', 'forbidden', '.berrycode', '.agents/tools']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  fs.writeFileSync(path.join(repoRoot, '.berrycode', 'arch-manifest.yaml'), 'layers: []\n');
  fs.writeFileSync(path.join(repoRoot, '.agents', 'tools', 'check-docs.mjs'), 'export {};\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { repoRoot, dshHome, homeDir, baseSha: git(['rev-parse', 'HEAD']) };
}

function setupActiveRun(globs: readonly string[] = ['src/**', 'tests/**']) {
  const { repoRoot, dshHome, homeDir, baseSha } = initGitRepo();
  const state = new BerrycodeRuntimeState();
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-wlg';
  const sessionId = 'sess-wlg';
  store.createRun({
    runId, workspaceRoot: repoRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: 2, state: 'EXECUTING', originalObjective: 'gaps', baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden/', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [...globs], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  store.replaceOracleDepIndex(runId, 'ORA-1', [{
    repoPath: 'src/app.ts', fileSha256: createHash('sha256').update('export const v = 1;\n').digest('hex'),
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  const deps: FirewallBridgeDeps = { state, service, gitEngine, dshHome, homeDir, dispatchedSnapshots: new Map<string, PreDispatchSnapshot>() };
  return { repoRoot, dshHome, homeDir, runId, sessionId, state, service, store, gitEngine, deps };
}

type PreFn = (e: DshToolExecution, next: () => Promise<DshPreExecuteDecision>) => Promise<DshPreExecuteDecision>;

function createMockHostCtx() {
  const preExec: PreFn[] = [];
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>();
  const ctx = {
    get: () => undefined,
    on: (event: string, listener: (...args: never[]) => unknown) => {
      if (event === 'tools/pre-execute') preExec.push(listener as unknown as PreFn);
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => undefined;
    },
  } as unknown as DshContext;
  return { ctx, preExec, listeners };
}

const runState = (store: SqliteStateStore, runId: string) => store.runInShortTx((tx) => tx.getRun(runId));

describe('Gap 1 — VERIFYING refuses ALL workspace writes', () => {
  it('denies an edit inside a live unit glob while VERIFYING', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { state: 'VERIFYING' });
    const dec = await evaluateToolPreExecute(
      { token: 'v-edit', name: 'edit', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot }, deps,
    );
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE|VERIFYING|禁止/);
  });
});

describe('Gap 2 — PAUSED / no-lease deny pathless mutating tools before execution', () => {
  const bashWrite = (repoRoot: string, sessionId: string, token: string): DshToolExecution => ({
    token, name: 'bash', arguments: { command: 'echo x > src/a.ts' }, sessionId, cwd: repoRoot,
  });

  it('PAUSED: bash redirect is denied, read-only tools still allowed', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
    const dec = await evaluateToolPreExecute(bashWrite(repoRoot, sessionId, 'p-bash'), deps);
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('R2_OUT_OF_LEASE');
    const rd = await evaluateToolPreExecute({ token: 'p-read', name: 'read', arguments: { file_path: 'src/app.ts' }, sessionId, cwd: repoRoot }, deps);
    expect(rd).toBeUndefined();
  });

  it('EXECUTING without lease: bash redirect is denied, grep allowed', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { activeUnitId: null });
    const dec = await evaluateToolPreExecute(bashWrite(repoRoot, sessionId, 'n-bash'), deps);
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('R2_OUT_OF_LEASE');
    const gr = await evaluateToolPreExecute({ token: 'n-grep', name: 'grep', arguments: { pattern: 'v', path: 'src' }, sessionId, cwd: repoRoot }, deps);
    expect(gr).toBeUndefined();
  });

  it('EXECUTING with lease: bash is still allowed', async () => {
    const { repoRoot, sessionId, deps } = setupActiveRun();
    expect(await evaluateToolPreExecute(bashWrite(repoRoot, sessionId, 'l-bash'), deps)).toBeUndefined();
  });
});

describe('Gap 3 — C5 no-progress track is wired into tools/execute', () => {
  const failing = async (): Promise<DshToolResult> => ({ isError: true, content: 'FAIL tests/locked.test.ts: expected 2 got 1' });

  it('trips C5_DEADLOCK after identical error results with no workspace progress', async () => {
    const { repoRoot, sessionId, store, runId, state, deps } = setupActiveRun();
    const results: DshToolResult[] = [];
    for (let i = 0; i < 4; i += 1) {
      const exec: DshToolExecution = { token: `np-${i}`, name: 'bash', arguments: { command: 'npm test' }, sessionId, cwd: repoRoot };
      results.push(await wrapToolExecution(exec, failing, deps));
    }
    expect(String(results[2]?.content)).not.toContain('C5_DEADLOCK');
    expect(String(results[3]?.content)).toContain('C5_DEADLOCK');
    expect(runState(store, runId)?.state).toBe('PAUSED');
    expect(state.pauseReasons.get(runId)).toBe('C5_DEADLOCK');
  });

  it('does not count TDD iterations that change the workspace, nor successful results', async () => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    for (let i = 0; i < 6; i += 1) {
      const exec: DshToolExecution = { token: `tdd-${i}`, name: 'bash', arguments: { command: 'npm test' }, sessionId, cwd: repoRoot };
      await wrapToolExecution(exec, async () => {
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), `export const v = ${i + 2};\n`);
        return failing();
      }, deps);
    }
    for (let i = 0; i < 6; i += 1) {
      const exec: DshToolExecution = { token: `ok-${i}`, name: 'bash', arguments: { command: 'npm test' }, sessionId, cwd: repoRoot };
      await wrapToolExecution(exec, async () => ({ isError: false, content: 'PASS' }), deps);
    }
    expect(runState(store, runId)?.state).toBe('EXECUTING');
  });
});

function makeToolHarness(opts: { tier: 2 | 3; state: 'SCOPING' | 'EXECUTING'; hooks?: ToolHostHooks }) {
  const workspaceRoot = mkTempDir('berry-wlg-ws-');
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  openStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(workspaceRoot, store);
  const runId = 'run-h';
  const sessionId = 'sess-h';
  state.latchSessionRun(sessionId, runId, workspaceRoot, opts.tier);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier: opts.tier, state: opts.state, originalObjective: 'harness', baseCommitSha: '0000000000000000',
  });
  const defs = createBerryToolDefinitions(service, state, opts.hooks);
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === tool)!.execute(args, { token: `${tool}-${Math.random()}`, name: tool, arguments: args, sessionId });
  return { state, service, store, workspaceRoot, runId, sessionId, call };
}

const parseBody = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;
const seedWindow = (state: BerrycodeRuntimeState, runId: string): void => {
  state.c5Tracks.set(runId, { ...createC5TrackState(0), firewallWindow: [{ key: 'k1' }, { key: 'k2' }, { key: 'k3' }] });
};

describe('Gap 4 — C5 firewall track resets on resume / resume_replan / refine_next_slice', () => {
  it('/berry resume clears the firewall window', async () => {
    const repo = mkTempDir('berry-wlg-resume-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@l', 'add', '-A'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@l', 'commit', '-m', 'i'], { cwd: repo });
    const dshHome = mkTempDir('berry-wlg-dsh-');
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const deps = { state, service, config: { dshHome } };
    const ctx = { sessionId: 's-res', workspaceRoot: repo };
    expect((await executeBerryCommand('/berry build feature', ctx, deps)).ok).toBe(true);
    expect((await executeBerryCommand('/berry pause', ctx, deps)).ok).toBe(true);
    const runId = state.sessionToRun.get('s-res')!.runId;
    seedWindow(state, runId);
    const res = await executeBerryCommand('/berry resume', ctx, deps);
    expect(res.ok).toBe(true);
    expect(state.c5Tracks.get(runId)?.firewallWindow ?? []).toHaveLength(0);
  });

  it('amend from PAUSED (resume_replan) clears the firewall window', async () => {
    const h = makeToolHarness({ tier: 2, state: 'EXECUTING' });
    h.store.upsertRequirements(h.runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Old', revisionIntroduced: 1 }]);
    h.store.updateRunFields(h.runId, { state: 'PAUSED', pauseReason: 'HUMAN_PAUSE' });
    seedWindow(h.state, h.runId);
    h.state.issueHumanAmendToken(h.runId, 'replan');
    const res = await h.call('berry_plan', {
      action: 'amend', newObjective: 'New', supersededReqIds: [], addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'x' }], impactedUnitIds: [],
    });
    expect(res.isError).toBe(false);
    expect(parseBody(res)).toMatchObject({ state: 'SCOPING' });
    expect(h.state.c5Tracks.get(h.runId)?.firewallWindow ?? []).toHaveLength(0);
  });

  it('refine_next_slice (VERIFYING -> SCOPING) clears the firewall window', async () => {
    const h = makeToolHarness({
      tier: 3,
      state: 'SCOPING',
      hooks: {
        runPreflightWorkflow: async () => ({ ok: true, workflowId: 'wf-pre', blockingQuestions: [] }),
        runAssessmentWorkflow: async () => ({ ok: true, verdict: 'REFINE_NEXT_SLICE', workflowId: 'wf-slice', paused: false }),
      },
    });
    h.service.registerVerifier({
      id: 'ok-v',
      verify: async (i) => ({
        oracleId: i.oracleId, ok: true, exitCode: 0, durationMs: 1, passedCount: 1, failedCount: 0, skippedCount: 0,
        coveredPaths: [], v8DiffCoverage: 0.92, summary: 'ok',
      }),
    });
    fs.writeFileSync(path.join(h.workspaceRoot, 's.test.mjs'), 'export {};\n');
    expect((await h.call('berry_plan', { action: 'preflight' })).isError).toBe(false);
    expect((await h.call('berry_plan', { action: 'record_clarification', items: [] })).isError).toBe(false);
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'S2' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/s1.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 's.test.mjs'], lockedTestPaths: ['s.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ state: 'VERIFYING' });
    seedWindow(h.state, h.runId);
    const ref = await h.call('berry_step', { action: 'assess', checkpoint: 'slice_closeout' });
    expect(parseBody(ref)).toMatchObject({ verdict: 'REFINE_NEXT_SLICE', state: 'SCOPING' });
    expect(h.state.c5Tracks.get(h.runId)?.firewallWindow ?? []).toHaveLength(0);
  });
});

const task = (unitId: string, parentId: string | null, reqIds: string[], globs: string[], status: WorkUnitRecord['status'] = 'pending'): WorkUnitRecord => ({
  unitId, parentId, kind: 'task', seq: 1, wave: 1, isSketch: false, title: unitId, reqIds, dependsOn: [],
  allowedWriteGlobs: globs, retryRung: 0, status, commitSha: null,
});
const slice = (unitId: string, status: WorkUnitRecord['status']): WorkUnitRecord => ({
  ...task(unitId, null, [], [], status), kind: 'slice',
});

describe('Gap 5 — remediation write-scope inheritance stays inside the plan and the current slice', () => {
  const units = [
    slice('S-1', 'verifying'),
    slice('S-2', 'pending'),
    task('T-a', 'S-1', ['R-A'], ['src/a/**'], 'done'),
    task('T-b', 'S-2', ['R-B'], ['src/b/**']),
  ];

  it('level 3 only inherits globs of tasks in the current slice', () => {
    const repoRoot = mkTempDir('berry-wlg-rem-');
    expect(resolveRemediationWriteGlobs({ reqIds: ['R-X'], units, sliceId: 'S-1', repoRoot } as Parameters<typeof resolveRemediationWriteGlobs>[0])).toEqual(['src/a/**']);
    expect(resolveRemediationWriteGlobs({ reqIds: ['R-X'], units, repoRoot } as Parameters<typeof resolveRemediationWriteGlobs>[0])).toBeNull();
  });

  it('assessor-suggested globs outside the plan are never accepted (falls through to null)', () => {
    const repoRoot = mkTempDir('berry-wlg-rem-');
    const input = { reqIds: ['R-X'], units: [], suggestedWriteGlobs: ['src/x/**'], repoRoot };
    expect(resolveRemediationWriteGlobs(input as Parameters<typeof resolveRemediationWriteGlobs>[0])).toBeNull();
  });

  it('levels 1 and 2 still match by reqIds', () => {
    const repoRoot = mkTempDir('berry-wlg-rem-');
    expect(resolveRemediationWriteGlobs({ reqIds: ['R-B'], units, repoRoot })).toEqual(['src/b/**']);
    expect(resolveRemediationWriteGlobs({ reqIds: ['R-A'], units, repoRoot })).toEqual(['src/a/**']);
  });
});

describe('Gap 6 — background job settle reconciles with the full run policy', () => {
  it('rolls back a background write to a locked test and keeps the writer pending until settled', async () => {
    const { repoRoot, sessionId, runId, state, deps } = setupActiveRun();
    const started = await wrapToolExecution(
      { token: 'tok-bg1', name: 'bash', arguments: { command: 'sleep 5', run_in_background: true }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'started' }), deps,
    );
    expect(started.isError).toBeFalsy();
    const locked = path.join(repoRoot, 'tests', 'locked.test.ts');
    fs.writeFileSync(locked, 'export const locked = false; // weakened\n');
    const pending = settleBackgroundJobs(deps, ['bg:tok-bg1']);
    expect(state.activeBackgroundWriters.get(runId)?.has('bg:tok-bg1')).toBe(true);
    await pending;
    expect(fs.readFileSync(locked, 'utf8')).toBe('export const locked = true;\n');
    expect(state.activeBackgroundWriters.get(runId)?.has('bg:tok-bg1')).toBe(false);
  });

  it('rolls back a background write to a governance-protected file', async () => {
    const { repoRoot, sessionId, deps } = setupActiveRun(['**']);
    await wrapToolExecution(
      { token: 'tok-bg2', name: 'bash', arguments: { command: 'sleep 5', run_in_background: true }, sessionId, cwd: repoRoot },
      async () => ({ isError: false, content: 'started' }), deps,
    );
    const manifest = path.join(repoRoot, '.berrycode', 'arch-manifest.yaml');
    fs.writeFileSync(manifest, 'layers: [hacked]\n');
    await settleBackgroundJobs(deps, ['bg:tok-bg2']);
    expect(fs.readFileSync(manifest, 'utf8')).toBe('layers: []\n');
  });
});

describe('Gap 7 — symbol tokens get a stable per-execution C5 dedup id', () => {
  it('six distinct symbol-token blocked edits trip C5_DEADLOCK', async () => {
    const { repoRoot, sessionId, deps } = setupActiveRun();
    const host = createMockHostCtx();
    const handle = attachFirewallPostExecBridge(host.ctx, deps);
    const reasons: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const exec: DshToolExecution = { token: Symbol(`t${i}`), name: 'edit', arguments: { file_path: 'forbidden/secret.ts' }, sessionId, cwd: repoRoot };
      const dec = await host.preExec[0]!(exec, async () => undefined);
      reasons.push(dec?.kind === 'deny' ? dec.reason : '');
    }
    expect(reasons[4]).not.toContain('C5_DEADLOCK');
    expect(reasons[5]).toContain('C5_DEADLOCK');
    handle.dispose();
  });

  it('fs-intent denials for the same symbol-token execution are deduped', () => {
    const { repoRoot, sessionId, runId, state, dshHome } = setupActiveRun();
    const host = createMockHostCtx();
    const dispose = attachFsIntentGuardBridge(host.ctx, { state, dshHome });
    const handler = host.listeners.get('fs/write-intent')![0] as unknown as (t: unknown, a: unknown, n: () => unknown) => unknown;
    const exec = { agent: { id: 'a-1', sessionId, workspaceRoot: repoRoot }, token: Symbol('same'), name: 'write', arguments: {} };
    for (let i = 0; i < 2; i += 1) {
      expect(() => handler({ targetKey: 'k', displayPath: path.join(repoRoot, 'forbidden', 'secret.ts') }, exec, () => 'ok')).toThrow();
    }
    expect(state.c5Tracks.get(runId)?.firewallWindow).toHaveLength(1);
    dispose();
  });

  it('M5: repeated fs intents of one string-token execution count once; a new execution counts again', () => {
    const { repoRoot, sessionId, runId, state, dshHome } = setupActiveRun();
    const host = createMockHostCtx();
    const dispose = attachFsIntentGuardBridge(host.ctx, { state, dshHome });
    const handler = host.listeners.get('fs/write-intent')![0] as unknown as (t: unknown, a: unknown, n: () => unknown) => unknown;
    const agent = { id: 'a-1', sessionId, workspaceRoot: repoRoot };
    const target = { targetKey: 'k', displayPath: path.join(repoRoot, 'forbidden', 'secret.ts') };
    const execA = { agent, token: 'tok-A', name: 'apply_patch', arguments: {} };
    for (let i = 0; i < 3; i += 1) expect(() => handler(target, execA, () => 'ok')).toThrow();
    expect(state.c5Tracks.get(runId)?.firewallWindow).toHaveLength(1);
    expect(() => handler(target, { ...execA, token: 'tok-B' }, () => 'ok')).toThrow();
    expect(state.c5Tracks.get(runId)?.firewallWindow).toHaveLength(2);
    dispose();
  });

  it('M5: denials throw the FsError class captured from ctx.fs when available', async () => {
    const { repoRoot, sessionId, state, dshHome } = setupActiveRun();
    const host = createMockHostCtx();
    class HostFsError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.name = 'FsError';
        this.code = code;
      }
    }
    const fsSvc = {
      processPath: (t: { displayPath: string }) => t.displayPath,
      resolve: async (_p: string, opts?: { signal?: AbortSignal }) => {
        if (opts?.signal?.aborted) throw new HostFsError('resolve aborted', 'FS_ABORTED');
        throw new Error('probe must use an aborted signal');
      },
    };
    const ctx = { ...host.ctx, get: (n: string) => (n === 'fs' ? fsSvc : undefined) } as unknown as DshContext;
    const dispose = attachFsIntentGuardBridge(ctx, { state, dshHome });
    await new Promise((r) => setTimeout(r, 0));
    const handler = host.listeners.get('fs/write-intent')![0] as unknown as (t: unknown, a: unknown, n: () => unknown) => unknown;
    const exec = { agent: { id: 'a-1', sessionId, workspaceRoot: repoRoot }, token: 't-real', name: 'write', arguments: {} };
    let thrown: unknown;
    try {
      handler({ targetKey: 'k', displayPath: path.join(repoRoot, 'forbidden', 'secret.ts') }, exec, () => 'ok');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HostFsError);
    expect(thrown).toMatchObject({ name: 'FsError', code: 'FS_PERMISSION_DENIED' });
    dispose();
  });

  it('M5: the guard checks the path from ctx.fs.processPath(target), not target.displayPath', () => {
    const { repoRoot, sessionId, state, dshHome } = setupActiveRun();
    const host = createMockHostCtx();
    const processed = new Map<string, string>([
      ['alias/benign.ts', path.join(repoRoot, 'forbidden', 'secret.ts')],
      ['alias/forbidden.ts', path.join(repoRoot, 'src', 'app.ts')],
    ]);
    const fsSvc = { processPath: (t: { displayPath: string }) => processed.get(t.displayPath) ?? t.displayPath };
    const ctx = { ...host.ctx, get: (n: string) => (n === 'fs' ? fsSvc : undefined) } as unknown as DshContext;
    const dispose = attachFsIntentGuardBridge(ctx, { state, dshHome });
    const handler = host.listeners.get('fs/write-intent')![0] as unknown as (t: unknown, a: unknown, n: () => unknown) => unknown;
    const exec = (token: string) => ({ agent: { id: 'a-1', sessionId, workspaceRoot: repoRoot }, token, name: 'write', arguments: {} });
    expect(() => handler({ targetKey: 'k1', displayPath: 'alias/benign.ts' }, exec('t1'), () => 'ok')).toThrow(/forbidden/);
    expect(handler({ targetKey: 'k2', displayPath: 'alias/forbidden.ts' }, exec('t2'), () => 'ok')).toBe('ok');
    dispose();
  });
});

describe('Gap 8 — interpreter heredocs are blocked like shell heredocs', () => {
  it.each(['python3 - <<EOF\nimport os\nEOF', 'node <<EOF\nrequire("fs")\nEOF', 'eval $X'])('blocks %s', (cmd) => {
    const res = evaluateShell({ argv: ['bash', '-c', cmd], activeRun: true }, { repoRoot: '/tmp/repo' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('R3_OBFUSCATED_PIPE');
  });

  it('still allows a plain cat heredoc', () => {
    expect(evaluateShell({ argv: ['bash', '-c', 'cat <<EOF\nhello\nEOF'], activeRun: true }, { repoRoot: '/tmp/repo' }).ok).toBe(true);
  });
});

describe('Gap 9 — missing coverage', () => {
  it.each(['SCOPING', 'VERIFYING', 'PAUSED'] as const)('refuses run_in_background in %s', async (st) => {
    const { repoRoot, sessionId, store, runId, deps } = setupActiveRun();
    store.updateRunFields(runId, { state: st, ...(st === 'PAUSED' ? { pauseReason: 'HUMAN_PAUSE' as const } : {}) });
    const dec = await evaluateToolPreExecute(
      { token: `bg-${st}`, name: 'bash', arguments: { command: 'sleep 1', run_in_background: true }, sessionId, cwd: repoRoot }, deps,
    );
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('Background execution forbidden');
  });

  it.each(['.berrycode/arch-manifest.yaml', '.agents/tools/check-docs.mjs'])('write-protects %s even under a ** lease', async (rel) => {
    const { repoRoot, sessionId, deps } = setupActiveRun(['**']);
    const dec = await evaluateToolPreExecute({ token: `gov-${rel}`, name: 'edit', arguments: { file_path: rel }, sessionId, cwd: repoRoot }, deps);
    expect(dec?.kind).toBe('deny');
  });

  it('refine_sketch rejects tasks with empty allowedWriteGlobs', async () => {
    const h = makeToolHarness({ tier: 2, state: 'SCOPING' });
    h.store.upsertRequirements(h.runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'x', revisionIntroduced: 1 }]);
    h.store.upsertUnits(h.runId, [{ ...slice('S-9', 'sketch'), isSketch: true, reqIds: ['REQ-1'] }]);
    const res = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-9', tasks: [{ unitId: 'T-9', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: [] }],
    });
    expect(res.isError).toBe(true);
    expect(String(parseBody(res).detail)).toContain('EMPTY_ALLOWED_WRITE_GLOBS');
  });

  it('PAUSED denial persists after the store is reopened (pause_reason from SQLite)', async () => {
    const env = setupActiveRun();
    // V2-R3 S1: a reopened store requires runs.state/pause_reason to match the last transition event.
    env.store.runInShortTx((tx) => {
      tx.updateRunState(env.runId, 'PAUSED', null);
      tx.appendEvent(env.runId, 'transition', JSON.stringify({ event: 'pause_or_stop', from: 'EXECUTING', to: 'PAUSED', reason: 'C5_DEADLOCK', pauseReason: 'C5_DEADLOCK' }));
      env.store.updateRunFields(env.runId, { pauseReason: 'C5_DEADLOCK' });
    });
    env.store.close();
    env.state.stores.delete(env.repoRoot);
    const state2 = new BerrycodeRuntimeState();
    openStates.push(state2);
    const store2 = SqliteStateStore.open({ gitCommonDir: path.join(env.repoRoot, '.git'), dshHome: env.dshHome });
    state2.stores.set(env.repoRoot, store2);
    state2.latchSessionRun(env.sessionId, env.runId, env.repoRoot, 2);
    const deps2: FirewallBridgeDeps = { ...env.deps, state: state2, service: new BerrycodeServiceImpl(state2) };
    const dec = await evaluateToolPreExecute({ token: 'reopen', name: 'edit', arguments: { file_path: 'src/app.ts' }, sessionId: env.sessionId, cwd: env.repoRoot }, deps2);
    expect(dec?.kind).toBe('deny');
    expect(dec?.reason).toContain('R2_OUT_OF_LEASE');
    expect(store2.runInShortTx((tx) => tx.getRun(env.runId))?.pauseReason).toBe('C5_DEADLOCK');
    const bash = await evaluateToolPreExecute({ token: 'reopen-sh', name: 'bash', arguments: { command: 'echo x > src/a.ts' }, sessionId: env.sessionId, cwd: env.repoRoot }, deps2);
    expect(bash?.reason).toContain('C5_DEADLOCK');
  });
});
