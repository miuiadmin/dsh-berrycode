import { performance } from 'node:perf_hooks';
import {
  CAPSULE_BYTE_LIMIT,
  CAPSULE_VERBOSE_BYTE_LIMIT,
  capsuleBytes,
} from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  attachHmrRetainer,
  isHmrReplacement,
  type DshHmrPluginFiber,
  type HmrRetainedBucket,
} from '../src/bridges/hmr-retainer.js';
import { attachPromptContextBridge } from '../src/bridges/prompt-context.js';
import type {
  DshAgent,
  DshContext,
  DshPluginConfig,
  DshRegistry,
  DshSystemPromptService,
} from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

interface CapturedPromptContext {
  readonly name: string;
  readonly order?: number;
  readonly interpolate?: boolean;
  readonly text: (agent?: DshAgent) => string;
}

function createPromptMockContext(): {
  readonly ctx: DshContext;
  readonly getRegistered: () => CapturedPromptContext | undefined;
} {
  let registered: CapturedPromptContext | undefined;
  const systemPrompt: DshSystemPromptService = {
    context: (opts) => {
      registered = opts;
      return () => {
        if (registered === opts) registered = undefined;
      };
    },
  };
  const ctx = {
    systemPrompt,
    get: <T = unknown>(name: string): T | undefined =>
      (name === 'systemPrompt' ? systemPrompt : undefined) as T | undefined,
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      if (deps.includes('systemPrompt')) void callback(ctx);
      return () => {};
    },
    on: () => () => {},
    plugin: () => undefined,
  } as unknown as DshContext;
  return { ctx, getRegistered: () => registered };
}

function createHmrMockContext(registry?: DshRegistry): {
  readonly ctx: DshContext;
  readonly emitPlugin: (fiber: DshHmrPluginFiber) => void;
  readonly runEffectCleanups: () => void;
} {
  const pluginListeners: Array<(fiber: DshHmrPluginFiber) => void> = [];
  const effectCleanups: Array<() => void> = [];
  const ctx = {
    ...(registry ? { registry } : {}),
    get: () => undefined,
    inject: () => () => {},
    on: (event: string, listener: (fiber: DshHmrPluginFiber) => void) => {
      if (event === 'internal/plugin') pluginListeners.push(listener);
      return () => {
        const idx = pluginListeners.indexOf(listener);
        if (idx >= 0) pluginListeners.splice(idx, 1);
      };
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectCleanups.indexOf(cleanup);
          if (idx >= 0) effectCleanups.splice(idx, 1);
          cleanup();
        }
      };
    },
    plugin: () => undefined,
  } as unknown as DshContext;

  return {
    ctx,
    emitPlugin: (fiber) => {
      for (const listener of [...pluginListeners]) listener(fiber);
    },
    runEffectCleanups: () => {
      for (const cleanup of [...effectCleanups]) cleanup();
    },
  };
}

function seedActiveRun(
  state: BerrycodeRuntimeState,
  opts: {
    readonly sessionId: string;
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly tier: 2 | 3;
    readonly activeUnitId?: string;
    readonly unitsDoneSinceAssess?: number;
  },
): SqliteStateStore {
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(opts.workspaceRoot, store);
  state.latchSessionRun(opts.sessionId, opts.runId, opts.workspaceRoot, opts.tier);
  store.createRun({
    runId: opts.runId,
    workspaceRoot: opts.workspaceRoot,
    ownerSessionId: opts.sessionId,
    ownerPid: process.pid,
    leaseMs: 60_000,
    tier: opts.tier,
    state: 'EXECUTING',
    originalObjective: 'Implement feature safely',
    baseCommitSha: 'abcdef1234567890',
  });
  store.updateRunFields(opts.runId, {
    activeUnitId: opts.activeUnitId ?? 'U-1',
    objectiveRevision: 2,
    ...(opts.unitsDoneSinceAssess !== undefined
      ? { unitsDoneSinceAssess: opts.unitsDoneSinceAssess }
      : {}),
  });
  store.upsertRequirements(opts.runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Core behavior', revisionIntroduced: 1 },
    { reqId: 'REQ-2', kind: 'EDGE', status: 'active', statement: 'Edge handling', revisionIntroduced: 2 },
  ]);
  store.upsertUnits(opts.runId, [
    {
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Core task', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'],
      retryRung: 0, status: 'done', commitSha: '1111111',
    },
    {
      unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false,
      title: 'Edge task', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'],
      retryRung: 0, status: 'in_progress', commitSha: null,
    },
  ]);
  store.upsertOracles(opts.runId, [
    {
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'],
      proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    },
    {
      oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'run'],
      proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null,
    },
  ]);
  return store;
}

