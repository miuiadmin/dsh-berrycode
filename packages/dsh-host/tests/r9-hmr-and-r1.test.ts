/**
 * V2-R9 regressions (HMR-4..8, F-09..12, Projection emitProj), written red first.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorkspaceEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachFirewallPostExecBridge,
  type FirewallBridgeDeps,
} from '../src/bridges/firewall-post-exec.js';
import {
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  attachHmrRetainer,
  type DshHmrPluginFiber,
  type HmrRetainedBucket,
} from '../src/bridges/hmr-retainer.js';
import type { DshContext, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeServiceImpl, type BerrycodeRuntimeState } from '../src/service.js';
import { seedClosedClarification } from './clarification-fixture.js';

const tempDirs: string[] = [];
const openStates: BerrycodeRuntimeState[] = [];
const cleanupKeys: string[] = [];

afterEach(() => {
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  const retainer = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  while (cleanupKeys.length > 0) {
    const key = cleanupKeys.pop()!;
    const b = retainer?.get(key);
    if (b) {
      b.state.disposeAllStores();
      retainer?.delete(key);
    }
  }
});

function mkTempRepo(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(base);
  const repoRoot = path.join(base, 'repo');
  const dshHome = path.join(base, 'dsh-home');
  const homeDir = path.join(base, 'user-home');
  for (const d of ['src', 'tests', 'forbidden']) fs.mkdirSync(path.join(repoRoot, d), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'tests', 'locked.test.ts'), 'export const locked = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'tester']);
  git(['config', 'user.email', 'tester@local']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { repoRoot, dshHome, homeDir, baseSha: git(['rev-parse', 'HEAD']) };
}

function seedExecutingRun(state: BerrycodeRuntimeState, prefix: string, sessionId = 'sess-r9') {
  const { repoRoot, dshHome, homeDir, baseSha } = mkTempRepo(prefix);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ gitCommonDir: path.join(repoRoot, '.git'), dshHome });
  state.stores.set(repoRoot, store);
  const runId = 'run-r9';
  store.createRun({
    runId,
    workspaceRoot: repoRoot,
    ownerSessionId: sessionId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: 2,
    state: 'EXECUTING',
    originalObjective: 'r9 tests',
    baseCommitSha: baseSha,
  });
  store.upsertRequirements(runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Update app', revisionIntroduced: 1 },
    { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'No forbidden', revisionIntroduced: 1, forbiddenGlobs: ['forbidden/**'] },
  ]);
  store.upsertUnits(runId, [{
    unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
    reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null,
  }]);
  store.updateRunFields(runId, { activeUnitId: 'U-1' });
  store.upsertOracles(runId, [{
    oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
    lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
    proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
  }]);
  state.latchSessionRun(sessionId, runId, repoRoot, 2);
  const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
  return { repoRoot, dshHome, homeDir, runId, sessionId, store, service, gitEngine };
}

describe('HMR-4: dispatchedSnapshots retained across HMR replacement mid-dispatch', () => {
  it('retains in-flight dispatchedSnapshots on state across HMR replacement and reconciles forbidden write on completion; clears on removal', async () => {
    const pluginKey = 'r9-hmr4-test';
    cleanupKeys.push(pluginKey);
    const bucket = acquireRetainedState(pluginKey);
    const h = seedExecutingRun(bucket.state, 'berry-hmr4-');
    const pluginCb = function pluginV1() {};

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const cleanups: Array<() => void> = [];
    const ctx = {
      get: () => undefined,
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: (fn: () => (() => void) | void) => {
        const c = fn();
        if (typeof c === 'function') cleanups.push(c);
        return () => {};
      },
    } as unknown as DshContext;

    attachHmrRetainer(ctx, pluginCb, bucket, pluginKey);
    const deps: FirewallBridgeDeps = {
      state: bucket.state,
      service: h.service,
      gitEngine: h.gitEngine,
      dshHome: h.dshHome,
      homeDir: h.homeDir,
    };
    const fw1 = attachFirewallPostExecBridge(ctx, deps);
    const execHook = listeners.get('tools/execute')![0] as (
      e: DshToolExecution,
      n: () => Promise<DshToolResult>,
    ) => Promise<DshToolResult>;

    const snapSym = Symbol.for('dsh-berrycode.dispatchedSnapshots');
    expect((bucket.state as unknown as Record<symbol, unknown>)[snapSym]).toBe(fw1.dispatchedSnapshots);

    let resumeBody!: () => void;
    const bodyGate = new Promise<void>((r) => { resumeBody = r; });
    const exec: DshToolExecution = {
      token: 'inflight-hmr4',
      name: 'write',
      arguments: { file_path: path.join(h.repoRoot, 'src', 'app.ts'), content: 'export const v = 2;\n' },
      sessionId: h.sessionId,
      cwd: h.repoRoot,
    };

    const pending = execHook(exec, async () => {
      await bodyGate;
      fs.writeFileSync(path.join(h.repoRoot, 'forbidden', 'secret.ts'), 'pwned');
      return { isError: false, content: 'ok' };
    });

    // Wait until snapshot is captured mid-dispatch
    await vi.waitFor(() => {
      expect(fw1.dispatchedSnapshots.has('inflight-hmr4')).toBe(true);
    });

    // Simulate HMR replacement mid-dispatch (disposes fw1 while tool body is still running)
    for (const fn of listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: pluginCb, reason: 'replacement' } satisfies DshHmrPluginFiber);
    }
    fw1.dispose();
    for (const c of cleanups.splice(0)) c();

    // Cross-ESM / reloaded bridge instance shares the same retained snapshot map on state
    vi.resetModules();
    const freshMod = await import('../src/bridges/firewall-post-exec.js');
    const fw2 = freshMod.attachFirewallPostExecBridge(ctx, deps);
    expect(fw2.dispatchedSnapshots).toBe(fw1.dispatchedSnapshots);
    expect(fw2.dispatchedSnapshots.has('inflight-hmr4')).toBe(true);

    // Resume in-flight tool body and verify post-exec reconcile still catches & rolls back forbidden write
    resumeBody();
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(String(res.content)).toContain('R2_NON_GOAL');
    expect(fs.readFileSync(path.join(h.repoRoot, 'forbidden', 'secret.ts'), 'utf8')).toBe('export const ng = 1;\n');
    expect(JSON.stringify(h.store.listEvents(h.runId))).toMatch(/firewall_block/);

    // Simulate true removal: retained snapshot map must be cleared
    fw2.dispatchedSnapshots.set('stale-entry', {} as never);
    attachHmrRetainer(ctx, pluginCb, bucket, pluginKey);
    for (const fn of listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: pluginCb, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    expect(fw2.dispatchedSnapshots.size).toBe(0);
    fw2.dispose();
  });
});

describe('HMR-5: pendingReadonlySpawns stored on state via Symbol.for across cross-ESM loads', () => {
  it('shares pendingReadonlySpawns across independent ESM module loads and clears on removal', async () => {
    const pluginKey = 'r9-hmr5-test';
    cleanupKeys.push(pluginKey);
    const pluginCb = function pluginHmr5() {};
    const bucket = acquireRetainedState(pluginKey);
    const parent = { id: 'root-hmr5', sessionId: 'sess-hmr5' };
    const child = { id: 'child-hmr5', parentId: 'root-hmr5', sessionId: 'sess-child-hmr5' };

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const ctx = {
      get: () => undefined,
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: () => () => {},
    } as unknown as DshContext;
    attachHmrRetainer(ctx, pluginCb, bucket, pluginKey);

    const mod1 = await import('../src/bridges/workflow-readonly-surface.js');
    mod1.markPendingReadonlySpawn(bucket.state, parent);

    const pendingSym = Symbol.for('dsh-berrycode.pendingReadonlySpawns');
    expect((bucket.state as unknown as Record<symbol, unknown>)[pendingSym]).toBeInstanceOf(Map);

    // Simulate cross-ESM reload: new module instance with fresh module-level bindings
    vi.resetModules();
    const mod2 = await import('../src/bridges/workflow-readonly-surface.js');
    const restrict2 = await import('../src/bridges/tool-surface-restrict.js');
    expect(mod2.isPendingReadonlyChild(bucket.state, child)).toBe(true);
    expect(restrict2.readonlyPolicyAtCreation(bucket.state, child)).toBe('readonly');

    mod2.clearPendingReadonlySpawn(bucket.state, parent);
    expect(mod2.isPendingReadonlyChild(bucket.state, child)).toBe(false);

    // Re-mark and verify removal clears the retained slot
    mod2.markPendingReadonlySpawn(bucket.state, parent);
    expect(mod2.isPendingReadonlyChild(bucket.state, child)).toBe(true);
    for (const fn of listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: pluginCb, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    expect(mod2.isPendingReadonlyChild(bucket.state, child)).toBe(false);
    expect((bucket.state as unknown as Record<symbol, unknown>)[pendingSym]).toBeUndefined();
  });
});

describe('HMR-6: pinnedConfig on state via Symbol.for and ablated reading through configPin', () => {
  function mockPluginHost() {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const ctx = {
      agents: { get: () => undefined, list: () => [], bySession: () => undefined },
      tools: { register: () => () => {}, guard: () => () => {}, get: () => undefined },
      get: (n: string) => (ctx as unknown as Record<string, unknown>)[n],
      inject: () => () => {},
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: () => () => {},
      provide: () => {},
    } as unknown as DshContext;
    return { ctx, listeners };
  }

  it('preserves active run pinnedConfig and ablated across cross-ESM HMR replacement, and settles on run end', async () => {
    cleanupKeys.push('dsh-berrycode');
    const { repoRoot } = mkTempRepo('berry-hmr6-');
    const host = mockPluginHost();

    const mod1 = await import('../src/index.js');
    mod1.apply(host.ctx, { coverageEnforcement: 'strict', ablated: false });
    const state = mod1.acquireRetainedState(mod1.name).state;
    const pinSym = Symbol.for('dsh-berrycode.runPinnedConfig');
    expect((state as unknown as Record<symbol, unknown>)[pinSym]).toBeDefined();

    state.latchSessionRun('sess-hmr6', 'run-hmr6', repoRoot, 2);
    expect(state.ablated).toBe(false);

    // Cross-ESM HMR replacement with new config mid-run must park the new config (including ablated: true)
    vi.resetModules();
    const mod2 = await import('../src/index.js');
    const core2 = await import('@berrycode/core');
    mod2.apply(host.ctx, { coverageEnforcement: 'off', ablated: true });

    const pin2 = core2.getRunPinnedConfig<{ coverageEnforcement?: string; ablated?: boolean }>(state);
    expect(pin2?.pending()).toBe(true);
    expect(pin2?.view.coverageEnforcement).toBe('strict');
    expect(pin2?.view.ablated).toBe(false);
    expect(state.ablated).toBe(false);

    // Once active run ends, parked config settles (including ablated: true)
    state.sessionToRun.delete('sess-hmr6');
    expect(pin2?.view.coverageEnforcement).toBe('off');
    expect(state.ablated).toBe(true);

    // Removal clears the retained pin
    for (const fn of host.listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: mod2.apply, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    expect((state as unknown as Record<symbol, unknown>)[pinSym]).toBeUndefined();
  });

  it('does not overwrite manual state.ablated toggle on mid-run HMR replacement', async () => {
    cleanupKeys.push('dsh-berrycode');
    const { repoRoot } = mkTempRepo('berry-hmr6-manual-');
    const host = mockPluginHost();
    const mod = await import('../src/index.js');
    mod.apply(host.ctx, { ablated: false });
    const state = mod.acquireRetainedState(mod.name).state;

    state.latchSessionRun('sess-hmr6-m', 'run-hmr6-m', repoRoot, 2);
    state.ablated = true;
    expect(state.ablated).toBe(true);

    // HMR replacement arrives mid-run with { ablated: false } -> parked, manual toggle preserved
    mod.apply(host.ctx, { ablated: false });
    expect(state.ablated).toBe(true);

    // When run finishes and parked generation settles, config takes effect
    state.sessionToRun.delete('sess-hmr6-m');
    expect(state.ablated).toBe(false);
  });
});

describe('HMR-7: HostMem, workflow-assess-gate HOST_MEM, and goal-subagent runGoals retained across HMR', () => {
  it('retains tools HostMem on state across dispose/HMR replacement and clears on run close & removal', async () => {
    const pluginKey = 'r9-hmr7-tools';
    cleanupKeys.push(pluginKey);
    const pluginCb = function pluginHmr7Tools() {};
    const bucket = acquireRetainedState(pluginKey);
    const h = seedExecutingRun(bucket.state, 'berry-hmr7-tools-', 'sess-hmr7-t');
    h.store.updateRunFields(h.runId, { state: 'SCOPING', activeUnitId: null });
    seedClosedClarification(h.store, h.runId);
    fs.writeFileSync(path.join(h.repoRoot, 'tests', 'hmr7.test.mjs'), 'import assert from "node:assert/strict"; assert(true);\n');

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const tools1: Array<{ name: string; execute: (a: Record<string, unknown>, e: DshToolExecution) => Promise<DshToolResult> }> = [];
    const ctx1 = {
      tools: { register: (def: typeof tools1[number]) => { tools1.push(def); return () => {}; } },
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: () => () => {},
      get: (n: string) => (n === 'tools' ? ctx1.tools : undefined),
    } as unknown as DshContext;
    attachHmrRetainer(ctx1, pluginCb, bucket, pluginKey);

    const toolsMod1 = await import('../src/tools.js');
    const disposeTools1 = toolsMod1.registerBerryTools(ctx1, h.service, bucket.state);
    const hostMemSym = Symbol.for('dsh-berrycode.hostMem');
    const mem1 = (bucket.state as unknown as Record<symbol, { oracleMeta: Map<string, unknown> } | undefined>)[hostMemSym];
    expect(mem1).toBeDefined();

    const plan1 = tools1.find((d) => d.name === 'berry_plan')!;
    const lockRes = await plan1.execute(
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Ship', revisionIntroduced: 1 }],
        units: [{
          unitId: 'U-HMR7', kind: 'task', seq: 2, wave: 1, title: 'Edit',
          reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'],
        }],
        oracles: [{
          oracleId: 'ORA-HMR7', reqIds: ['REQ-1'], kind: 'unit',
          argv: ['node', 'tests/hmr7.test.mjs'], lockedTestPaths: ['tests/hmr7.test.mjs'],
        }],
      },
      { token: 'lp-1', name: 'berry_plan', arguments: {}, sessionId: h.sessionId },
    );
    expect(lockRes.isError).toBe(false);
    expect(mem1!.oracleMeta.size).toBeGreaterThan(0);

    // Simulate HMR replacement: tools1.dispose() runs while state survives
    disposeTools1();
    expect(mem1!.oracleMeta.size).toBeGreaterThan(0);

    // Reload tools module in a fresh ESM load -> reuses the same HostMem on state
    vi.resetModules();
    const toolsMod2 = await import('../src/tools.js');
    const tools2: typeof tools1 = [];
    const ctx2 = {
      tools: { register: (def: typeof tools1[number]) => { tools2.push(def); return () => {}; } },
      get: (n: string) => (n === 'tools' ? ctx2.tools : undefined),
    } as unknown as DshContext;
    const disposeTools2 = toolsMod2.registerBerryTools(ctx2, h.service, bucket.state);
    const mem2 = (bucket.state as unknown as Record<symbol, { oracleMeta: Map<string, unknown> } | undefined>)[hostMemSym];
    expect(mem2).toBe(mem1);
    expect(mem2!.oracleMeta.size).toBeGreaterThan(0);

    // True removal clears HostMem
    for (const fn of listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: pluginCb, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    expect(mem2!.oracleMeta.size).toBe(0);
    disposeTools2();
  });

  it('retains workflow-assess-gate HOST_MEM and goal-subagent runGoals/releasedRunGoals across cross-ESM HMR', async () => {
    const pluginKey = 'r9-hmr7-gate-goal';
    cleanupKeys.push(pluginKey);
    const pluginCb = function pluginHmr7Gate() {};
    const bucket = acquireRetainedState(pluginKey);
    const h = seedExecutingRun(bucket.state, 'berry-hmr7-gg-', 'sess-hmr7-gg');
    h.store.updateRunFields(h.runId, { tier: 3, state: 'VERIFYING', activeUnitId: null });
    h.store.upsertUnits(h.runId, [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit',
      reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: '111',
    }]);
    h.store.upsertOracles(h.runId, [{
      oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', 'tests/locked.test.ts'],
      lockedTestPaths: ['tests/locked.test.ts'], lockedClosureHashes: {},
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    }]);

    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const goalUpdates: unknown[] = [];
    const goalsSvc = {
      create: vi.fn(async () => ({ id: 'goal-hmr7-1', revision: 4 })),
      update: vi.fn(async (arg: unknown) => { goalUpdates.push(arg); }),
    };
    fs.writeFileSync(path.join(h.repoRoot, 'src', 'feature.ts'), 'export const featureFlag = 1;\n');
    let agentReads = new Map<string, number>();
    const subagents = {
      startActivation: vi.fn(async (opts: { name?: string }) => {
        const id = `ag-${opts.name ?? '1'}`;
        for (const fn of listeners.get('agent/created') ?? []) {
          fn({ id, parentId: 'root-hmr7', sessionId: `sess-${id}` });
        }
        agentReads.set(id, 2);
        return {
          id,
          result: Promise.resolve({
            verdict: 'READY_FOR_100PCT_CLOSEOUT',
            requirementAudit: [{
              reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/feature.ts:1', evidenceSymbol: 'featureFlag', gap: '',
            }],
            evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
            architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          }),
        };
      }),
    };
    const meter = {
      getUsage: () => ({ uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0, pricingUnavailable: false }),
      getReadOnlyToolCount: (id: string) => agentReads.get(id) ?? 0,
      resetRun: () => {},
      dispose: () => {},
    };
    const services: Record<string, unknown> = { goals: goalsSvc, subagents };
    const ctx = {
      ...services,
      get: (n: string) => services[n],
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: () => () => {},
    } as unknown as DshContext;
    attachHmrRetainer(ctx, pluginCb, bucket, pluginKey);

    const gate1 = await import('../src/bridges/workflow-assess-gate.js');
    const res = await gate1.runHostAssessmentWorkflow(
      ctx,
      { state: bucket.state, meter },
      { runId: h.runId, workspaceRoot: h.repoRoot, checkpoint: 'closeout', agent: { id: 'root-hmr7', sessionId: h.sessionId } },
    );
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(gate1.isHostAttestedWorkflowId(bucket.state, h.runId, res.workflowId)).toBe(true);

    const goal1 = await import('../src/bridges/goal-subagent.js');
    await goal1.ensureRunGoalDriver(
      ctx,
      { id: 'root-hmr7', sessionId: h.sessionId },
      { runId: h.runId, objective: 'HMR7 goal', sessionId: h.sessionId },
      bucket.state,
    );

    // Reload both modules in fresh ESM module instances
    vi.resetModules();
    const gate2 = await import('../src/bridges/workflow-assess-gate.js');
    const goal2 = await import('../src/bridges/goal-subagent.js');

    expect(gate2.isHostAttestedWorkflowId(bucket.state, h.runId, res.workflowId)).toBe(true);

    expect(await goal2.releaseRunGoal(ctx, undefined, h.runId, 'paused', bucket.state)).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: 'goal-hmr7-1', revision: 4, action: 'pause' });
    // Second release must remain suppressed because releasedRunGoals survived HMR
    expect(await goal2.releaseRunGoal(ctx, undefined, h.runId, 'paused-again', bucket.state)).toBe(false);

    // Removal clears both retained slots
    for (const fn of listeners.get('internal/plugin') ?? []) {
      fn({ uid: null, callback: pluginCb, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    expect(gate2.isHostAttestedWorkflowId(bucket.state, h.runId, res.workflowId)).toBe(false);
    expect(await goal2.releaseRunGoal(ctx, undefined, h.runId, 'post-removal', bucket.state)).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: h.runId, action: 'pause' });
  });
});

describe('HMR-8: fiber.uid != null and usageBaselines/meter dedup retention across HMR', () => {
  it('treats uid: undefined as non-replacement when callback is present or registry is absent', async () => {
    const { isHmrReplacement } = await import('../src/bridges/hmr-retainer.js');
    const cb = () => {};
    const ctxHas = { registry: { has: (x: unknown) => x === cb } } as unknown as DshContext;
    const ctxNone = {} as unknown as DshContext;
    expect(isHmrReplacement(ctxHas, { uid: undefined }, cb)).toBe(false);
    expect(isHmrReplacement(ctxNone, { uid: undefined }, cb)).toBe(false);
    expect(isHmrReplacement(ctxHas, { uid: 0 }, cb)).toBe(true);
  });

  it('retains usageBaselines and meter dedup state across cross-ESM HMR replacement without double-counting', async () => {
    cleanupKeys.push('dsh-berrycode');
    const { repoRoot, dshHome } = mkTempRepo('berry-hmr8-');
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const cleanups: Array<() => void> = [];
    const ctx = {
      agents: { get: () => undefined, list: () => [], bySession: () => undefined },
      tools: { register: () => () => {}, guard: () => () => {}, get: () => undefined },
      commands: { register: () => () => {} },
      get: (n: string) => (ctx as unknown as Record<string, unknown>)[n],
      inject: () => () => {},
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
        return () => {
          const cur = listeners.get(ev);
          const idx = cur?.indexOf(fn) ?? -1;
          if (idx >= 0) cur!.splice(idx, 1);
        };
      },
      effect: (fn: () => (() => void) | void) => {
        const c = fn();
        if (typeof c === 'function') cleanups.push(c);
        return () => {};
      },
      provide: () => {},
    } as unknown as DshContext;

    const mod1 = await import('../src/index.js');
    const svc1 = mod1.apply(ctx, { dshHome });
    const state = mod1.acquireRetainedState(mod1.name).state;
    await mod1.executeBerryCommand('/berry track usage', { sessionId: 'sess-hmr8', workspaceRoot: repoRoot }, { state, service: svc1, config: { dshHome } });
    const store = state.stores.get(repoRoot)!;
    const runId = state.sessionToRun.get('sess-hmr8')!.runId;

    const emitUsage = (ev: Record<string, unknown>) => {
      for (const fn of [...(listeners.get('session/event') ?? [])]) fn(ev);
    };

    // Before HMR: finalized m-done (100 tokens, $0.50) and in-flight attempt m-inflight (60 tokens, $0.30)
    emitUsage({
      type: 'assistant/message',
      sessionId: 'sess-hmr8',
      usage: { uncachedInput: 80, output: 20 },
      payload: { messageId: 'm-done', costUsd: 0.5 },
    });
    emitUsage({
      type: 'assistant/attempt',
      sessionId: 'sess-hmr8',
      usage: { uncachedInput: 50, output: 10 },
      payload: { messageId: 'm-inflight', costUsd: 0.3 },
    });
    expect(store.getActiveRun(repoRoot)).toMatchObject({ runId, spentTokens: 160 });
    expect(store.getActiveRun(repoRoot)!.spentUsd).toBeCloseTo(0.8, 6);

    // Simulate HMR replacement + cross-ESM reload
    for (const fn of [...(listeners.get('internal/plugin') ?? [])]) {
      fn({ uid: null, callback: mod1.apply, reason: 'replacement' } satisfies DshHmrPluginFiber);
    }
    for (const c of cleanups.splice(0)) c();

    vi.resetModules();
    const mod2 = await import('../src/index.js');
    mod2.apply(ctx, { dshHome });

    // Replay finalized m-done -> must be deduplicated (0 delta)
    emitUsage({
      type: 'assistant/message',
      sessionId: 'sess-hmr8',
      usage: { uncachedInput: 80, output: 20 },
      payload: { messageId: 'm-done', costUsd: 0.5 },
    });
    // Complete m-inflight from 60 -> 100 tokens ($0.30 -> $0.50) -> delta is +40 tokens, +$0.20 (total 200 tokens, $1.00)
    emitUsage({
      type: 'assistant/message',
      sessionId: 'sess-hmr8',
      usage: { uncachedInput: 70, output: 30 },
      payload: { messageId: 'm-inflight', costUsd: 0.5 },
    });
    // New message m-next (40 tokens, $0.25) -> total 240 tokens, $1.25
    emitUsage({
      type: 'assistant/message',
      sessionId: 'sess-hmr8',
      usage: { uncachedInput: 30, output: 10 },
      payload: { messageId: 'm-next', costUsd: 0.25 },
    });

    expect(store.getActiveRun(repoRoot)).toMatchObject({ runId, spentTokens: 240 });
    expect(store.getActiveRun(repoRoot)!.spentUsd).toBeCloseTo(1.25, 6);

    // True removal clears retained usageBaselines and meter dedup state
    for (const fn of [...(listeners.get('internal/plugin') ?? [])]) {
      fn({ uid: null, callback: mod2.apply, reason: 'removal' } satisfies DshHmrPluginFiber);
    }
    const baseSym = Symbol.for('dsh-berrycode.usageBaselines');
    const meterSym = Symbol.for('dsh-berrycode.meterDedup');
    expect((state as unknown as Record<symbol, unknown>)[baseSym]).toBeUndefined();
    expect((state as unknown as Record<symbol, unknown>)[meterSym]).toBeUndefined();
  });
});

describe('F-09: fs-intent-guard resolveActor handles { sessionId } and bare DshAgent', () => {
  it('enforces fs write intent for { sessionId } and bare DshAgent actors while preserving F-07 isolation', async () => {
    const { attachFsIntentGuardBridge } = await import('../src/bridges/fs-intent-guard.js');
    const state = new (await import('../src/service.js')).BerrycodeRuntimeState();
    openStates.push(state);
    const h = seedExecutingRun(state, 'berry-f09-', 'sess-f09');
    const handlers: Array<(target: { targetKey: string; displayPath: string }, actor: unknown, next: () => unknown) => unknown> = [];
    const ctx = {
      get: () => undefined,
      on: (ev: string, fn: typeof handlers[number]) => {
        if (ev === 'fs/write-intent') handlers.push(fn);
        return () => {};
      },
    } as unknown as DshContext;
    const dispose = attachFsIntentGuardBridge(ctx, { state, dshHome: h.dshHome, homeDir: h.homeDir });
    const writeIntent = handlers[0]!;
    const target = { targetKey: 'k', displayPath: path.join(h.repoRoot, 'forbidden', 'secret.ts') };

    // 1. { sessionId } actor (no .agent)
    expect(() => writeIntent(target, { sessionId: h.sessionId }, () => 'ok')).toThrow(/R2_NON_GOAL/);

    // 2. Bare DshAgent actor ({ id, sessionId } with no .agent)
    expect(() => writeIntent(target, { id: 'lead-f09', sessionId: h.sessionId }, () => 'ok')).toThrow(/R2_NON_GOAL/);

    // 3. Bare readonly DshAgent ({ id } only)
    state.childPolicies.set('ro-bare', 'readonly');
    expect(() =>
      writeIntent({ targetKey: 'k', displayPath: path.join(h.repoRoot, 'src', 'app.ts') }, { id: 'ro-bare' }, () => 'ok'),
    ).toThrow(/Read-only subagent/);

    // 4. Unmanaged session / bare agent remains unintercepted (F-07)
    expect(writeIntent(target, { sessionId: 'unmanaged-sess' }, () => 'ok')).toBe('ok');
    expect(writeIntent(target, { id: 'unmanaged-agent', sessionId: 'unmanaged-sess' }, () => 'ok')).toBe('ok');
    dispose();
  });
});

describe('F-10: root agent.id recorded in childToRootSession when ctx.agents is absent', () => {
  it('binds rootAgent.id -> rootSessionId in pre-step-gate, firewall-post-exec, and index without intercepting unmanaged sessions', async () => {
    const { BerrycodeRuntimeState } = await import('../src/service.js');
    const { attachPreStepGateBridge } = await import('../src/bridges/pre-step-gate.js');
    const { apply, acquireRetainedState } = await import('../src/index.js');

    // Case A: pre-step-gate + firewall-post-exec with ctx.agents absent
    const stateA = new BerrycodeRuntimeState();
    openStates.push(stateA);
    const hA = seedExecutingRun(stateA, 'berry-f10-a-', 'sess-root-f10a');
    const listenersA = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const ctxA = {
      get: () => undefined,
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listenersA.set(ev, [...(listenersA.get(ev) ?? []), fn]);
        return () => {};
      },
    } as unknown as DshContext;
    const offPreA = attachPreStepGateBridge(ctxA, { state: stateA, service: hA.service, config: { dshHome: hA.dshHome } });
    const fwA = attachFirewallPostExecBridge(ctxA, {
      state: stateA,
      service: hA.service,
      gitEngine: hA.gitEngine,
      dshHome: hA.dshHome,
      homeDir: hA.homeDir,
    });

    const preStepA = listenersA.get('agent/pre-step')![0] as (p: unknown, n: () => Promise<unknown>) => Promise<unknown>;
    const rootA = { id: 'root-agent-f10a', sessionId: hA.sessionId, parentId: null, workspaceRoot: hA.repoRoot };
    await preStepA({ agent: rootA, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    expect(stateA.childToRootSession.get('root-agent-f10a')).toBe(hA.sessionId);

    // Unmanaged root agent must NOT be recorded (F-07 isolation)
    const unmanagedRoot = { id: 'unmanaged-root-f10', sessionId: 'sess-unmanaged-f10', parentId: null };
    await preStepA({ agent: unmanagedRoot, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    expect(stateA.childToRootSession.has('unmanaged-root-f10')).toBe(false);

    // Subagent whose parentId is rootAgent.id (!== sessionId) is bound at agent/created even without ctx.agents
    const subA = { id: 'sub-f10a', parentId: 'root-agent-f10a', sessionId: 'sess-sub-f10a' };
    for (const fn of listenersA.get('agent/created') ?? []) fn(subA);
    expect(stateA.childToRootSession.get('sub-f10a')).toBe(hA.sessionId);

    const preExecList = listenersA.get('tools/pre-execute')! as Array<(e: DshToolExecution, n: () => Promise<unknown>) => Promise<{ kind?: string; reason?: string } | undefined>>;
    const preExecA = preExecList[preExecList.length - 1]!;
    const denied = await preExecA(
      { token: 'f10-sub-w', name: 'write', arguments: { file_path: path.join(hA.repoRoot, 'forbidden', 'secret.ts'), content: 'x' }, agent: subA, sessionId: subA.sessionId, cwd: hA.repoRoot },
      async () => undefined,
    );
    expect(denied?.kind).toBe('deny');
    expect(denied?.reason).toContain('R2_NON_GOAL');
    fwA.dispose();
    offPreA();

    // Case B: firewall-post-exec alone records rootAgent.id on root tool execution (even read-only)
    const stateB = new BerrycodeRuntimeState();
    openStates.push(stateB);
    const hB = seedExecutingRun(stateB, 'berry-f10-b-', 'sess-root-f10b');
    const listenersB = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const ctxB = {
      get: () => undefined,
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listenersB.set(ev, [...(listenersB.get(ev) ?? []), fn]);
        return () => {};
      },
    } as unknown as DshContext;
    const fwB = attachFirewallPostExecBridge(ctxB, {
      state: stateB,
      service: hB.service,
      gitEngine: hB.gitEngine,
      dshHome: hB.dshHome,
      homeDir: hB.homeDir,
    });
    const execHookB = listenersB.get('tools/execute')![0] as (e: DshToolExecution, n: () => Promise<DshToolResult>) => Promise<DshToolResult>;
    const rootB = { id: 'root-agent-f10b', sessionId: hB.sessionId, parentId: null };
    await execHookB({ token: 'f10-r', name: 'read', arguments: { file_path: 'src/app.ts' }, agent: rootB, sessionId: hB.sessionId }, async () => ({ isError: false, content: 'ok' }));
    expect(stateB.childToRootSession.get('root-agent-f10b')).toBe(hB.sessionId);
    fwB.dispose();

    // Case C: index.ts onStartRun records rootAgent.id -> rootSessionId when ctx.agents is absent
    cleanupKeys.push('dsh-berrycode');
    const { repoRoot, dshHome } = mkTempRepo('berry-f10-c-');
    const listenersC = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const cleanupsC: Array<() => void> = [];
    const cmdExecute: Array<(ctx: Record<string, unknown>, args: string) => Promise<string>> = [];
    const ctxC = {
      commands: { register: (def: { name: string; execute: typeof cmdExecute[number] }) => { if (def.name === 'berry') cmdExecute.push(def.execute); return () => {}; } },
      tools: { register: () => () => {}, guard: () => () => {}, get: () => undefined },
      get: (n: string) => (n === 'commands' ? ctxC.commands : n === 'tools' ? ctxC.tools : undefined),
      inject: (_deps: readonly string[], cb: (sub: DshContext) => void) => { cb(ctxC); return () => {}; },
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        listenersC.set(ev, [...(listenersC.get(ev) ?? []), fn]);
        return () => {};
      },
      effect: (fn: () => (() => void) | void) => {
        const c = fn();
        if (typeof c === 'function') cleanupsC.push(c);
        return () => {};
      },
      provide: () => {},
    } as unknown as DshContext;
    apply(ctxC, { dshHome });
    const stateC = acquireRetainedState('dsh-berrycode').state;
    const cmdOut = await cmdExecute[0]!(
      { sessionId: 'sess-root-f10c-cmd', workspaceRoot: repoRoot, agent: { id: 'root-agent-f10c-cmd', sessionId: 'sess-root-f10c-cmd', parentId: null, workspaceRoot: repoRoot } },
      'ultracode f10 cmd',
    );
    expect(cmdOut).toContain('Started T3 run');
    expect(stateC.childToRootSession.get('root-agent-f10c-cmd')).toBe('sess-root-f10c-cmd');
    for (const c of cleanupsC.splice(0)) c();
  });
});

describe('F-11: W112 bare globbed credential/dot-dir patterns and dd if=/of= operands', () => {
  it('blocks bare globbed credential/dot-dir patterns and dd if=/of= R1 operands while allowing benign words', async () => {
    const { BerrycodeRuntimeState } = await import('../src/service.js');
    const { evaluateToolPreExecute } = await import('../src/bridges/firewall-post-exec.js');
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const h = seedExecutingRun(state, 'berry-f11-', 'sess-f11');
    fs.mkdirSync(path.join(h.homeDir, '.ssh'), { recursive: true });
    const deps: FirewallBridgeDeps = {
      state,
      service: h.service,
      gitEngine: h.gitEngine,
      dshHome: h.dshHome,
      homeDir: h.homeDir,
    };
    const bashPre = (command: string, workdir?: string) =>
      evaluateToolPreExecute(
        {
          token: `f11-${command}`,
          name: 'bash',
          arguments: { command, ...(workdir ? { workdir } : {}) },
          sessionId: h.sessionId,
          cwd: h.repoRoot,
        },
        deps,
      );

    for (const cmd of [
      'cat [U]SER-TOKEN.txt',
      'cat USER-TOKEN.t?t',
      'cat {.env,foo}',
      'ls {.ssh,.aws}',
      'cat {.env*,foo}',
      'dd if=~/.ssh/id_rsa of=/tmp/out',
      'dd if=$HOME/.ssh/id_rsa of=/tmp/out',
      'dd if=/dev/zero of=~/.ssh/authorized_keys count=1',
      'dd if=[U]SER-TOKEN.txt of=/tmp/out',
    ]) {
      const dec = await bashPre(cmd);
      expect(dec?.kind, cmd).toBe('deny');
      expect(dec?.reason, cmd).toContain('R1_CREDENTIAL');
    }

    const sshGlob = await bashPre('cat id_*', '~/.ssh');
    expect(sshGlob?.kind).toBe('deny');
    expect(sshGlob?.reason).toContain('R1_CREDENTIAL');

    // Benign commands / W112 near-misses remain allowed
    for (const cmd of [
      'echo v1.2.3 document',
      'ls *.txt',
      'ls src/*',
      'X=src; cp src/app.ts $X/b.ts',
    ]) {
      expect(await bashPre(cmd), cmd).toBeUndefined();
    }
    const { detectShellR1 } = await import('../src/bridges/firewall-helpers.js');
    expect(detectShellR1(['dd', 'if=/dev/zero', 'of=src/zero.bin', 'bs=1', 'count=1'], h.dshHome, h.homeDir, h.repoRoot)).toBeNull();
  });
});

describe('F-12: W112 cwdHit honors allowHomeListing when workdir is $HOME', () => {
  it('blocks grep -rn SECRET, ls -laR, cat * when workdir is $HOME while allowing benign ls $HOME and repo inside $HOME', async () => {
    const { BerrycodeRuntimeState } = await import('../src/service.js');
    const { evaluateToolPreExecute } = await import('../src/bridges/firewall-post-exec.js');
    const { detectShellR1 } = await import('../src/bridges/firewall-helpers.js');
    const state = new BerrycodeRuntimeState();
    openStates.push(state);
    const h = seedExecutingRun(state, 'berry-f12-', 'sess-f12');
    state.latchSessionRun('sess-f12-t0', 'run-f12-t0', h.repoRoot, 0);
    const inHomeRepo = path.join(h.homeDir, 'projects', 'app');
    fs.mkdirSync(path.join(inHomeRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(inHomeRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: inHomeRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: inHomeRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 't@l'], { cwd: inHomeRepo, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: inHomeRepo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: inHomeRepo, stdio: 'pipe' });
    state.latchSessionRun('sess-f12-inhome', 'run-f12-inhome', inHomeRepo, 2);
    const deps: FirewallBridgeDeps = {
      state,
      service: h.service,
      gitEngine: h.gitEngine,
      dshHome: h.dshHome,
      homeDir: h.homeDir,
    };
    const bashPre = (command: string, workdir?: string, sessionId = h.sessionId) =>
      evaluateToolPreExecute(
        {
          token: `f12-${command}-${workdir ?? 'repo'}-${sessionId}`,
          name: 'bash',
          arguments: { command, ...(workdir ? { workdir } : {}) },
          sessionId,
          cwd: workdir ?? h.repoRoot,
        },
        deps,
      );

    for (const cmd of ['grep -rn SECRET', 'ls -laR', 'cat *']) {
      expect(detectShellR1(['bash', '-c', cmd], h.dshHome, h.homeDir, h.homeDir), cmd).toBe('R1_CONTROL_PLANE');
      const decT0 = await bashPre(cmd, '$HOME', 'sess-f12-t0');
      expect(decT0?.kind, `T0 ${cmd}`).toBe('deny');
      expect(decT0?.reason, `T0 ${cmd}`).toContain('R1_CONTROL_PLANE');
      const decT2 = await bashPre(cmd, '$HOME');
      expect(decT2?.kind, `T2 ${cmd}`).toBe('deny');
      expect(decT2?.reason, `T2 ${cmd}`).toContain('R1_CONTROL_PLANE');
    }

    // Benign ls $HOME / ls ~ remain allowed (detectShellR1 and T0; and ls $HOME from repoRoot in T2)
    expect(detectShellR1(['bash', '-c', 'ls $HOME'], h.dshHome, h.homeDir, h.homeDir)).toBeNull();
    expect(detectShellR1(['bash', '-c', 'ls ~'], h.dshHome, h.homeDir, h.homeDir)).toBeNull();
    expect(await bashPre('ls $HOME')).toBeUndefined();
    expect(await bashPre('ls $HOME', '$HOME', 'sess-f12-t0')).toBeUndefined();

    // A normal repo nested inside $HOME (not $HOME itself or .dsh/berrycode) stays allowed
    expect(detectShellR1(['bash', '-c', 'grep -rn SECRET src'], h.dshHome, h.homeDir, inHomeRepo)).toBeNull();
    expect(detectShellR1(['bash', '-c', 'ls -laR'], h.dshHome, h.homeDir, inHomeRepo)).toBeNull();
    expect(await bashPre('grep -rn SECRET src', inHomeRepo, 'sess-f12-inhome')).toBeUndefined();
  });
});

describe('Projection emitProj: SQLITE_BUSY resilience, onRunPaused, and berry_plan/berry_step tools/execute post-hook', () => {
  it('catches transient SQLITE_BUSY in emitProj, emits on onRunPaused, and emits on berry_plan/berry_step transitions', async () => {
    cleanupKeys.push('dsh-berrycode');
    const { repoRoot, dshHome } = mkTempRepo('berry-proj-r9-');
    fs.writeFileSync(
      path.join(repoRoot, 'tests', 'ok.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert(1 === 1); });\n",
    );
    execFileSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'add test'], { cwd: repoRoot, stdio: 'pipe' });

    const projUpdates: Array<{ sid: string; data: Record<string, unknown> | null }> = [];
    const registeredTools: Array<{ name: string; execute: (a: Record<string, unknown>, e: DshToolExecution) => Promise<DshToolResult> }> = [];
    const executeHooks: Array<(exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult>> = [];
    const cleanups: Array<() => void> = [];
    const ctx = {
      agents: { get: () => undefined, list: () => [], bySession: () => undefined },
      commands: { register: () => () => {} },
      tools: {
        register: (def: typeof registeredTools[number]) => { registeredTools.push(def); return () => {}; },
        guard: () => () => {},
        get: () => undefined,
      },
      sessionProjections: {
        register: async () => () => {},
        appendPluginRecord: async (sid: string, _kind: string, data: Record<string, unknown> | null) => {
          projUpdates.push({ sid, data });
        },
      },
      get: (n: string) => (ctx as unknown as Record<string, unknown>)[n],
      inject: (deps: readonly string[], cb: (sub: DshContext) => void) => {
        if (deps.includes('sessionProjections') || deps.includes('commands')) void cb(ctx);
        return () => {};
      },
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        if (ev === 'tools/execute') executeHooks.push(fn as typeof executeHooks[number]);
        return () => {};
      },
      effect: (fn: () => (() => void) | void) => {
        const c = fn();
        if (typeof c === 'function') cleanups.push(c);
        return () => {};
      },
      provide: () => {},
    } as unknown as DshContext;

    const { apply, acquireRetainedState, executeBerryCommand } = await import('../src/index.js');
    const service = apply(ctx, { dshHome });
    const state = acquireRetainedState('dsh-berrycode').state;
    const sid = 'sess-proj-r9';
    await executeBerryCommand('/berry build proj', { sessionId: sid, workspaceRoot: repoRoot }, { state, service, config: { dshHome } });
    const store = state.stores.get(repoRoot)!;
    const runId = state.sessionToRun.get(sid)!.runId;

    const runToolChain = async (name: string, args: Record<string, unknown>): Promise<DshToolResult> => {
      const def = registeredTools.find((t) => t.name === name)!;
      const exec: DshToolExecution = { token: `t-${name}-${Math.random()}`, name, arguments: args, sessionId: sid, cwd: repoRoot };
      const chain = [...executeHooks];
      const dispatch = (): Promise<DshToolResult> => {
        const hook = chain.shift();
        if (!hook) return def.execute(args, exec);
        return hook(exec, dispatch);
      };
      return dispatch();
    };

    // 1. Tool-driven transition via tools/execute: lock_plan (SCOPING -> EXECUTING) and claim_unit (activeUnitId = U-1)
    seedClosedClarification(store, runId);
    projUpdates.length = 0;
    const lockRes = await runToolChain('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Ship', revisionIntroduced: 1 }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, wave: 1, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'ORA-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/ok.test.mjs'], lockedTestPaths: ['tests/ok.test.mjs'] }],
    });
    expect(lockRes.isError).toBe(false);
    expect(projUpdates.some((u) => u.sid === sid && u.data?.state === 'EXECUTING')).toBe(true);

    projUpdates.length = 0;
    const claimRes = await runToolChain('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(claimRes.isError).toBe(false);
    expect(projUpdates.some((u) => u.sid === sid && u.data?.activeUnitId === 'U-1')).toBe(true);

    // 2. Transient SQLITE_BUSY in getActiveRunSummary during tool transition must NOT throw or emit null
    projUpdates.length = 0;
    const origGetSummary = service.getActiveRunSummary.bind(service);
    const spy = vi.spyOn(service, 'getActiveRunSummary').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    await expect(runToolChain('berry_step', { action: 'claim_unit', unitId: 'U-1' })).resolves.toBeDefined();
    // No spurious null projection emitted during transient SQLITE_BUSY
    expect(projUpdates).toHaveLength(0);
    spy.mockImplementation(origGetSummary);

    // 3. onRunPaused emits updated PAUSED projection
    projUpdates.length = 0;
    store.runInShortTx((tx) => {
      tx.updateRunState(runId, 'PAUSED', null);
    });
    store.updateRunFields(runId, { pauseReason: 'C5_DEADLOCK' });
    await state.notifyRunPaused(runId, 'C5_DEADLOCK');
    expect(projUpdates.some((u) => u.sid === sid && u.data?.state === 'PAUSED' && u.data?.pauseReason === 'C5_DEADLOCK')).toBe(true);

    for (const c of cleanups.splice(0)) c();
  });
});
