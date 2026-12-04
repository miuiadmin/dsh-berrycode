import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { capsuleBytes, type RunProjectionSummary } from '@berrycode/core';
import { ContextPrewarmerEngine, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUBAGENT_PREWARM_MAX_BYTES,
  disarmOwnedGoalForPlanning,
  dispatchFreshSubagent,
  ensureRunGoalDriver,
  releaseRunGoal,
} from '../src/bridges/goal-subagent.js';
import type { DshAgent, DshContext, DshGoalsService, DshLlmService, DshSubagentsService } from '../src/dsh-types.js';
import {
  BERRYCODE_PROJECTION_ID,
  attachSessionProjection,
  emitProjectionUpdate,
} from '../src/projection.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';

interface RegisteredProjectionSpec {
  readonly id?: string;
  readonly name?: string;
  readonly project?: (session: unknown) => unknown;
}

const cleanupStates: BerrycodeRuntimeState[] = [];
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupDirs.length > 0) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'berrycode-goal-proj-'));
  cleanupDirs.push(dir);
  return dir;
}

function createHostMockContext(services: {
  readonly goals?: DshGoalsService;
  readonly subagents?: DshSubagentsService;
  readonly llm?: DshLlmService;
  readonly sessionProjections?: {
    readonly register?: (spec: RegisteredProjectionSpec) => Promise<(() => void) | void> | (() => void) | void;
    readonly appendPluginRecord?: (session: unknown, kind: string, payload: unknown) => Promise<void> | void;
  };
  readonly agentPresets?: { readonly serviceFor?: <T = unknown>(agent: DshAgent | undefined, name: string) => T | undefined };
} = {}): DshContext {
  const map: Record<string, unknown> = {
    ...(services.goals ? { goals: services.goals } : {}),
    ...(services.subagents ? { subagents: services.subagents } : {}),
    ...(services.llm ? { llm: services.llm } : {}),
    ...(services.sessionProjections ? { sessionProjections: services.sessionProjections } : {}),
    ...(services.agentPresets ? { agentPresets: services.agentPresets } : {}),
  };
  const ctx = {
    ...map,
    get: <T = unknown>(name: string): T | undefined => map[name] as T | undefined,
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      if (deps.every((d) => map[d] !== undefined)) void callback(ctx);
      return () => {};
    },
    on: () => () => {},
    plugin: () => undefined,
  } as unknown as DshContext;
  return ctx;
}

function seedActiveRun(
  state: BerrycodeRuntimeState,
  opts: {
    readonly sessionId: string;
    readonly runId: string;
    readonly workspaceRoot: string;
    readonly tier: 2 | 3;
    readonly activeUnitId?: string;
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
    originalObjective: 'Build resilient Berrycode bridge',
    baseCommitSha: 'abcdef1234567890',
  });
  store.updateRunFields(opts.runId, { activeUnitId: opts.activeUnitId ?? 'U-1', objectiveRevision: 1 });
  store.upsertRequirements(opts.runId, [
    { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Ship core behavior', revisionIntroduced: 1 },
    { reqId: 'REQ-2', kind: 'EDGE', status: 'active', statement: 'Handle edge case', revisionIntroduced: 1 },
  ]);
  store.upsertUnits(opts.runId, [
    {
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Core unit', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'],
      retryRung: 0, status: 'done', commitSha: '1111111',
    },
    {
      unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false,
      title: 'Edge unit', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'],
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
      proofStatus: 'stale_by_ripple', dirtyEpoch: 1, provenEpoch: 0, lastExitCode: 0,
    },
  ]);
  return store;
}