const cleanupStates: BerrycodeRuntimeState[] = [];
const cleanupKeys: string[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) {
    cleanupStates.pop()?.disposeAllStores();
  }
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  while (cleanupKeys.length > 0) {
    const key = cleanupKeys.pop()!;
    const bucket = retainerMap?.get(key);
    if (bucket) {
      bucket.state.disposeAllStores();
      retainerMap?.delete(key);
    }
  }
});

describe('prompt-context bridge', () => {
  it('guarantees 0 B output, zero SQLite access, and P99 < 5.0ms over 1,000 T0/T1 calls', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const summarySpy = vi.spyOn(service, 'getActiveRunSummary');
    const { ctx, getRegistered } = createPromptMockContext();

    attachPromptContextBridge(ctx, service, state, {});
    const reg = getRegistered();
    expect(reg).toBeDefined();
    expect(reg?.name).toBe('berrycode-capsule');
    expect(reg?.order).toBe(20);
    expect(reg?.interpolate).toBe(false);

    const idleAgent: DshAgent = { id: 'agent-main', sessionId: 'sess-t0', parentId: null };
    const samplesMs: number[] = [];
    for (let i = 0; i < 1_000; i += 1) {
      const start = performance.now();
      const out = reg!.text(idleAgent);
      samplesMs.push(performance.now() - start);
      expect(out).toBe('');
      expect(capsuleBytes(out)).toBe(0);
    }

    samplesMs.sort((a, b) => a - b);
    const p99 = samplesMs[Math.floor(samplesMs.length * 0.99)] ?? 0;
    expect(p99).toBeLessThan(5.0);
    expect(summarySpy).not.toHaveBeenCalled();
  });

  it('returns 0 B for subagents (parentId !== null) and when state.ablated is true', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const summarySpy = vi.spyOn(service, 'getActiveRunSummary');
    seedActiveRun(state, {
      sessionId: 'sess-active',
      runId: 'run-t2',
      workspaceRoot: '/tmp/ws-subagent',
      tier: 2,
    });
    const { ctx, getRegistered } = createPromptMockContext();

    attachPromptContextBridge(ctx, service, state, {});
    const textFn = getRegistered()!.text;

    // Subagent with truthy parentId never receives main capsule even if sessionId matches active run
    const subagent: DshAgent = { id: 'agent-sub', sessionId: 'sess-active', parentId: 'agent-main' };
    expect(textFn(subagent)).toBe('');
    expect(summarySpy).not.toHaveBeenCalled();

    // Ablated mode suppresses capsule completely with zero SQLite queries
    state.ablated = true;
    const rootAgent: DshAgent = { id: 'agent-main', sessionId: 'sess-active', parentId: null };
    expect(textFn(rootAgent)).toBe('');
    expect(summarySpy).not.toHaveBeenCalled();

    // Re-enabling restores active capsule
    state.ablated = false;
    expect(textFn(rootAgent)).toMatch(/^\[BERRY T2\|EXECUTING\|/);
    expect(summarySpy).toHaveBeenCalledTimes(1);
  });

  it('compiles pure-data T2/T3 capsule <= 260 B by default and <= 420 B when verboseCapsule is true', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    seedActiveRun(state, {
      sessionId: 'sess-t2',
      runId: 'run-t2',
      workspaceRoot: '/tmp/ws-t2',
      tier: 2,
      activeUnitId: 'U-2',
    });
    seedActiveRun(state, {
      sessionId: 'sess-t3',
      runId: 'run-t3',
      workspaceRoot: '/tmp/ws-t3',
      tier: 3,
      activeUnitId: 'U-'.padEnd(320, 'x'),
      unitsDoneSinceAssess: 4,
    });

    // Default pure-data mode (<= 260 B)
    const defaultHost = createPromptMockContext();
    attachPromptContextBridge(defaultHost.ctx, service, state, {});
    const defaultReg = defaultHost.getRegistered()!;
    expect(defaultReg.interpolate).toBe(false);

    const t2Capsule = defaultReg.text({ id: 'a2', sessionId: 'sess-t2', parentId: null });
    expect(t2Capsule).toBe('[BERRY T2|EXECUTING|r2|e0|u=U-2|req=1/2|stale=0|assess=ok]');
    expect(capsuleBytes(t2Capsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
    expect(t2Capsule).not.toContain('hint=');

    const t3Capsule = defaultReg.text({ id: 'a3', sessionId: 'sess-t3', parentId: null });
    expect(t3Capsule.startsWith('[BERRY T3|EXECUTING|')).toBe(true);
    expect(t3Capsule.endsWith(']')).toBe(true);
    expect(capsuleBytes(t3Capsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);

    // Verbose mode (<= 420 B) includes action hint and assessDue=true for T3
    const verboseConfig: DshPluginConfig = { verboseCapsule: true, periodicAssessInterval: 4 };
    const verboseHost = createPromptMockContext();
    attachPromptContextBridge(verboseHost.ctx, service, state, verboseConfig);
    const verboseText = verboseHost.getRegistered()!.text;

    const t2Verbose = verboseText({ id: 'a2', sessionId: 'sess-t2', parentId: null });
    expect(t2Verbose).toContain('|hint=');
    expect(capsuleBytes(t2Verbose)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);

    // T3 with short unitId confirms assess=due and hint
    state.stores.get('/tmp/ws-t3')!.updateRunFields('run-t3', { activeUnitId: 'U-9' });
    const t3Verbose = verboseText({ id: 'a3', sessionId: 'sess-t3', parentId: null });
    expect(t3Verbose).toContain('assess=due');
    expect(t3Verbose).toContain('berry_step(assess)');
    expect(capsuleBytes(t3Verbose)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);

    // T3 with oversized unitId still strictly respects <= 420 B ceiling
    state.stores.get('/tmp/ws-t3')!.updateRunFields('run-t3', { activeUnitId: 'U-'.padEnd(500, 'y') });
    const t3VerboseTruncated = verboseText({ id: 'a3', sessionId: 'sess-t3', parentId: null });
    expect(capsuleBytes(t3VerboseTruncated)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);
    expect(t3VerboseTruncated.endsWith(']')).toBe(true);
  });

  it('PC-01: aligns assessDue with staleOracles on T2/T3 and returns empty string on DB errors', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const storeT2 = seedActiveRun(state, { sessionId: 'sess-pc01-t2', runId: 'run-pc01-t2', workspaceRoot: '/tmp/ws-pc01-t2', tier: 2 });
    const storeT3 = seedActiveRun(state, { sessionId: 'sess-pc01-t3', runId: 'run-pc01-t3', workspaceRoot: '/tmp/ws-pc01-t3', tier: 3, unitsDoneSinceAssess: 1 });
    storeT2.upsertOracles('run-pc01-t2', [{ oracleId: 'O-stale', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'stale_by_ripple', dirtyEpoch: 2, provenEpoch: 1, lastExitCode: 0 }]);
    storeT3.upsertOracles('run-pc01-t3', [{ oracleId: 'O-stale', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest'], proofStatus: 'stale_by_ripple', dirtyEpoch: 2, provenEpoch: 1, lastExitCode: 0 }]);

    const host = createPromptMockContext();
    attachPromptContextBridge(host.ctx, service, state, { periodicAssessInterval: 8 });
    const textFn = host.getRegistered()!.text;

    expect(textFn({ id: 'a2', sessionId: 'sess-pc01-t2', parentId: null })).toContain('stale=1|assess=due');
    expect(textFn({ id: 'a3', sessionId: 'sess-pc01-t3', parentId: null })).toContain('stale=1|assess=due');

    // Non-tamper DB error from getActiveRunSummary degrades to '' without throwing
    vi.spyOn(service, 'getActiveRunSummary').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    expect(() => textFn({ id: 'a3', sessionId: 'sess-pc01-t3', parentId: null })).not.toThrow();
    expect(textFn({ id: 'a3', sessionId: 'sess-pc01-t3', parentId: null })).toBe('');
  });

  it('PC-02: disposes inner systemPrompt.context handle on bridge teardown and on inject re-fire', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const innerDisposers: Array<ReturnType<typeof vi.fn>> = [];
    let injectCb: ((subCtx: DshContext) => void) | undefined;
    const outerDispose = vi.fn();
    const systemPrompt: DshSystemPromptService = {
      context: () => {
        const d = vi.fn();
        innerDisposers.push(d);
        return d;
      },
    };
    const ctx = {
      systemPrompt,
      get: (name: string) => (name === 'systemPrompt' ? systemPrompt : undefined),
      inject: (_deps: readonly string[], cb: (subCtx: DshContext) => void) => {
        injectCb = cb;
        cb(ctx);
        return outerDispose;
      },
    } as unknown as DshContext;

    const dispose = attachPromptContextBridge(ctx, service, state, {});
    expect(innerDisposers).toHaveLength(1);
    expect(innerDisposers[0]).not.toHaveBeenCalled();

    // Re-firing inject (HMR/service reload) disposes prior inner registration before replacing it
    injectCb!(ctx);
    expect(innerDisposers).toHaveLength(2);
    expect(innerDisposers[0]).toHaveBeenCalledTimes(1);
    expect(innerDisposers[1]).not.toHaveBeenCalled();

    // Disposing bridge invokes both inner and outer disposers even if inner throws
    innerDisposers[1]!.mockImplementation(() => { throw new Error('inner dispose boom'); });
    expect(() => { if (typeof dispose === 'function') dispose(); }).not.toThrow();
    expect(innerDisposers[1]).toHaveBeenCalledTimes(1);
    expect(outerDispose).toHaveBeenCalledTimes(1);

    // Late inject callback after bridge disposal disposes immediately
    injectCb!(ctx);
    expect(innerDisposers).toHaveLength(3);
    expect(innerDisposers[2]).toHaveBeenCalledTimes(1);
  });
});

describe('hmr-retainer bridge', () => {
  it('evaluates isHmrReplacement accurately across explicit reasons and DSH 0.2.2-rc.5 fiber/registry checks', () => {
    const callback = function berrycodePlugin() {};
    const ctxHasCb = createHmrMockContext({ has: (cb) => cb === callback }).ctx;
    const ctxMissingCb = createHmrMockContext({ has: () => false }).ctx;
    const ctxNoRegistry = createHmrMockContext().ctx;

    expect(isHmrReplacement(ctxHasCb, undefined, callback)).toBe(false);
    expect(isHmrReplacement(ctxHasCb, { uid: null, reason: 'replacement' }, callback)).toBe(true);
    expect(isHmrReplacement(ctxMissingCb, { uid: 42, reason: 'removal' }, callback)).toBe(false);
    expect(isHmrReplacement(ctxHasCb, { uid: 7 }, callback)).toBe(true);
    expect(isHmrReplacement(ctxMissingCb, { uid: null }, callback)).toBe(true);
    expect(isHmrReplacement(ctxHasCb, { uid: null }, callback)).toBe(false);
    expect(isHmrReplacement(ctxNoRegistry, { uid: null }, callback)).toBe(false);
    expect(isHmrReplacement(ctxHasCb, { uid: undefined }, callback)).toBe(false);
    expect(isHmrReplacement(ctxNoRegistry, { uid: undefined }, callback)).toBe(false);
  });

  it('preserves amend tokens, childPolicies, open SqliteStateStore, and AbortController on HMR replacement', () => {
    const pluginKey = 'test-hmr-replacement';
    cleanupKeys.push(pluginKey);
    const pluginCallback = function berrycodePluginV1() {};
    const bucket = acquireRetainedState(pluginKey);

    // Verify module-independent global Symbol slot reuse
    expect(acquireRetainedState(pluginKey)).toBe(bucket);
    const globalMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket>>)[HMR_RETAINER_SYMBOL];
    expect(globalMap.get(pluginKey)).toBe(bucket);

    // Populate runtime state & open SQLite store & AbortController
    const amendToken = bucket.state.issueHumanAmendToken('run-hmr', 'Expand scope');
    bucket.state.childPolicies.set('child-agent-1', 'readonly');
    const store = seedActiveRun(bucket.state, {
      sessionId: 'sess-hmr',
      runId: 'run-hmr',
      workspaceRoot: '/tmp/ws-hmr',
      tier: 3,
    });
    const controller = new AbortController();
    bucket.abortControllers.set('wf-1', controller);

    // Attach retainer and simulate HMR 'replacement' followed by effect cleanup
    const host = createHmrMockContext({ has: () => false });
    attachHmrRetainer(host.ctx, pluginCallback, bucket, pluginKey);

    // Unrelated plugin removal must be ignored
    host.emitPlugin({ uid: null, callback: () => {}, reason: 'removal' });
    // Our plugin HMR replacement (explicit reason + effect disposal)
    host.emitPlugin({ uid: null, callback: pluginCallback, reason: 'replacement' });
    host.runEffectCleanups();

    // Everything remains intact and reusable by the reloaded plugin instance
    const reloadedBucket = acquireRetainedState(pluginKey);
    expect(reloadedBucket).toBe(bucket);
    expect(reloadedBucket.state.pendingHumanAmendTokens.get('run-hmr')).toEqual(amendToken);
    expect(reloadedBucket.state.childPolicies.get('child-agent-1')).toBe('readonly');
    expect(reloadedBucket.state.stores.get('/tmp/ws-hmr')).toBe(store);
    expect(store.getActiveRun('/tmp/ws-hmr')?.runId).toBe('run-hmr');
    expect(controller.signal.aborted).toBe(false);
    expect(reloadedBucket.abortControllers.get('wf-1')).toBe(controller);
  });

  it('aborts controllers, disposes SQLite stores, and clears the retained slot on true removal', () => {
    const pluginKey = 'test-hmr-removal';
    cleanupKeys.push(pluginKey);
    const pluginCallback = function berrycodePluginRemove() {};
    const bucket = acquireRetainedState(pluginKey);

    bucket.state.issueHumanAmendToken('run-rm', 'Pending human amend');
    bucket.state.issueHumanDebtRetireToken('run-rm', 'debt-1');
    bucket.state.childPolicies.set('child-agent-rm', 'r1_r4');
    const store = seedActiveRun(bucket.state, {
      sessionId: 'sess-rm',
      runId: 'run-rm',
      workspaceRoot: '/tmp/ws-rm',
      tier: 2,
    });
    const controller1 = new AbortController();
    const controller2 = new AbortController();
    bucket.abortControllers.set('job-1', controller1);
    bucket.abortControllers.set('job-2', controller2);

    const host = createHmrMockContext({ has: (cb) => cb === pluginCallback });
    attachHmrRetainer(host.ctx, pluginCallback, bucket, pluginKey);

    // Simulate true plugin removal followed by effect cleanup
    host.emitPlugin({ uid: null, runtime: { callback: pluginCallback }, reason: 'removal' });
    host.runEffectCleanups();

    // Controllers aborted and cleared
    expect(controller1.signal.aborted).toBe(true);
    expect(controller2.signal.aborted).toBe(true);
    expect(bucket.abortControllers.size).toBe(0);

    // SQLite store closed and maps cleared
    expect(bucket.state.stores.size).toBe(0);
    expect(() => store.getActiveRun('/tmp/ws-rm')).toThrow();
    expect(bucket.state.pendingHumanAmendTokens.size).toBe(0);
    expect(bucket.state.pendingHumanDebtTokens.size).toBe(0);
    expect(bucket.state.childPolicies.size).toBe(0);

    // Retained slot cleared; re-acquiring creates a fresh bucket
    const globalMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket>>)[HMR_RETAINER_SYMBOL];
    expect(globalMap.has(pluginKey)).toBe(false);
    const freshBucket = acquireRetainedState(pluginKey);
    expect(freshBucket).not.toBe(bucket);
    expect(freshBucket.state).not.toBe(bucket.state);
  });

  it('handles Cordis fiber uid/registry checks without explicit reason and effect-only removal', () => {
    const pluginKey = 'test-hmr-cordis-implicit';
    cleanupKeys.push(pluginKey);
    const pluginCallback = function berrycodeImplicit() {};
    const bucket = acquireRetainedState(pluginKey);
    const controller = new AbortController();
    bucket.abortControllers.set('run-implicit', controller);

    // 1. Replacement inferred via non-null fiber.uid (no reason field)
    const host1 = createHmrMockContext({ has: (cb) => cb === pluginCallback });
    attachHmrRetainer(host1.ctx, pluginCallback, bucket, pluginKey);
    host1.emitPlugin({ uid: 99, callback: pluginCallback });
    host1.runEffectCleanups();
    expect(controller.signal.aborted).toBe(false);
    expect(acquireRetainedState(pluginKey)).toBe(bucket);

    // 2. Effect cleanup without any replacement fiber disposes as true removal
    const host2 = createHmrMockContext({ has: (cb) => cb === pluginCallback });
    attachHmrRetainer(host2.ctx, pluginCallback, bucket, pluginKey);
    host2.runEffectCleanups();
    expect(controller.signal.aborted).toBe(true);
    expect(acquireRetainedState(pluginKey)).not.toBe(bucket);
  });
});