describe('goal-subagent bridge', () => {
  it('disarms only the owned goal during replanning and rearms it without creating a new goal', async () => {
    const agent: DshAgent = { id: 'r2-agent', sessionId: 'r2-session' };
    const input = { runId: 'revised-run-owned-goal', objective: 'Adjust the feature' };
    let live = { id: 'owned-goal', revision: 1, phase: 'active', activation: 'armed' };
    const create = vi.fn(() => live);
    const get = vi.fn(() => live);
    const disarm = vi.fn(() => { live = { ...live, activation: 'disarmed' }; });
    const resume = vi.fn((_agent: DshAgent, ref: { id: string; revision: number }) => {
      expect(ref).toEqual({ id: 'owned-goal', revision: 1 });
      live = { ...live, activation: 'armed', revision: 2 };
      return live;
    });
    const ctx = createHostMockContext({ goals: { create, get, disarm, resume } });
    expect((await ensureRunGoalDriver(ctx, agent, input)).driver).toBe('goals');
    await disarmOwnedGoalForPlanning(ctx, agent, 'some-unrelated-run');
    expect(disarm).not.toHaveBeenCalled();
    await disarmOwnedGoalForPlanning(ctx, agent, input.runId);
    expect(live.activation).toBe('disarmed');
    expect((await ensureRunGoalDriver(ctx, agent, input)).driver).toBe('goals');
    expect(live.activation).toBe('armed');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('ensureRunGoalDriver uses ctx.goals when available and falls back to agent.followup when absent', async () => {
    const createGoal = vi.fn(async (opts: { readonly objective: string; readonly sessionId?: string }) => ({
      id: 'goal-1',
      objective: opts.objective,
    }));
    const followup = vi.fn(async () => undefined);
    const agent: DshAgent = { id: 'agent-main', sessionId: 'sess-1', followup };

    // 1. Native goals service present
    const ctxWithGoals = createHostMockContext({ goals: { create: createGoal } });
    const withGoals = await ensureRunGoalDriver(ctxWithGoals, agent, {
      runId: 'run-1',
      objective: 'Ship UltraCode M2',
    });
    expect(withGoals.driver).toBe('goals');
    expect(withGoals.goal).toEqual({ id: 'goal-1', objective: 'Ship UltraCode M2' });
    expect(createGoal).toHaveBeenCalledWith({ objective: 'Ship UltraCode M2', sessionId: 'sess-1' });
    expect(followup).not.toHaveBeenCalled();

    // 2. Lean profile without goals service -> graceful agent.followup fallback
    const leanCtx = createHostMockContext();
    const withFollowup = await ensureRunGoalDriver(leanCtx, agent, {
      runId: 'run-2',
      objective: 'Continue without goals service',
    });
    expect(withFollowup).toEqual({ driver: 'followup' });
    expect(followup).toHaveBeenCalledTimes(1);
    expect(followup.mock.calls[0]?.[0]).toContain('run-2');
    expect(followup.mock.calls[0]?.[0]).toContain('Continue without goals service');

    // 3. Throwing goals + absent followup -> zero throw
    const brokenCtx = createHostMockContext({
      goals: { create: vi.fn(async () => { throw new Error('goals unavailable'); }) },
    });
    const noDriver = await ensureRunGoalDriver(brokenCtx, { id: 'agent-lean' }, {
      runId: 'run-3',
      objective: 'Safe no-op',
    });
    expect(noDriver).toEqual({ driver: 'none' });
  });

  it('ensureRunGoalDriver honors explicit sessionId and releaseRunGoal pauses safely without throwing', async () => {
    const create = vi.fn(async () => ({ id: 'goal-sid', revision: 2 }));
    const update = vi.fn(async () => undefined);
    const ctxNoGet = createHostMockContext({ goals: { create, update } });
    const created = await ensureRunGoalDriver(ctxNoGet, undefined, {
      runId: 'run-sid',
      objective: 'Explicit session goal',
      sessionId: 'sess-explicit',
    });
    expect(created.driver).toBe('goals');
    expect(create).toHaveBeenCalledWith({ objective: 'Explicit session goal', sessionId: 'sess-explicit' });

    // releaseRunGoal uses cached goalId/revision when goals.get is absent
    expect(await releaseRunGoal(ctxNoGet, undefined, 'run-sid', 'aborted')).toBe(true);
    expect(update).toHaveBeenCalledWith({ goalId: 'goal-sid', revision: 2, action: 'pause' });

    // releaseRunGoal prefers live goals.get when available
    const get = vi.fn(async () => ({ id: 'goal-live', revision: 5 }));
    const updateLive = vi.fn(async () => undefined);
    const ctxLive = createHostMockContext({ goals: { get, update: updateLive } });
    expect(await releaseRunGoal(ctxLive, { id: 'a1', sessionId: 'sess-live' }, 'run-live', 'abort')).toBe(true);
    expect(get).toHaveBeenCalledWith('sess-live');
    expect(updateLive).toHaveBeenCalledWith({ goalId: 'goal-live', revision: 5, action: 'pause' });

    // Missing goals service or throwing update -> zero throw, returns false
    expect(await releaseRunGoal(createHostMockContext(), undefined, 'run-none', 'abort')).toBe(false);
    const throwingCtx = createHostMockContext({
      goals: { update: vi.fn(async () => { throw new Error('boom'); }) },
    });
    expect(await releaseRunGoal(throwingCtx, undefined, 'run-err', 'abort')).toBe(false);
  });

  it('dispatchFreshSubagent routes firefighting/high-risk to frontier, degrades to inherit on single-family, and registers child policies', async () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    state.latchSessionRun('sess-root', 'run-route', '/tmp/ws-route', 3);
    const parentAgent: DshAgent = { id: 'agent-root', sessionId: 'sess-root', workspaceRoot: '/tmp/ws-route' };

    const startActivation = vi.fn(async () => ({ id: 'child-ff', sessionId: 'sess-child-ff' }));
    const multiFamilyCtx = createHostMockContext({
      llm: { listProviders: vi.fn(async () => ['mock']), listModels: vi.fn(async (p?: string) => (p === 'mock' ? ['claude-3.7-sonnet', 'gpt-5', 'deepseek-r1'] : [])) },
      subagents: { startActivation },
    });

    // Firefighting -> frontier + preferOrthogonalFamily: true + readonly policy
    const ffRes = await dispatchFreshSubagent(
      multiFamilyCtx,
      { state },
      {
        runId: 'run-route',
        unitId: 'U-ff',
        phase: 'firefighting',
        touchedPaths: ['src/auth/verify.ts'],
        mechanical: false,
        prompt: 'Investigate auth regression',
        parentAgent,
        readOnly: true,
      },
    );
    expect(ffRes.route.selection).toBe('frontier');
    expect(ffRes.route.preferOrthogonalFamily).toBe(true);
    expect(ffRes.prewarmBytes).toBe(0);
    expect(startActivation).toHaveBeenCalledWith({
      prompt: 'Investigate auth regression',
      maxDepth: 1,
      parent: parentAgent,
      agentOptions: { provider: 'mock', model: 'claude-3.7-sonnet', selection: 'frontier', preferOrthogonalFamily: true },
    });
    expect(state.childPolicies.get('child-ff')).toBe('readonly');
    expect(state.childPolicies.get('sess-child-ff')).toBe('readonly');
    expect(state.childToRootSession.get('child-ff')).toBe('sess-root');
    expect(state.childToRootSession.get('sess-child-ff')).toBe('sess-root');

    // High-risk path execution -> frontier, default write policy r1_r4
    startActivation.mockResolvedValueOnce({ id: 'child-hr', sessionId: 'sess-child-hr' });
    const hrRes = await dispatchFreshSubagent(
      multiFamilyCtx,
      { state },
      {
        runId: 'run-route',
        unitId: 'U-hr',
        phase: 'execution',
        touchedPaths: ['src/crypto/signer.ts'],
        mechanical: true,
        prompt: 'Update signer',
        parentAgent,
      },
    );
    expect(hrRes.route.selection).toBe('frontier');
    expect(hrRes.route.preferOrthogonalFamily).toBe(false);
    expect(state.childPolicies.get('child-hr')).toBe('r1_r4');
    expect(state.childToRootSession.get('child-hr')).toBe('sess-root');

    // Single-family environment -> degrades to inherit with empty agentOptions
    const singleStart = vi.fn(async () => ({ id: 'child-single' }));
    const singleFamilyCtx = createHostMockContext({
      llm: { listProviders: vi.fn(async () => ['mock']), listModels: vi.fn(async (p?: string) => (p === 'mock' ? ['deepseek-chat', 'deepseek-reasoner'] : [])) },
      subagents: { startActivation: singleStart },
    });
    const singleRes = await dispatchFreshSubagent(
      singleFamilyCtx,
      { state, config: { economyMechanical: true } },
      {
        runId: 'run-route',
        unitId: 'U-single',
        phase: 'firefighting',
        touchedPaths: ['src/fsm/core.ts'],
        mechanical: false,
        prompt: 'Fix state machine edge',
        parentAgent,
      },
    );
    expect(singleRes.route.selection).toBe('inherit');
    expect(singleRes.route.preferOrthogonalFamily).toBe(false);
    expect(singleStart).toHaveBeenCalledWith({
      prompt: 'Fix state machine edge',
      maxDepth: 1,
      parent: parentAgent,
      agentOptions: {},
    });
    expect(state.childPolicies.get('child-single')).toBe('r1_r4');
    expect(state.childToRootSession.get('child-single')).toBe('sess-root');
  });

  it('dispatchFreshSubagent injects <= 2,200 B prewarm pack from ContextPrewarmerEngine without touching main prompt', async () => {
    const repoRoot = createTempWorkspace();
    fs.mkdirSync(path.join(repoRoot, 'src', 'billing'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'billing', 'ledger.ts'),
      'export function computeInvoiceTotal(cents: number): number { return cents; }\nexport interface InvoiceRow { id: string; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'src', 'billing', 'helper.ts'),
      'export const BILLING_CURRENCY = "USD";\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoRoot, 'docs', 'BILLING.md'),
      '# Billing Spec\n\nType: standard\nStatus: current\nVersion: 1.0.0\n\nBody.\n',
      'utf8',
    );

    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const store = seedActiveRun(state, {
      sessionId: 'sess-prewarm',
      runId: 'run-prewarm',
      workspaceRoot: repoRoot,
      tier: 3,
    });
    store.upsertLedgerNote(repoRoot, {
      noteId: 'dec-billing-1',
      kind: 'decision',
      scopePath: 'src/billing/ledger.ts',
      title: 'billing rounding',
      summary: 'Always use integer minor units for billing ledger calculations.',
      status: 'active',
    });

    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
    prewarmer.recordGreenExports(repoRoot, ['src/billing/ledger.ts']);

    const capturedPrompts: string[] = [];
    const startActivation = vi.fn(async (opts: { readonly prompt?: string }) => {
      capturedPrompts.push(opts.prompt ?? '');
      return { id: 'child-prewarm', sessionId: 'sess-child-pw' };
    });
    const ctx = createHostMockContext({
      llm: { listProviders: vi.fn(async () => ['mock']), listModels: vi.fn(async (p?: string) => (p === 'mock' ? ['claude-sonnet', 'gpt-5'] : [])) },
      subagents: { startActivation },
    });
    const parentAgent: DshAgent = { id: 'main-agent', sessionId: 'sess-prewarm', workspaceRoot: repoRoot };

    const res = await dispatchFreshSubagent(
      ctx,
      { state, prewarmer },
      {
        runId: 'run-prewarm',
        unitId: 'U-billing',
        phase: 'execution',
        touchedPaths: ['src/billing/ledger.ts'],
        mechanical: false,
        prompt: 'Implement tax calculation in ledger.ts',
        parentAgent,
      },
    );

    expect(res.prewarmBytes).toBeGreaterThan(0);
    expect(res.prewarmBytes).toBeLessThanOrEqual(SUBAGENT_PREWARM_MAX_BYTES);
    expect(capturedPrompts).toHaveLength(1);
    const fullPrompt = capturedPrompts[0]!;
    expect(fullPrompt).toContain('[L1 Reuse Catalog]');
    expect(fullPrompt).toContain('computeInvoiceTotal');
    expect(fullPrompt).toContain('[Prewarm Context]');
    expect(fullPrompt).toContain('docs/BILLING.md');
    expect(fullPrompt.endsWith('Implement tax calculation in ledger.ts')).toBe(true);
    const prefix = fullPrompt.slice(0, fullPrompt.lastIndexOf('\n\nImplement tax calculation in ledger.ts'));
    expect(capsuleBytes(prefix)).toBeLessThanOrEqual(SUBAGENT_PREWARM_MAX_BYTES);
    // Zero main-agent prompt contamination (no systemPrompt service called/created)
    expect(ctx.get('systemPrompt')).toBeUndefined();
  });
});

describe('session projection bridge', () => {
  it('registers dsh-berrycode projection returning null on T0/T1 and accurate RunProjectionSummary on T2/T3', async () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);

    let registeredSpec: RegisteredProjectionSpec | undefined;
    const innerDispose = vi.fn();
    const register = vi.fn(async (spec: RegisteredProjectionSpec) => {
      registeredSpec = spec;
      return innerDispose;
    });
    const appendPluginRecord = vi.fn(async () => undefined);
    const ctx = createHostMockContext({ sessionProjections: { register, appendPluginRecord } });

    const dispose = attachSessionProjection(ctx, service, state);
    // Allow async inject callback to register
    await Promise.resolve();
    await Promise.resolve();

    expect(register).toHaveBeenCalledTimes(1);
    expect(registeredSpec?.id).toBe(BERRYCODE_PROJECTION_ID);
    expect(typeof registeredSpec?.project).toBe('function');

    // T0 (unregistered session) -> null (zero Dock)
    expect(registeredSpec!.project!('sess-t0')).toBeNull();

    // T1 (latched tier 1) -> null (zero Dock)
    state.latchSessionRun('sess-t1', 'run-t1', '/tmp/ws-t1', 1);
    expect(registeredSpec!.project!('sess-t1')).toBeNull();

    // Active T3 run -> accurate RunProjectionSummary (string & object session forms + child session)
    seedActiveRun(state, {
      sessionId: 'sess-t3',
      runId: 'run-t3',
      workspaceRoot: '/tmp/ws-t3',
      tier: 3,
      activeUnitId: 'U-2',
    });
    state.childToRootSession.set('sess-t3-child', 'sess-t3');

    const expectedSummary: RunProjectionSummary = {
      runId: 'run-t3',
      tier: 3,
      state: 'EXECUTING',
      outcome: null,
      objectiveRevision: 1,
      workspaceTreeEpoch: 0,
      activeUnitId: 'U-2',
      provenReqs: 1,
      totalReqs: 2,
      staleOracles: 1,
      pauseReason: null,
      assessDue: true,
    };
    expect(registeredSpec!.project!('sess-t3')).toEqual(expectedSummary);
    expect(registeredSpec!.project!({ id: 'sess-t3' })).toEqual(expectedSummary);
    expect(registeredSpec!.project!('sess-t3-child')).toEqual(expectedSummary);

    // Ablated mode suppresses projection
    state.ablated = true;
    expect(registeredSpec!.project!('sess-t3')).toBeNull();
    state.ablated = false;

    // emitProjectionUpdate calls appendPluginRecord cleanly
    const emitted = await emitProjectionUpdate(ctx, 'sess-t3', expectedSummary);
    expect(emitted).toBe(true);
    expect(appendPluginRecord).toHaveBeenCalledWith('sess-t3', BERRYCODE_PROJECTION_ID, expectedSummary);

    // Disposing tears down registered projection
    if (typeof dispose === 'function') dispose();
    expect(innerDispose).toHaveBeenCalledTimes(1);
  });

  it('emitProjectionUpdate gracefully no-ops when headless/sessionProjections is absent', async () => {
    const headlessCtx = createHostMockContext();
    const emitted = await emitProjectionUpdate(headlessCtx, 'sess-headless', null);
    expect(emitted).toBe(false);

    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    expect(() => attachSessionProjection(headlessCtx, service, state)).not.toThrow();
  });

  it('PR-01: short-circuits T0/T1 without DB access, catches DB errors, and honors custom periodicAssessInterval', async () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const summarySpy = vi.spyOn(service, 'getActiveRunSummary');

    let specLow: RegisteredProjectionSpec | undefined;
    let specHigh: RegisteredProjectionSpec | undefined;
    const ctxLow = createHostMockContext({ sessionProjections: { register: async (s) => { specLow = s; return () => {}; } } });
    const ctxHigh = createHostMockContext({ sessionProjections: { register: async (s) => { specHigh = s; return () => {}; } } });
    attachSessionProjection(ctxLow, service, state, { periodicAssessInterval: 2 });
    attachSessionProjection(ctxHigh, service, state, { periodicAssessInterval: 6 });
    await Promise.resolve();
    await Promise.resolve();

    // T0/T1 latched sessions never call service.getActiveRunSummary
    const store = seedActiveRun(state, { sessionId: 'sess-pr01', runId: 'run-pr01', workspaceRoot: '/tmp/ws-pr01', tier: 3 });
    state.latchSessionRun('sess-pr01-t1', 'run-pr01-t1', '/tmp/ws-pr01', 1);
    expect(specLow!.project!('sess-pr01-t1')).toBeNull();
    expect(specLow!.project!('sess-pr01-t0')).toBeNull();
    expect(summarySpy).not.toHaveBeenCalled();

    // Clear stale oracle so assessDue depends solely on unitsDoneSinceAssess vs periodicAssessInterval
    store.upsertOracles('run-pr01', [{ oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest'], proofStatus: 'proven', dirtyEpoch: 1, provenEpoch: 1, lastExitCode: 0 }]);
    store.updateRunFields('run-pr01', { unitsDoneSinceAssess: 4 });

    // Interval 2 -> due (4 >= 2); Interval 6 -> not due (4 < 6) despite service default 4
    expect((specLow!.project!('sess-pr01') as RunProjectionSummary | null)?.assessDue).toBe(true);
    expect((specHigh!.project!('sess-pr01') as RunProjectionSummary | null)?.assessDue).toBe(false);

    // Lower threshold (unitsDoneSinceAssess=2 with interval=2) flips assessDue=true
    store.updateRunFields('run-pr01', { unitsDoneSinceAssess: 2 });
    expect((specLow!.project!('sess-pr01') as RunProjectionSummary | null)?.assessDue).toBe(true);

    // Non-tamper DB error returns null without throwing
    summarySpy.mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    expect(() => specLow!.project!('sess-pr01')).not.toThrow();
    expect(specLow!.project!('sess-pr01')).toBeNull();
  });

  it('PR-02: disposes prior projection handle on sessionProjections reload and still runs outerDispose if innerDispose throws', async () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const innerDisposers: Array<ReturnType<typeof vi.fn>> = [];
    const outerDispose = vi.fn();
    let injectCb: ((subCtx: DshContext) => Promise<void>) | undefined;
    const sessionProjections = {
      register: async () => {
        const d = vi.fn();
        innerDisposers.push(d);
        return d;
      },
    };
    const ctx = {
      sessionProjections,
      get: (name: string) => (name === 'sessionProjections' ? sessionProjections : undefined),
      inject: (_deps: readonly string[], cb: (subCtx: DshContext) => Promise<void>) => {
        injectCb = cb;
        void cb(ctx);
        return outerDispose;
      },
    } as unknown as DshContext;

    const dispose = attachSessionProjection(ctx, service, state);
    await Promise.resolve();
    await Promise.resolve();
    expect(innerDisposers).toHaveLength(1);

    // Re-firing inject on reload disposes prior registration handle
    await injectCb!(ctx);
    expect(innerDisposers).toHaveLength(2);
    expect(innerDisposers[0]).toHaveBeenCalledTimes(1);
    expect(innerDisposers[1]).not.toHaveBeenCalled();

    // Throwing innerDispose must not skip outerDispose
    innerDisposers[1]!.mockImplementation(() => { throw new Error('inner boom'); });
    expect(() => { if (typeof dispose === 'function') dispose(); }).not.toThrow();
    expect(innerDisposers[1]).toHaveBeenCalledTimes(1);
    expect(outerDispose).toHaveBeenCalledTimes(1);
  });

  it('V011-P0-01/02: registers stateSchema & wire.viewSchema, resolves agents.get(id).session, uses appendPluginRecord with plugin: namespace, and matches both apply event types', async () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    let captured: Record<string, unknown> | undefined;
    const rawAppend = vi.fn();
    const liveSess = { id: 'sess-real', append: rawAppend };
    const ctx = {
      agents: { get: (id: string) => (id === 'sess-real' ? { id: 'sess-real', session: liveSess } : undefined), list: () => [] },
      sessionProjections: { register: async (spec: Record<string, unknown>) => { captured = spec; return { dispose: () => {} }; } },
      get: (name: string) => (name === 'agents' ? ctx.agents : name === 'sessionProjections' ? ctx.sessionProjections : undefined),
      inject: (_deps: readonly string[], cb: (c: DshContext) => void | Promise<void>) => { void cb(ctx as unknown as DshContext); return () => {}; },
    } as unknown as DshContext;

    attachSessionProjection(ctx, service, state);
    await Promise.resolve();
    await Promise.resolve();

    const stateSchema = captured?.stateSchema as { parse: (v: unknown) => unknown } | undefined;
    const wire = captured?.wire as { view: (v: unknown) => unknown; viewSchema?: { parse: (v: unknown) => unknown } } | undefined;
    const applyFn = captured?.apply as ((prev: unknown, ev: { type?: string; data?: unknown }) => unknown) | undefined;
    expect(typeof stateSchema?.parse).toBe('function');
    expect(typeof wire?.viewSchema?.parse).toBe('function');

    const summary: RunProjectionSummary = {
      runId: 'r-real', tier: 3, state: 'EXECUTING', outcome: null, objectiveRevision: 1,
      workspaceTreeEpoch: 0, activeUnitId: 'U-1', provenReqs: 0, totalReqs: 1, staleOracles: 0, pauseReason: null, assessDue: false,
    };
    expect(stateSchema!.parse(null)).toBeNull();
    expect(stateSchema!.parse(summary)).toEqual(summary);
    expect(wire!.viewSchema!.parse(summary)).toEqual(summary);
    expect(() => stateSchema!.parse(123)).toThrow(TypeError);
    expect(() => wire!.viewSchema!.parse({})).toThrow(TypeError);
    expect(applyFn!(null, { type: 'plugin:dsh-berrycode/projection', data: summary })).toEqual(summary);
    expect(applyFn!(null, { type: 'berrycode/projection', data: summary })).toEqual(summary);

    const writer = vi.fn();
    expect(await emitProjectionUpdate(ctx, 'sess-real', summary, writer)).toBe(true);
    expect(writer).toHaveBeenCalledWith(liveSess, 'plugin:dsh-berrycode/projection', summary);
    expect(rawAppend).not.toHaveBeenCalled();
  });
});
