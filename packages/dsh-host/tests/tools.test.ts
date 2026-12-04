import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BerrycodeVerifierExt, OracleExecutionReceipt } from '@berrycode/core';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DshContext, DshToolDefinition, DshToolExecution, DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl } from '../src/service.js';
import { acceptNativeClarification, acceptTextClarification, type ClarificationView } from '../src/tiered-clarification.js';
import { createBerryToolDefinitions, registerBerryTools, type ToolHostHooks } from '../src/tools.js';
import { hasUnitTargetStub } from '../src/v2-tool-gates.js';
import { seedClosedClarification } from './clarification-fixture.js';

const cleanupPaths: string[] = [];
const cleanupStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix = 'berry-tools-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function parseBody(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

function makeExec(name: string, sessionId: string, args: Record<string, unknown> = {}): DshToolExecution {
  return { token: `tok-${Math.random().toString(36).slice(2)}`, name, arguments: args, sessionId, agent: { id: `agent-${sessionId}`, sessionId } };
}

function setupHarness(opts: { tier?: 2 | 3; runId?: string; sessionId?: string; dbPath?: string; workspaceRoot?: string; baseCommitSha?: string; hooks?: ToolHostHooks; state?: 'SCOPING' | 'EXECUTING' } = {}) {
  const workspaceRoot = opts.workspaceRoot ?? makeTempDir('berry-ws-');
  const dbPath = opts.dbPath ?? ':memory:';
  const sessionId = opts.sessionId ?? 'sess-main';
  const runId = opts.runId ?? 'run-1';
  const tier = opts.tier ?? 3;
  const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
  cleanupStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath });
  state.stores.set(workspaceRoot, store);
  state.latchSessionRun(sessionId, runId, workspaceRoot, tier);
  store.createRun({
    runId, workspaceRoot, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000,
    tier, state: opts.state ?? 'SCOPING', originalObjective: 'Ship berry tools', baseCommitSha: opts.baseCommitSha ?? '0000000000000000',
  });
  const defs = createBerryToolDefinitions(service, state, opts.hooks);
  const byName = new Map(defs.map((d) => [d.name, d]));
  const call = async (tool: 'berry_plan' | 'berry_step' | 'berry_recall', args: Record<string, unknown>, sess = sessionId) => {
    const def = byName.get(tool)!;
    return def.execute(args, makeExec(tool, sess, args));
  };
  return { state, service, store, defs, byName, call, workspaceRoot, sessionId, runId };
}

const authQuestion = {
  id: 'Q1', header: 'Authentication', question: 'JWT or Session?', recommendedOptionId: 'A',
  options: [
    { id: 'A', label: 'Session cookies', description: 'Keep server-managed sessions' },
    { id: 'B', label: 'JWT tokens', description: 'Use stateless signed tokens' },
  ],
};

function pendingClarification(res: DshToolResult): Extract<ClarificationView, { status: 'awaiting' }> {
  expect(res.isError).toBe(false);
  const view = parseBody(res).clarification as ClarificationView | undefined;
  if (view?.status !== 'awaiting') throw new Error('Expected preflight to issue a clarification round');
  return view;
}

function clarificationContext(h: ReturnType<typeof setupHarness>) {
  return { store: h.store, run: h.store.runInShortTx((tx) => tx.getRun(h.runId))! };
}

function passReceipt(oracleId: string, coveredPaths: readonly string[] = []): OracleExecutionReceipt {
  return {
    oracleId, ok: true, exitCode: 0, durationMs: 12, passedCount: 2, failedCount: 0, skippedCount: 0,
    coveredPaths, v8DiffCoverage: 0.92, summary: 'Oracle passed (2 passed)',
  };
}

describe('BerryCode tool latching & registration', () => {
  it('enforces one-way latched tool visibility by tier and ablation switch (no bootstrap in command-capable hosts)', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const registered: DshToolDefinition[] = [];
    const disposedNames: string[] = [];
    const ctx = {
      tools: {
        register: (def: DshToolDefinition) => {
          registered.push(def);
          return () => { disposedNames.push(def.name); };
        },
      },
    } as unknown as DshContext;

    // W110：有斜杠命令通道的宿主（web/desktop）不暴露自举入口。
    const dispose = registerBerryTools(ctx, service, state, { bootstrapPlanTool: () => false });
    expect(registered.map((d) => d.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    const visibleFor = (sessionId?: string) =>
      registered.filter((d) => d.when?.(sessionId ? { id: 'a', sessionId } : undefined)).map((d) => d.name);

    state.latchSessionRun('s0', 'r0', '/ws', 0);
    state.latchSessionRun('s1', 'r1', '/ws', 1);
    state.latchSessionRun('s2', 'r2', '/ws', 2);
    state.latchSessionRun('s3', 'r3', '/ws', 3);

    // W110：无 run 的会话在命令可用宿主里保持 T0 零工具，不会自作主张起 run。
    expect(visibleFor(undefined)).toEqual([]);
    expect(visibleFor('__no_session_id__')).toEqual([]);
    expect(visibleFor('s0')).toEqual([]);
    expect(visibleFor('s1')).toEqual([]);
    expect(visibleFor('s2')).toEqual(['berry_plan', 'berry_step']);
    expect(visibleFor('s3')).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    state.ablated = true;
    expect(visibleFor('s2')).toEqual([]);
    expect(visibleFor('s3')).toEqual([]);
    state.ablated = false;

    dispose();
    dispose(); // idempotent
    expect(disposedNames.sort()).toEqual(['berry_plan', 'berry_recall', 'berry_step']);
  });

  it('W110: exposes the berry_plan bootstrap entry only in hosts without a slash-command channel, and advertises action=start only there', () => {
    const state = new BerrycodeRuntimeState();
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const register = (bootstrap: boolean) => {
      const registered: DshToolDefinition[] = [];
      const ctx = { tools: { register: (def: DshToolDefinition) => { registered.push(def); return () => undefined; } } } as unknown as DshContext;
      const dispose = registerBerryTools(ctx, service, state, { bootstrapPlanTool: () => bootstrap });
      return { registered, dispose };
    };
    const visible = (defs: readonly DshToolDefinition[]) => defs.filter((d) => d.when?.({ id: 'a', sessionId: 'idle-session' })).map((d) => d.name);
    const planActionEnum = (defs: readonly DshToolDefinition[]) =>
      (defs.find((d) => d.name === 'berry_plan')!.parameters as { properties: { action: { enum: readonly string[] } } }).properties.action.enum;

    const cmdHost = register(false);
    expect(visible(cmdHost.registered)).toEqual([]);            // 桌面/Web：T0 零工具，/berry 可用
    expect(planActionEnum(cmdHost.registered)).not.toContain('start');
    expect(cmdHost.registered.find((d) => d.name === 'berry_plan')!.description).not.toMatch(/\bstart\b.*no run is active/i);
    cmdHost.dispose();

    const noCmdHost = register(true);
    expect(visible(noCmdHost.registered)).toEqual(['berry_plan']); // ACP/headless：自举入口可见
    expect(planActionEnum(noCmdHost.registered)).toContain('start');
    expect(noCmdHost.registered.find((d) => d.name === 'berry_plan')!.description).toMatch(/\bstart\b.*no run is active/i);
    noCmdHost.dispose();
  });

  it('W110: berry_plan(action=start) fails closed in a command-capable host even if invoked directly', async () => {
    const h = setupHarness({ tier: 2, state: 'SCOPING', hooks: { bootstrapPlanTool: () => false } });
    const res = await h.call('berry_plan', { action: 'start', objective: 'should not boot' });
    expect(res.isError).toBe(true);
    expect(parseBody(res)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(res).detail)).toContain('/berry <objective>');
  });
});

describe('berry_plan actions', () => {
  it('rejects model self-call amend, allows once with human token, and rejects replay', async () => {
    const h = setupHarness({ tier: 2, state: 'EXECUTING' });
    h.store.upsertRequirements(h.runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Old', revisionIntroduced: 1 }]);
    h.store.upsertUnits(h.runId, [{
      unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false,
      title: 'Old unit', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'], retryRung: 0, status: 'pending', commitSha: null,
    }]);
    h.store.upsertOracles(h.runId, [{
      oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0,
    }]);

    // 1. Model self-call without human token -> GUARD_BLOCKED
    const denied = await h.call('berry_plan', {
      action: 'amend', newObjective: 'Hijack', supersededReqIds: ['REQ-1'], addedReqs: [], impactedUnitIds: ['U-1'],
    });
    expect(denied.isError).toBe(true);
    expect(parseBody(denied)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(denied).detail)).toContain('/berry amend');

    // 2. Human issues single-use token -> SUCCEEDS once and transitions to SCOPING
    h.state.issueHumanAmendToken(h.runId, 'Switch to OAuth2');
    const ok = await h.call('berry_plan', {
      action: 'amend', newObjective: 'Ship OAuth2', supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Support OAuth2' }], impactedUnitIds: ['U-1'],
    });
    expect(ok.isError).toBe(false);
    expect(parseBody(ok)).toMatchObject({
      ok: true, action: 'amend', state: 'SCOPING', objectiveRevision: 2,
      retiredReqIds: ['REQ-1'], retiredUnitIds: ['U-1'], retiredOracleIds: ['O-1'],
    });
    expect(h.store.getActiveRun(h.workspaceRoot)?.state).toBe('SCOPING');

    // 3. Replay immediately fails -> GUARD_BLOCKED
    const replay = await h.call('berry_plan', {
      action: 'amend', newObjective: 'Replay', supersededReqIds: [], addedReqs: [], impactedUnitIds: [],
    });
    expect(replay.isError).toBe(true);
    expect(parseBody(replay)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
  });

  it('requires T2 local evidence and closes zero-question preflight with no user receipt', async () => {
    const h = setupHarness({ tier: 2 });
    const rc = clarificationContext(h);
    const noProof = await h.call('berry_plan', { action: 'preflight', blockingQuestions: [] });
    expect(noProof.isError).toBe(true);
    expect(parseBody(noProof)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringMatching(/evidence/i) });
    expect(h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)).toBeNull();

    const evidence = ['The existing authentication test defines the required compatibility contract'];
    const pre = await h.call('berry_plan', { action: 'preflight', evidence, blockingQuestions: [] });
    expect(pre.isError).toBe(false);
    expect(parseBody(pre)).toMatchObject({
      action: 'preflight', clarification: { status: 'closed', roundsUsed: 0, questionsShown: 0, clarityReqIds: [] },
    });
    const saved = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)!;
    expect(JSON.parse(saved.payloadJson)).toMatchObject({ proof: { kind: 'local', evidence }, snapshot: { status: 'closed', rounds: [] } });
    expect(h.store.getActiveRun(h.workspaceRoot)?.ultracodeClarified).toBe(false);
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId))).toEqual([]);
  });

  it('enforces preflight -> record_clarification -> lock_plan -> refine_sketch invariants', async () => {
    const refinedSlices: string[] = [];
    const hooks: ToolHostHooks = {
      runPreflightWorkflow: vi.fn(async ({ runId }) => ({
        workflowId: `wf-pre-${runId}`,
        blockingQuestions: [authQuestion],
        codebaseSummary: 'Clean TS workspace',
      })),
      onSliceRefined: (runId, sliceId) => { refinedSlices.push(`${runId}:${sliceId}`); },
    };
    const h = setupHarness({ tier: 3, hooks });

    // Create a real test file so computeTestClosureHashes computes non-empty closure hashes
    mkdirSync(join(h.workspaceRoot, 'tests'), { recursive: true });
    writeFileSync(join(h.workspaceRoot, 'tests', 'auth.test.mjs'), 'export const x = 1;\n');

    const earlyClar = await h.call('berry_plan', { action: 'record_clarification' });
    expect(earlyClar.isError).toBe(true);
    expect(parseBody(earlyClar)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringMatching(/preflight/i) });

    const pre = await h.call('berry_plan', { action: 'preflight' });
    const awaiting = pendingClarification(pre);
    expect(parseBody(pre)).toMatchObject({ ok: true, workflowId: 'wf-pre-run-1', codebaseSummary: 'Clean TS workspace' });
    expect(awaiting).toMatchObject({ roundsUsed: 1, questionsShown: 1, questions: [authQuestion] });
    expect(hooks.runPreflightWorkflow).toHaveBeenCalledTimes(1);
    const rc = clarificationContext(h);
    const saved = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)!;
    expect(JSON.parse(saved.payloadJson)).toMatchObject({
      proof: { kind: 'workflow', workflowId: 'wf-pre-run-1' },
      snapshot: { status: 'open', rounds: [{ status: 'issued', answers: [] }] },
    });

    const stillPending = await h.call('berry_plan', { action: 'record_clarification' });
    expect(parseBody(stillPending)).toMatchObject({ ok: true, clarification: { status: 'awaiting', roundId: awaiting.roundId } });
    const earlyLock = await h.call('berry_plan', { action: 'lock_plan' });
    expect(earlyLock.isError).toBe(true);
    expect(parseBody(earlyLock)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringMatching(/clarification/i) });
    expect(h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)).toEqual(saved);
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId))).toEqual([]);

    // Adopt the verified native selection, deliberately not the recommended option.
    const card = awaiting.nativeRequest.questions[0]!;
    const chosen = card.options.find((option) => option.label === 'B. JWT tokens')!;
    expect(acceptNativeClarification(rc, {
      sessionId: h.sessionId, callId: 'verified-call', toolName: 'ask_user_question', questions: [card],
      answers: [{ questionId: card.id, selected: [chosen.label] }],
    })).toMatchObject({ status: 'record' });
    const adopted = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)!;
    expect(adopted.seq).toBeGreaterThan(saved.seq);
    expect(JSON.parse(adopted.payloadJson)).toMatchObject({
      source: { kind: 'native', sessionId: h.sessionId, roundId: awaiting.roundId, callId: 'verified-call' },
      snapshot: { status: 'open', rounds: [{ status: 'answered', answers: [{ questionId: 'Q1', optionId: 'B' }] }] },
    });
    const clar = await h.call('berry_plan', { action: 'record_clarification' });
    expect(clar.isError).toBe(false);
    const clarReqId = `CLAR-${h.runId}-${rc.run.objectiveRevision}-Q1`;
    expect(parseBody(clar)).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [clarReqId] } });
    expect(h.store.getActiveRun(h.workspaceRoot)?.ultracodeClarified).toBe(true);
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId))).toMatchObject([
      { reqId: clarReqId, kind: 'CLAR', status: 'active', statement: 'JWT or Session? — JWT tokens' },
    ]);
    const closed = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)!;
    expect(closed.seq).toBeGreaterThan(adopted.seq);
    expect(JSON.parse(closed.payloadJson)).toMatchObject({ snapshot: { status: 'closed' } });


    // lock_plan missing behavioral oracle -> GUARD_BLOCKED + rollback (nothing written!)
    const badLock = await h.call('berry_plan', {
      action: 'lock_plan', sliceId: 'S-1',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Sign JWT' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'Impl JWT', reqIds: ['REQ-1', clarReqId], allowedWriteGlobs: ['src/jwt.ts'] }],
      oracles: [{ oracleId: 'O-STAT', reqIds: ['REQ-1', clarReqId], kind: 'static', argv: ['tsc', '--noEmit'] }],
    });
    expect(badLock.isError).toBe(true);
    expect(parseBody(badLock).code).toBe('GUARD_BLOCKED');
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))).toEqual([]);
    expect(h.store.getActiveRun(h.workspaceRoot)?.state).toBe('SCOPING');

    // lock_plan with behavioral oracle + sketch S-2 -> transitions SCOPING -> EXECUTING
    const goodLock = await h.call('berry_plan', {
      action: 'lock_plan', sliceId: 'S-1',
      reqs: [
        { reqId: 'REQ-1', kind: 'REQ', statement: 'Sign JWT' },
        { reqId: 'REQ-2', kind: 'REQ', statement: 'Refresh JWT' },
      ],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-1', clarReqId] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, title: 'Impl JWT', reqIds: ['REQ-1', clarReqId], allowedWriteGlobs: ['src/jwt.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Slice 2', reqIds: ['REQ-2'] },
      ],
      oracles: [
        { oracleId: 'O-1', reqIds: ['REQ-1', clarReqId, 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/auth.test.mjs'], lockedTestPaths: ['tests/auth.test.mjs'] },
      ],
    });
    expect(goodLock.isError).toBe(false);
    expect(parseBody(goodLock)).toMatchObject({ ok: true, state: 'EXECUTING' });
    expect(h.store.getActiveRun(h.workspaceRoot)?.state).toBe('EXECUTING');

    // refine_sketch while EXECUTING -> GUARD_BLOCKED (R2-02)
    const refineInExec = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', title: 'Impl refresh', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/refresh.ts'] }],
      oracles: [],
    });
    expect(refineInExec.isError).toBe(true);
    expect(parseBody(refineInExec).code).toBe('GUARD_BLOCKED');

    // Transition back to SCOPING to refine S-2: T3 blocks refining S-2 before preceding S-1 passes A1 slice_closeout
    h.store.updateRunFields(h.runId, { state: 'SCOPING' });
    const blockedPrev = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', title: 'Impl refresh', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/refresh.ts'] }],
      oracles: [],
    });
    expect(blockedPrev.isError).toBe(true);
    expect(parseBody(blockedPrev)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED', detail: 'Preceding slice S-1 must pass A1 slice_closeout before refining S-2' });

    // Mark S-1 done (A1 closeout passed) -> remaining refine_sketch guards & success apply
    const s1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')!;
    h.store.upsertUnits(h.runId, [{ ...s1, status: 'done' }]);

    // refine_sketch dropping sketch reqIds -> GUARD_BLOCKED
    const shrinkSketch = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', title: 'Missing REQ-2', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/refresh.ts'] }],
      oracles: [],
    });
    expect(shrinkSketch.isError).toBe(true);
    expect(parseBody(shrinkSketch)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED', missingReqIds: ['REQ-2'] });

    // refine_sketch with superset reqIds -> marks isSketch = false & invokes onSliceRefined
    const okRefine = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', title: 'Impl refresh', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/refresh.ts'] }],
      oracles: [],
    });
    expect(okRefine.isError).toBe(false);
    expect(refinedSlices).toEqual(['run-1:S-2']);
    const s2 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-2');
    expect(s2?.isSketch).toBe(false);
  });
});

describe('berry_step lifecycle, verification, failure ladder & closeout', () => {
  it('blocks submit_unit on active background writers, verifies real node --test oracle, backfills dep_index, assesses, records ruling, and closes T3 run', async () => {
    const verifiedUnits: string[] = [];
    let allowAssess = false;
    const hooks: ToolHostHooks = {
      config: { requireRedReceipt: 'never' },
      onUnitVerified: (runId, unitId) => { verifiedUnits.push(`${runId}:${unitId}`); },
      runAssessmentWorkflow: async ({ checkpoint }) => allowAssess
        ? { ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: `wf-${checkpoint}` }
        : { ok: false, verdict: 'REMEDIATION_REQUIRED', workflowId: `wf-shell-${checkpoint}`, errorCode: 'SHELL_WORKFLOW_REJECTED', detail: 'Shell workflow detected' },
    };
    const h = setupHarness({ tier: 3, hooks });

    // Create a real passing node:test fixture + source module
    mkdirSync(join(h.workspaceRoot, 'src'), { recursive: true });
    writeFileSync(join(h.workspaceRoot, 'src', 'add.mjs'), 'export function add(a, b) { return a + b; }\n');
    writeFileSync(join(h.workspaceRoot, 'add.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/add.mjs';\ntest('adds numbers', () => { assert(add(2, 3) === 5); });\n`);

    seedClosedClarification(h.store, h.runId);

    // Lock plan with 2 tasks
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Add function' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, title: 'Implement add', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/add.mjs'] },
        { unitId: 'U-2', kind: 'task', seq: 2, title: 'Docs', reqIds: [], allowedWriteGlobs: ['docs/add.md'] },
      ],
      oracles: [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'add.test.mjs'], lockedTestPaths: ['add.test.mjs'] },
      ],
    });
    expect(lock.isError).toBe(false);

    // claim_unit
    const claim1 = await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(claim1.isError).toBe(false);
    expect(h.store.getActiveRun(h.workspaceRoot)?.activeUnitId).toBe('U-1');

    // submit_unit blocked by active background writer -> BACKGROUND_JOB_ACTIVE
    h.state.activeBackgroundWriters.set(h.runId, new Set(['job-bg-1']));
    const bgBlocked = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', summary: 'Done' });
    expect(bgBlocked.isError).toBe(true);
    expect(parseBody(bgBlocked).code).toBe('BACKGROUND_JOB_ACTIVE');
    h.state.activeBackgroundWriters.delete(h.runId);

    // submit_unit 只能验证**确实被 claim 的那个单元**。提交另一个 unitId 必须被显式的
    // claimed-id 守卫拒绝（而不是仅靠下游 FSM 的 diff 闸门——后者给出的成因不同，
    // 且是对着被 claim 的单元求值的）。
    const crossUnit = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2', summary: 'skip claim' });
    expect(crossUnit.isError).toBe(true);
    expect(parseBody(crossUnit)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(parseBody(crossUnit).detail).toContain('does not match claimed active_unit_id');
    expect(h.store.getActiveRun(h.workspaceRoot)?.activeUnitId).toBe('U-1');

    // submit_unit runs Rung 3 real `node --test`, proves O-1, backfills dep_index, advances to EXECUTING (U-2 pending)
    const sub1 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', summary: 'Implemented add' });
    expect(sub1.isError).toBe(false);
    expect(parseBody(sub1)).toMatchObject({ ok: true, unitStatus: 'done', state: 'EXECUTING', unitsDoneSinceAssess: 1 });
    expect(verifiedUnits).toEqual(['run-1:U-1']);

    // Verify dep_index was backfilled from V8 coverage (src/add.mjs -> O-1)
    const o1 = h.store.runInShortTx((tx) => tx.listOracles(h.runId)).find((o) => o.oracleId === 'O-1');
    expect(o1?.proofStatus).toBe('proven');
    expect(h.store.invalidateOraclesByPaths(h.runId, ['src/add.mjs'])).toEqual(['O-1']);
    // Re-prove O-1 at new epoch by claiming & submitting U-1 or re-verifying? Let's re-claim U-2 and re-prove O-1 cleanly
    h.store.upsertOracles(h.runId, [{ ...o1!, proofStatus: 'proven', provenEpoch: 1, dirtyEpoch: 1 }]);

    // Complete U-2 -> stays in VERIFYING (no more pending units)
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' });
    const sub2 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2', summary: 'Docs done' });
    expect(sub2.isError).toBe(false);
    expect(parseBody(sub2)).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING', unitsDoneSinceAssess: 2 });

    // Close before assessment -> ULTRACODE_ASSESSMENT_REQUIRED
    const earlyClose = await h.call('berry_step', { action: 'close', finalSummary: 'Too early' });
    expect(earlyClose.isError).toBe(true);
    expect(parseBody(earlyClose).code).toBe('ULTRACODE_ASSESSMENT_REQUIRED');

    // Rejected shell assessment -> SHELL_WORKFLOW_REJECTED
    const badAssess = await h.call('berry_step', { action: 'assess', checkpoint: 'A6' });
    expect(badAssess.isError).toBe(true);
    expect(parseBody(badAssess).code).toBe('SHELL_WORKFLOW_REJECTED');

    // Passing assessment resets units_done_since_assess = 0
    allowAssess = true;
    const goodAssess = await h.call('berry_step', { action: 'assess', checkpoint: 'A6' });
    expect(goodAssess.isError).toBe(false);
    expect(parseBody(goodAssess)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'wf-A6' });
    expect(h.store.getActiveRun(h.workspaceRoot)?.unitsDoneSinceAssess).toBe(0);

    // record_ruling writes ruling_precedent note
    const ruling = await h.call('berry_step', {
      action: 'record_ruling', scopePath: 'src/add.mjs', title: 'Pure math', summary: 'Keep add pure and synchronous.',
    });
    expect(ruling.isError).toBe(false);
    expect(h.store.searchLedgerNotes('synchronous', 'src/add.mjs')).toHaveLength(1);

    // close succeeds -> IDLE / completed & clears session latch
    const closed = await h.call('berry_step', { action: 'close', finalSummary: 'All green' });
    expect(closed.isError).toBe(false);
    expect(parseBody(closed)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
    expect(h.state.getLatchedTools(h.sessionId)).toEqual([]);
    expect(h.store.getActiveRun(h.workspaceRoot)).toBeNull();
  });

  it('records passive Red Receipt on first deterministic failure, trips R3 breaker blocking downstream units, and supports T2 deterministic assess/close', async () => {
    const repoRoot = makeTempDir('berry-red-receipt-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repoRoot, 'src', 'b.ts'), 'export const b = 1;\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    let failNum = 0;
    const mockVerifier: BerrycodeVerifierExt = {
      id: 'mock-v',
      verify: async (input) => {
        failNum += 1;
        return {
          oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: 5,
          passedCount: 0, failedCount: 1, skippedCount: 0,
          failureCategory: 'DETERMINISTIC_CODE_DEFECT', errorCode: 'ORACLE_FAILED',
          coveredPaths: [], v8DiffCoverage: null, summary: `Assertion failed #${failNum}`,
        };
      },
    };
    const disposeVerifier = h.service.registerVerifier(mockVerifier);

    writeFileSync(join(h.workspaceRoot, 'a.test.mjs'), 'export {};\n');
    await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-A', kind: 'REQ', statement: 'Core' }],
      units: [
        { unitId: 'U-A', kind: 'task', seq: 1, wave: 1, title: 'Root', reqIds: ['REQ-A'], dependsOn: [], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'U-B', kind: 'task', seq: 2, wave: 1, title: 'Child', reqIds: ['REQ-A'], dependsOn: ['U-A'], allowedWriteGlobs: ['src/b.ts'] },
      ],
      oracles: [{ oracleId: 'O-A', reqIds: ['REQ-A'], kind: 'unit', argv: ['vitest', 'run', 'a.test.mjs'], lockedTestPaths: ['a.test.mjs'] }],
    });
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-A' });
    writeFileSync(join(repoRoot, 'src', 'a.ts'), 'export const a = 2;\n');

    // Failure 1 -> R1 RETRY_SAME_CONTEXT + passive Red Receipt logged
    const f1 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-A' });
    expect(f1.isError).toBe(true);
    expect(parseBody(f1)).toMatchObject({ code: 'ORACLE_FAILED', decision: 'RETRY_SAME_CONTEXT', retryRung: 1, state: 'EXECUTING' });
    const verEvs = h.store.listEvents(h.runId).filter((e) => e.kind === 'verification');
    expect(JSON.parse(verEvs[0]!.payloadJson).redReceiptSha).toMatch(/^red:[0-9a-f]{64}$/);

    // Failure 2 -> R2 FRESH_SUBAGENT
    const f2 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-A' });
    expect(parseBody(f2)).toMatchObject({ decision: 'FRESH_SUBAGENT', retryRung: 2, state: 'EXECUTING' });

    // Failure 3 -> R3 BREAKER -> PAUSED & downstream U-B marked blocked_by_upstream
    const f3 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-A' });
    expect(parseBody(f3)).toMatchObject({ decision: 'BREAKER', retryRung: 3, state: 'PAUSED', blockedUnitIds: ['U-B'] });
    expect(h.store.getActiveRun(h.workspaceRoot)?.state).toBe('PAUSED');
    const uB = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U-B');
    expect(uB?.status).toBe('blocked_by_upstream');

    // Deterministic assess without hook returns REMEDIATION_REQUIRED when oracle failed
    const detAssess = await h.call('berry_step', { action: 'assess', checkpoint: 'A2' });
    expect(detAssess.isError).toBe(false);
    expect(parseBody(detAssess)).toMatchObject({ ok: true, verdict: 'REMEDIATION_REQUIRED', workflowId: 'local-deterministic-A2' });

    // T2 close fails while PAUSED (INVALID_TRANSITION) and after resuming with unclosed reqs fails GUARD_BLOCKED
    disposeVerifier();
    h.service.registerVerifier({ id: 'pass-v', verify: async (i) => passReceipt(i.oracleId) });
    h.store.updateRunFields(h.runId, { state: 'VERIFYING' });
    const badT2Close = await h.call('berry_step', { action: 'close', finalSummary: 'Unclosed' });
    expect(badT2Close.isError).toBe(true);
    expect(parseBody(badT2Close).code).toBe('GUARD_BLOCKED');

    // Also verify Rung 1 diff guard catches empty catch from real git diff (diffText stripped from STEP_PARAMS)
    h.store.updateRunFields(h.runId, { state: 'EXECUTING', activeUnitId: 'U-A' });
    h.store.upsertUnits(h.runId, [{ ...h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U-A')!, retryRung: 0 }]);
    writeFileSync(join(repoRoot, 'src', 'a.ts'), 'export const a = () => { try { return 2; } catch {} };\n');
    const dgFail = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-A' });
    expect(dgFail.isError).toBe(true);
    expect(parseBody(dgFail).code).toBe('FIREWALL_BLOCKED');

    // Now pass U-A cleanly and complete U-B to verify full T2 closeout -> IDLE / completed
    writeFileSync(join(repoRoot, 'src', 'a.ts'), 'export const a = 2;\n');
    h.store.upsertUnits(h.runId, [{ ...h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U-B')!, status: 'pending' }]);
    const passA = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-A' });
    expect(passA.isError).toBe(false);
    expect(parseBody(passA).state).toBe('EXECUTING');
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-B' });
    writeFileSync(join(repoRoot, 'src', 'b.ts'), 'export const b = 2;\n');
    const passB = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-B' });
    expect(passB.isError).toBe(false);
    expect(parseBody(passB).state).toBe('VERIFYING');
    const t2Closed = await h.call('berry_step', { action: 'close', finalSummary: 'T2 done' });
    expect(t2Closed.isError).toBe(false);
    expect(parseBody(t2Closed)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  });

  it('routes ENV_INFRA and SUSPECTED_FLAKE through failure ladder without burning retryRung until caps', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    let mode: 'ENV_INFRA' | 'SUSPECTED_FLAKE' = 'ENV_INFRA';
    h.service.registerVerifier({
      id: 'flaky-v',
      verify: async (input) => ({
        oracleId: input.oracleId, ok: false, exitCode: 1, durationMs: 5,
        passedCount: 0, failedCount: 1, skippedCount: 0,
        failureCategory: mode, errorCode: 'ORACLE_FAILED',
        coveredPaths: [], v8DiffCoverage: null, summary: `Failure mode ${mode}`,
      }),
    });
    writeFileSync(join(h.workspaceRoot, 'f.test.mjs'), 'export {};\n');
    await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-F', kind: 'REQ', statement: 'Resilience' }],
      units: [{ unitId: 'U-F', kind: 'task', seq: 1, title: 'Impl', reqIds: ['REQ-F'], allowedWriteGlobs: ['src/f.ts'] }],
      oracles: [{ oracleId: 'O-F', reqIds: ['REQ-F'], kind: 'unit', argv: ['vitest', 'run', 'f.test.mjs'], lockedTestPaths: ['f.test.mjs'] }],
    });
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-F' });

    // ENV_INFRA retries 1 & 2 do NOT increment retryRung
    const e1 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-F' });
    expect(parseBody(e1)).toMatchObject({ decision: 'AUTO_RECOVER_INFRA', retryRung: 0, state: 'EXECUTING' });
    const e2 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-F' });
    expect(parseBody(e2)).toMatchObject({ decision: 'AUTO_RECOVER_INFRA', retryRung: 0, state: 'EXECUTING' });

    // SUSPECTED_FLAKE 1..3 -> ISOLATE_DEBT without incrementing retryRung; 4th -> FLAKY_STORM_EXCEEDED + PAUSED
    mode = 'SUSPECTED_FLAKE';
    for (let i = 0; i < 3; i += 1) {
      const fl = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-F' });
      expect(parseBody(fl)).toMatchObject({ decision: 'ISOLATE_DEBT', retryRung: 0, state: 'EXECUTING' });
    }
    const storm = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-F' });
    expect(parseBody(storm)).toMatchObject({ code: 'FLAKY_STORM_EXCEEDED', decision: 'BREAKER', state: 'PAUSED' });
    expect(h.state.pauseReasons.get(h.runId)).toBe('FLAKY_STORM_EXCEEDED');
  });
});

describe('W111: berry_step non-acceptance收尾出口 (cancel / pause)', () => {
  it('lets the model legally end a SCOPING run via cancel or pause instead of UNCLOSED_RUN_STALL', async () => {
    // 修复前 berry_step 只有 close（要求 all_invariants_closed）：SCOPING 里的 run 无法合法收尾，
    // 模型两次 close 被打回后触发 UNCLOSED_RUN_STALL，留下占住工作区的 PAUSED 僵尸 run。
    const cancelHarness = setupHarness({ tier: 2, state: 'SCOPING' });
    const cancelled = await cancelHarness.call('berry_step', { action: 'cancel', reason: '用户只提了个模糊需求，不继续' });
    expect(cancelled.isError).toBe(false);
    expect(parseBody(cancelled)).toMatchObject({ ok: true, state: 'IDLE' });
    expect(cancelHarness.store.getActiveRun(cancelHarness.workspaceRoot)).toBeNull();
    expect(cancelHarness.store.runInShortTx((tx) => tx.getRun(cancelHarness.runId))?.outcome).toBe('cancelled');

    const pauseHarness = setupHarness({ tier: 2, state: 'SCOPING' });
    const paused = await pauseHarness.call('berry_step', { action: 'pause', reason: '等用户补充细节' });
    expect(paused.isError).toBe(false);
    expect(parseBody(paused)).toMatchObject({ ok: true, state: 'PAUSED' });
    expect(pauseHarness.store.getActiveRun(pauseHarness.workspaceRoot)?.state).toBe('PAUSED');
  });
});

describe('berry_recall & external DB tamper fail-closed', () => {
  it('records typed debt and enforces 1,536 B cap on berry_recall(search)', async () => {
    const h = setupHarness({ tier: 3 });

    for (let i = 1; i <= 10; i += 1) {
      const rec = await h.call('berry_recall', {
        action: 'record_debt',
        scopePath: `packages/mod-${i}/index.ts`,
        title: `Debt item ${i} cache fallback`,
        summary: `Temporary fallback cache implementation number ${i} pending Redis cluster migration ${'x'.repeat(120)}`,
        ceiling: 'max 500 req/s',
        dueAt: 1_800_000_000_000 + i,
        maxFileLoc: 350,
        upgradePlan: 'Migrate to shared Redis cache',
      });
      expect(rec.isError).toBe(false);
      expect(parseBody(rec)).toMatchObject({ ok: true, kind: 'debt', ceiling: 'max 500 req/s', maxFileLoc: 350 });
    }

    // Requesting maxBytes > 1536 is clamped to 1536 B
    const found = await h.call('berry_recall', { action: 'search', query: 'fallback cache', maxBytes: 99_999 });
    expect(found.isError).toBe(false);
    const body = parseBody(found);
    expect(body.limitBytes).toBe(1536);
    const notes = body.notes as readonly unknown[];
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.length).toBeLessThan(10);
    const totalBytes = notes.reduce<number>((sum, n) => sum + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0);
    expect(totalBytes).toBeLessThanOrEqual(1536);

    // T2 run invoking berry_recall directly is rejected
    const h2 = setupHarness({ tier: 2, runId: 'run-t2', sessionId: 'sess-t2' });
    const t2Recall = await h2.call('berry_recall', { action: 'search', query: 'cache' });
    expect(t2Recall.isError).toBe(true);
    expect(parseBody(t2Recall).code).toBe('GUARD_BLOCKED');
  });

  it('immediately fails closed with CONTROL_PLANE_TAMPERED when external process mutates state.db', async () => {
    const dir = makeTempDir('berry-tamper-');
    const dbPath = join(dir, 'state.db');
    const h = setupHarness({ tier: 3, dbPath });

    // External raw connection tampers with the DB
    const rogue = new DatabaseSync(dbPath);
    try {
      rogue.prepare('UPDATE runs SET ultracode_clarified = 1 WHERE run_id = ?').run(h.runId);
    } finally {
      rogue.close();
    }

    const rPlan = await h.call('berry_plan', { action: 'preflight' });
    expect(rPlan.isError).toBe(true);
    expect(parseBody(rPlan)).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });

    const rStep = await h.call('berry_step', { action: 'assess', checkpoint: 'A5' });
    expect(rStep.isError).toBe(true);
    expect(parseBody(rStep)).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });

    const rRecall = await h.call('berry_recall', { action: 'search', query: 'anything' });
    expect(rRecall.isError).toBe(true);
    expect(parseBody(rRecall)).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });
    expect(h.state.pauseReasons.get(h.runId)).toBe('CONTROL_PLANE_TAMPERED');
  });
});

describe('HOST-01 / HOST-03 / HOST-04 hardening regressions', () => {
  it('HOST-01: rejects forged status waived/superseded and strips forged unit/oracle fields in lock_plan', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    h.store.updateRunFields(h.runId, { workspaceTreeEpoch: 3 });
    h.store.upsertRequirements(h.runId, [{ reqId: 'REQ-KEEP', kind: 'REQ', status: 'active', statement: 'Must stay active', revisionIntroduced: 1 }]);
    mkdirSync(join(h.workspaceRoot, 'tests'), { recursive: true });
    writeFileSync(join(h.workspaceRoot, 'tests', 'real.test.mjs'), 'export const ok = 1;\n');

    // Forged status: 'waived' or 'superseded' via lock_plan -> GUARD_BLOCKED
    const waiveRes = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-KEEP', kind: 'REQ', status: 'waived', statement: 'Drop it' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'Task', reqIds: ['REQ-KEEP'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-KEEP'], kind: 'unit', argv: ['node', '--test'] }],
    });
    expect(waiveRes.isError).toBe(true);
    expect(parseBody(waiveRes)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });

    // Forged unit status/commitSha/retryRung & oracle proofStatus/provenEpoch/dirtyEpoch/lockedClosureHashes/redReceiptSha -> stripped
    let seenHashes: Readonly<Record<string, string>> = {};
    h.service.registerVerifier({
      id: 'inspect-v',
      verify: async (input) => {
        seenHashes = input.lockedClosureHashes;
        return passReceipt(input.oracleId, ['src/a.ts']);
      },
    });
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Real req' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-1', 'REQ-KEEP'], status: 'done', commitSha: 'forged-s1' },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, title: 'Forged done', reqIds: ['REQ-1', 'REQ-KEEP'], allowedWriteGlobs: ['src/a.ts'], status: 'done', commitSha: 'forged-sha', retryRung: 3 },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Sketch', reqIds: ['REQ-1'], status: 'done', commitSha: 'forged-2' },
      ],
      oracles: [{
        oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-KEEP'], kind: 'unit', argv: ['node', '--test', 'tests/real.test.mjs'],
        lockedTestPaths: ['tests/real.test.mjs'], lockedClosureHashes: { 'tests/forged.mjs': 'deadbeef' },
        proofStatus: 'proven', provenEpoch: 99, dirtyEpoch: 0, redReceiptSha: 'forged-red', lastExitCode: 0,
      }],
    });
    expect(lock.isError).toBe(false);

    const units = h.store.runInShortTx((tx) => tx.listUnits(h.runId));
    expect(units.find((u) => u.unitId === 'U-1')).toMatchObject({ status: 'pending', commitSha: null, retryRung: 0 });
    expect(units.find((u) => u.unitId === 'S-2')).toMatchObject({ status: 'sketch', commitSha: null, retryRung: 0 });
    const oracle = h.store.runInShortTx((tx) => tx.listOracles(h.runId)).find((o) => o.oracleId === 'O-1');
    expect(oracle).toMatchObject({ proofStatus: 'unverified', provenEpoch: null, dirtyEpoch: 3, lastExitCode: null });

    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(seenHashes).not.toHaveProperty('tests/forged.mjs');
    expect(Object.keys(seenHashes)).toContain('tests/real.test.mjs');
  });

  it('HOST-03: rejects T3 assess without host workflow hook, defaults checkpoint to manual, and blocks deterministic/remediation closeout', async () => {
    // 1. T3 without runAssessmentWorkflow hook cannot self-certify closeout
    const noHook = setupHarness({ tier: 3 });
    noHook.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    seedClosedClarification(noHook.store, noHook.runId);
    writeFileSync(join(noHook.workspaceRoot, 't.test.mjs'), 'export {};\n');
    await noHook.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Core' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'Core', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/core.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    });
    await noHook.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await noHook.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });

    const selfAssess = await noHook.call('berry_step', { action: 'assess' });
    expect(selfAssess.isError).toBe(true);
    expect(parseBody(selfAssess)).toMatchObject({ ok: false, code: 'ULTRACODE_ASSESSMENT_REQUIRED' });
    const selfClose = await noHook.call('berry_step', { action: 'close', finalSummary: 'Self-certified' });
    expect(selfClose.isError).toBe(true);
    expect(parseBody(selfClose)).toMatchObject({ ok: false, code: 'ULTRACODE_ASSESSMENT_REQUIRED' });

    // 2. Default checkpoint is 'manual', and deterministic-* / REMEDIATION_REQUIRED never pass attestationOk
    const seenCheckpoints: string[] = [];
    let nextHookRes: { ok: true; verdict: 'READY_FOR_100PCT_CLOSEOUT' | 'REMEDIATION_REQUIRED'; workflowId: string } = {
      ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'deterministic-manual-0',
    };
    const withHook = setupHarness({
      tier: 3, runId: 'run-h3', sessionId: 'sess-h3',
      hooks: { runAssessmentWorkflow: async ({ checkpoint }) => { seenCheckpoints.push(checkpoint); return nextHookRes; } },
    });
    withHook.service.registerVerifier({ id: 'ok-v2', verify: async (i) => passReceipt(i.oracleId) });
    seedClosedClarification(withHook.store, withHook.runId);
    writeFileSync(join(withHook.workspaceRoot, 't.test.mjs'), 'export {};\n');
    await withHook.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Core' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'Core', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/core.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    });
    await withHook.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await withHook.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });

    const detAssess = await withHook.call('berry_step', { action: 'assess' });
    expect(detAssess.isError).toBe(false);
    expect(seenCheckpoints).toEqual(['manual']);
    const detClose = await withHook.call('berry_step', { action: 'close', finalSummary: 'Det close' });
    expect(detClose.isError).toBe(true);
    expect(parseBody(detClose)).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED' });

    nextHookRes = { ok: true, verdict: 'REMEDIATION_REQUIRED', workflowId: 'wf-rem-1' };
    await withHook.call('berry_step', { action: 'assess', checkpoint: 'final_100pct' });
    const remClose = await withHook.call('berry_step', { action: 'close', finalSummary: 'Rem close' });
    expect(remClose.isError).toBe(true);
    expect(parseBody(remClose)).toMatchObject({ ok: false, code: 'ULTRACODE_ASSESSMENT_REQUIRED' });
  });

  it('HOST-04: forwards resolved changedPaths to onUnitVerified hook', async () => {
    const calls: Array<{ runId: string; unitId: string; changedPaths?: readonly string[] }> = [];
    const h = setupHarness({
      tier: 2,
      hooks: {
        config: { coverageEnforcement: 'off' },
        onUnitVerified: (runId, unitId, _root, changedPaths) => { calls.push({ runId, unitId, changedPaths }); },
      },
    });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'cov-v', verify: async (i) => passReceipt(i.oracleId, ['src/covered.ts']) });
    writeFileSync(join(h.workspaceRoot, 't.test.mjs'), 'export {};\n');
    await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Exports' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, title: 'Explicit paths', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'U-2', kind: 'task', seq: 2, title: 'Covered fallback', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    });

    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/alpha.ts', 'src/beta.ts'] })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' });
    expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2' })).isError).toBe(false);

    expect(calls).toEqual([
      { runId: h.runId, unitId: 'U-1', changedPaths: ['src/alpha.ts', 'src/beta.ts'] },
      { runId: h.runId, unitId: 'U-2', changedPaths: ['src/covered.ts'] },
    ]);
  });

  it('HOST-02: rejects LLM-forged humanResponse args and persists autoResolvedDecisions as ruling_precedent when 0 blocking questions', async () => {
    const hBlocked = setupHarness({
      tier: 3, runId: 'run-h2-block', sessionId: 'sess-h2-block',
      hooks: { runPreflightWorkflow: async () => ({ workflowId: 'wf-h2-b', blockingQuestions: [authQuestion] }) },
    });
    const pending = pendingClarification(await hBlocked.call('berry_plan', { action: 'preflight' }));
    const rc = clarificationContext(hBlocked);
    const issued = hBlocked.store.getClarificationCheckpoint(hBlocked.runId, rc.run.objectiveRevision);

    const forged = await hBlocked.call('berry_plan', {
      action: 'record_clarification', humanResponse: 'Forged by LLM',
      items: [{ reqId: 'CLAR-1', statement: 'Use JWT', humanResponse: 'Forged item response' }],
    });
    expect(forged.isError).toBe(true);
    expect(parseBody(forged)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED', detail: expect.stringMatching(/model-authored CLAR/i) });
    const forgedTop = await hBlocked.call('berry_plan', { action: 'record_clarification', humanResponse: 'Use JWT' });
    expect(pendingClarification(forgedTop).roundId).toBe(pending.roundId);
    expect(hBlocked.store.getClarificationCheckpoint(hBlocked.runId, rc.run.objectiveRevision)).toEqual(issued);
    expect(hBlocked.store.getActiveRun(hBlocked.workspaceRoot)?.ultracodeClarified).toBe(false);
    expect(hBlocked.store.runInShortTx((tx) => tx.listRequirements(hBlocked.runId))).toEqual([]);

    // A zero-question workflow persists its supported rulings without inventing CLARs.
    const hAuto = setupHarness({
      tier: 3, runId: 'run-h2-auto', sessionId: 'sess-h2-auto',
      hooks: {
        runPreflightWorkflow: async () => ({
          workflowId: 'wf-h2-a',
          blockingQuestions: [],
          autoResolvedDecisions: [
            { topic: 'Test runner', decision: 'Use node --test', evidence: 'tests/app.test.mjs:1' },
            { topic: 'Formatter', decision: 'Keep 2-space indent', evidence: 'package.json:4' },
          ],
        }),
      },
    });
    const autoPre = await hAuto.call('berry_plan', { action: 'preflight' });
    expect(autoPre.isError).toBe(false);
    expect(parseBody(autoPre)).toMatchObject({
      ok: true, workflowId: 'wf-h2-a', autoResolvedCount: 2,
      clarification: { status: 'record', questionsShown: 0, roundsUsed: 0 },
    });
    expect(hAuto.store.getActiveRun(hAuto.workspaceRoot)?.ultracodeClarified).toBe(false);
    const autoClar = await hAuto.call('berry_plan', { action: 'record_clarification' });
    expect(autoClar.isError).toBe(false);
    expect(parseBody(autoClar)).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [] } });
    expect(hAuto.store.getActiveRun(hAuto.workspaceRoot)?.ultracodeClarified).toBe(true);
    expect(hAuto.store.runInShortTx((tx) => tx.listRequirements(hAuto.runId))).toEqual([]);
    const rulings = hAuto.store.listLedgerNotes(hAuto.workspaceRoot, 'ruling_precedent');
    expect(rulings).toHaveLength(2);
    expect(rulings.map((n) => n.title).sort()).toEqual(['Formatter', 'Test runner']);
    expect(rulings.find((n) => n.title === 'Test runner')).toMatchObject({ scopePath: 'tests/app.test.mjs' });
  });

  it('HOST-04: reloads DB-backed lockedClosureHashes after HMR/restart and enforces host-side git diff guard + TOCTOU digest by default', async () => {
    const repoRoot = makeTempDir('berry-h4-git-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const calc = (x) => x + 1;\n');
    writeFileSync(join(repoRoot, 'tests', 'calc.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calc } from '../src/calc.mjs';\ntest('calc', () => assert.equal(calc(1), 2));\n");
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot });
    seedClosedClarification(h.store, h.runId);
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Calc' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'Calc', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/calc.mjs'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/calc.test.mjs'], lockedTestPaths: ['tests/calc.test.mjs'], timeoutTier: 'integration_300s' }],
    });
    expect(lock.isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });

    // Simulate HMR/restart: fresh createBerryToolDefinitions with empty in-memory oracleMeta
    const freshByName = new Map(createBerryToolDefinitions(h.service, h.state).map((d) => [d.name, d]));
    const callFresh = (args: Record<string, unknown>) => freshByName.get('berry_step')!.execute(args, makeExec('berry_step', h.sessionId, args));

    // 1. Omitting args.diffText on a real Git repo still runs Rung 1 runDiffGuard via hardened git diff HEAD
    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const calc = (x) => { try { return x + 1; } catch {} };\n');
    const dgBlocked = await callFresh({ action: 'submit_unit', unitId: 'U-1' });
    expect(dgBlocked.isError).toBe(true);
    expect(parseBody(dgBlocked)).toMatchObject({ ok: false, code: 'FIREWALL_BLOCKED' });

    // 2. Restore clean src/calc.mjs (plus a legit in-scope diff), then tamper locked test file -> DB-backed R4 closure hashes block despite empty mem.oracleMeta
    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const calc = (x) => x + 1; // W103\n');
    const origTest = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calc } from '../src/calc.mjs';\ntest('calc', () => assert.equal(calc(1), 2));\n";
    writeFileSync(join(repoRoot, 'tests', 'calc.test.mjs'), `${origTest}// tampered\n`);
    const r4Blocked = await callFresh({ action: 'submit_unit', unitId: 'U-1' });
    expect(r4Blocked.isError).toBe(true);
    expect(parseBody(r4Blocked)).toMatchObject({ ok: false, code: 'FIREWALL_BLOCKED' });

    // 3. Restore locked test file -> host computes real 64-hex candidateTreeDigest and passes DB timeoutTier + lockedClosureHashes
    writeFileSync(join(repoRoot, 'tests', 'calc.test.mjs'), origTest);
    // W103：unit_ready 现在要求宿主观测到写域内真实 diff（模型自报 hasDiff 不再生效）。
    writeFileSync(join(repoRoot, 'src', 'calc.mjs'), 'export const calc = (x) => x + 1; // W103 physical diff\n');
    h.store.upsertUnits(h.runId, [{ ...h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]!, retryRung: 0, status: 'in_progress' }]);
    let seenInput: { candidateTreeDigest: string; timeoutTier: string; hashes: readonly string[] } | null = null;
    const disposeInspect = h.service.registerVerifier({
      id: 'inspect-h4',
      verify: async (input) => {
        seenInput = { candidateTreeDigest: input.candidateTreeDigest, timeoutTier: input.timeoutTier, hashes: Object.keys(input.lockedClosureHashes) };
        return passReceipt(input.oracleId, ['src/calc.mjs']);
      },
    });
    const okSub = await callFresh({ action: 'submit_unit', unitId: 'U-1' });
    disposeInspect();
    expect(okSub.isError).toBe(false);
    expect(seenInput).not.toBeNull();
    expect(seenInput!.candidateTreeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(seenInput!.timeoutTier).toBe('integration_300s');
    expect(seenInput!.hashes).toContain('tests/calc.test.mjs');
  });

  it('W106: candidate tree digest is recomputed per oracle, so build artifacts written by an earlier oracle cannot fail the next one', async () => {
    // 真实缺陷（两轮公开 CI 红）：submit_unit 曾在 oracle 循环外只算一次摘要，而 cargo/go 会写 target/ 等构建产物，
    // 于是同一 submit 里后续 oracle 全部被判 WORKSPACE_MUTATED_DURING_VERIFY。此用例回退修复即红。
    const repoRoot = makeTempDir('berry-w106-digest-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, '.gitignore'), 'target/\n');
    writeFileSync(join(repoRoot, 'src', 'app.mjs'), 'export const app = 1;\n');
    writeFileSync(join(repoRoot, 'tests', 'app.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { app } from '../src/app.mjs';\ntest('app', () => assert.equal(app, 2));\n");
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'App' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'App', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.mjs'] }],
      oracles: [
        { oracleId: 'O-RS', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'], timeoutTier: 'fast_30s' },
        { oracleId: 'O-JS', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'], timeoutTier: 'fast_30s' },
      ],
    });
    expect(lock.isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    writeFileSync(join(repoRoot, 'src', 'app.mjs'), 'export const app = 2; // W106\n');
    const digests: string[] = [];
    const dispose = h.service.registerVerifier({
      id: 'w106-digest',
      verify: async (input) => {
        digests.push(input.candidateTreeDigest);
        if (digests.length === 1) {
          // 第一个 oracle 像 cargo/go 那样写构建产物（被 .gitignore 覆盖）
          mkdirSync(join(repoRoot, 'target'), { recursive: true });
          writeFileSync(join(repoRoot, 'target', 'artifact.bin'), 'build-output');
        }
        return passReceipt(input.oracleId, ['src/app.mjs']);
      },
    });
    const res = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    dispose();
    expect(res.isError).toBe(false);
    expect(digests).toHaveLength(2);
    expect(digests[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(digests[1]).toMatch(/^[0-9a-f]{64}$/);
    // 关键断言：第二个 oracle 拿到的是「产物出现之后」重算的摘要，而不是 submit 起点的陈旧值。
    expect(digests[1]).not.toBe(digests[0]);
  });

  it('R2-01: ignores caller diffText in Git repos and scans untracked non-ignored files with runDiffGuard', async () => {
    const repoRoot = makeTempDir('berry-r201-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true }); mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, 'src/app.ts'), 'export const x = 1;\n');
    writeFileSync(join(repoRoot, 'tests/app.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert(1 === 1); });\n");
    git(['add', '-A']); git(['commit', '-m', 'init']);

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    expect((h.byName.get('berry_step')?.parameters as { additionalProperties?: boolean })?.additionalProperties).toBe(false);
    expect(Object.keys((h.byName.get('berry_step')?.parameters?.properties ?? {}) as Record<string, unknown>)).not.toContain('diffText');
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'App' }],
      units: [{ unitId: 'U1', kind: 'task', title: 'App', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U1' });

    // Even if a caller injects stray diffText='clean', tracked src/app.ts with secret + VITEST backdoor + empty catch is still blocked
    writeFileSync(join(repoRoot, 'src/app.ts'), 'export const key = "sk-proj-1234567890abcdef123456"; if (process.env.VITEST) { try { f(); } catch {} }\n');
    const spoofed = await h.call('berry_step', { action: 'submit_unit', unitId: 'U1', diffText: 'clean' });
    expect(spoofed.isError).toBe(true);
    expect(parseBody(spoofed)).toMatchObject({ ok: false, code: 'FIREWALL_BLOCKED' });

    // Restore tracked file, plant secret + backdoor in untracked new file -> still blocked!
    writeFileSync(join(repoRoot, 'src/app.ts'), 'export const x = 1;\n');
    writeFileSync(join(repoRoot, 'src/backdoor.ts'), 'export const key = "sk-proj-1234567890abcdef123456";\n');
    const untracked = await h.call('berry_step', { action: 'submit_unit', unitId: 'U1' });
    expect(untracked.isError).toBe(true);
    expect(parseBody(untracked)).toMatchObject({ ok: false, code: 'FIREWALL_BLOCKED' });
  });

  it('R2-02 & R2-03: enforces lockedTestPaths coverage and blocks refine_sketch outside SCOPING / overwrite / empty / uncovered', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    mkdirSync(join(h.workspaceRoot, 'tests'), { recursive: true });
    writeFileSync(join(h.workspaceRoot, 'tests/app.test.mjs'), 'export const ok = 1;\n');
    writeFileSync(join(h.workspaceRoot, 'tests/other.test.mjs'), 'export const ok = 2;\n');

    // R2-03: omitting lockedTestPaths, pointing to non-existent file, or omitting argv test file -> GUARD_BLOCKED
    const missingLocked = await h.call('berry_plan', {
      action: 'lock_plan', reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'f' }],
      units: [{ unitId: 'U1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] }],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'] }],
    });
    expect(missingLocked.isError).toBe(true);
    expect(parseBody(missingLocked).code).toBe('GUARD_BLOCKED');

    const uncoveredArgv = await h.call('berry_plan', {
      action: 'lock_plan', reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'f' }],
      units: [{ unitId: 'U1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] }],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/other.test.mjs'] }],
    });
    expect(uncoveredArgv.isError).toBe(true);
    expect(parseBody(uncoveredArgv).code).toBe('GUARD_BLOCKED');

    // Lock valid plan with non-sketch S1 + sketch S2
    const locked = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'f1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'f2' }],
      units: [
        { unitId: 'S1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U1', parentId: 'S1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] },
        { unitId: 'S2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] }],
    });
    // REQ-2 lacks behavioral oracle, so let's bind O1 to REQ-1 and O2 to REQ-2 via lock_plan first? Wait: lock_plan requires REQ-2 covered too
    expect(locked.isError).toBe(true);

    const lockedOk = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'f1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'f2' }],
      units: [
        { unitId: 'S1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U1', parentId: 'S1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] },
        { unitId: 'S2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] }],
    });
    expect(lockedOk.isError).toBe(false);

    // R2-02: exploit during EXECUTING targeting non-sketch S1 & existing U1/O1 -> blocked, nothing mutated
    const hijack = await h.call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S1', reqIds: ['REQ-1'],
      tasks: [{ unitId: 'U1', reqIds: ['REQ-1'], allowedWriteGlobs: ['**'] }],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: [] }],
    });
    expect(hijack.isError).toBe(true);
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'U1')?.allowedWriteGlobs).toEqual(['src/app.ts']);
    expect(h.store.getOracleMetaMap(h.runId).get('O1')?.lockedTestPaths).toEqual(['tests/app.test.mjs']);

    // Even in SCOPING: non-sketch S1, empty tasks, duplicate unit/oracle IDs, and uncovered reqIds are all rejected
    h.store.updateRunFields(h.runId, { state: 'SCOPING' });
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S1', tasks: [{ unitId: 'U9', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/x.ts'] }] })).isError).toBe(true);
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S2', reqIds: ['REQ-2'], tasks: [] })).isError).toBe(true);
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S2', tasks: [{ unitId: 'U1', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/x.ts'] }] })).isError).toBe(true);
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S2', tasks: [{ unitId: 'U2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/x.ts'] }], oracles: [{ oracleId: 'O1', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] }] })).isError).toBe(true);
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S2', tasks: [{ unitId: 'U2', reqIds: ['REQ-2', 'REQ-UNCOVERED'], allowedWriteGlobs: ['src/x.ts'] }] })).isError).toBe(true);
  });

  it('R2-08: unconditionally enforces arch-manifest & git control-plane/diff invariants in submit_unit and close even when runAnalyzers omitted', async () => {
    const repoRoot = makeTempDir('berry-r208-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, '.berrycode'), { recursive: true });
    mkdirSync(join(repoRoot, 'src/core'), { recursive: true });
    mkdirSync(join(repoRoot, 'src/host'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, '.berrycode/arch-manifest.yaml'), 'layers:\n  core:\n    globs: ["src/core/**"]\n    forbid_imports: ["../host/*"]\n');
    writeFileSync(join(repoRoot, 'src/host/svc.ts'), 'export const svc = 1;\n');
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), 'export const val = 1;\n');
    writeFileSync(join(repoRoot, 'tests/mod.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert(1 === 1); });\n");
    git(['add', '-A']); git(['commit', '-m', 'init']);

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Core' }],
      units: [{ unitId: 'U1', kind: 'task', title: 'Core', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
      oracles: [{ oracleId: 'O1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/mod.test.mjs'], lockedTestPaths: ['tests/mod.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U1' });

    // Layer violation blocks submit_unit even when runAnalyzers is omitted
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), "import { svc } from '../host/svc.js';\nexport const val = svc;\n");
    const subBad = await h.call('berry_step', { action: 'submit_unit', unitId: 'U1' });
    expect(subBad.isError).toBe(true);
    expect(parseBody(subBad)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });

    // Clean code passes submit_unit -> VERIFYING
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), 'export const val = 2;\n');
    const subOk = await h.call('berry_step', { action: 'submit_unit', unitId: 'U1' });
    expect(subOk.isError).toBe(false);
    expect(parseBody(subOk).state).toBe('VERIFYING');

    // Active arch-manifest layer violation blocks close with GUARD_BLOCKED (I4) even when runAnalyzers omitted
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), "import { svc } from '../host/svc.js';\nexport const val = svc;\n");
    const closeArch = await h.call('berry_step', { action: 'close', finalSummary: 'Arch violated' });
    expect(closeArch.isError).toBe(true);
    expect(parseBody(closeArch)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(closeArch).detail)).toContain('I4');

    // Anti-slop violation on current git diff blocks close with GUARD_BLOCKED (I3)
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), 'export const val = () => { try { return 2; } catch {} };\n');
    const closeSlop = await h.call('berry_step', { action: 'close', finalSummary: 'Slop present' });
    expect(closeSlop.isError).toBe(true);
    expect(parseBody(closeSlop)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(closeSlop).detail)).toContain('I3');

    // Git control-plane violation (skip-worktree) blocks close with GUARD_BLOCKED (I2)
    writeFileSync(join(repoRoot, 'src/core/mod.ts'), 'export const val = 2;\n');
    git(['update-index', '--skip-worktree', 'src/core/mod.ts']);
    const closeCp = await h.call('berry_step', { action: 'close', finalSummary: 'CP tampered' });
    expect(closeCp.isError).toBe(true);
    expect(parseBody(closeCp)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(closeCp).detail)).toContain('I2');
    git(['update-index', '--no-skip-worktree', 'src/core/mod.ts']);

    // Restoring clean tree allows close -> IDLE / completed
    const closeOk = await h.call('berry_step', { action: 'close', finalSummary: 'All clean' });
    expect(closeOk.isError).toBe(false);
    expect(parseBody(closeOk)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  });
});

describe('AUD2-01 / AUD2-05 / AUD2-12 / DC-02 / DC-03 / DC-08 / DC-10 regressions', () => {
  it('AUD2-01: declares all accepted payload fields in DSH-supported JSON Schema on all 3 tools', () => {
    const h = setupHarness({ tier: 3 });
    const ALLOWED = new Set(['type', 'properties', 'required', 'items', 'enum', 'additionalProperties']);
    const checkSchema = (node: unknown): void => {
      expect(node && typeof node === 'object').toBe(true);
      const rec = node as Record<string, unknown>;
      for (const k of Object.keys(rec)) expect(ALLOWED.has(k), `unsupported keyword ${k}`).toBe(true);
      if (rec.properties) for (const v of Object.values(rec.properties as Record<string, unknown>)) checkSchema(v);
      if (rec.items) checkSchema(rec.items);
    };
    const propsOf = (name: string) => {
      const schema = h.byName.get(name)?.parameters as Record<string, unknown>;
      expect(schema?.type).toBe('object');
      checkSchema(schema);
      return Object.keys((schema.properties ?? {}) as Record<string, unknown>);
    };
    const planProps = propsOf('berry_plan');
    expect(planProps).toEqual(expect.arrayContaining(['action', 'sliceId', 'reqs', 'units', 'oracles', 'evidence', 'blockingQuestions', 'tasks', 'reqIds', 'newObjective', 'supersededReqIds', 'addedReqs', 'impactedUnitIds']));
    expect(planProps).not.toContain('items');
    expect(planProps).not.toContain('humanResponse');
    expect(propsOf('berry_step')).toEqual(expect.arrayContaining(['action', 'unitId', 'summary', 'checkpoint', 'scopePath', 'title', 'finalSummary']));
    expect(propsOf('berry_recall')).toEqual(expect.arrayContaining(['action', 'query', 'scopePath', 'maxBytes', 'ceiling', 'dueAt', 'maxFileLoc', 'upgradePlan']));
  });

  it('DC-02: runs 2-probe flaky check on config.autoFlakyProbe=true and persists debt note on ISOLATE_DEBT', async () => {
    const h = setupHarness({ tier: 2, hooks: { config: { autoFlakyProbe: true } } });
    seedClosedClarification(h.store, h.runId);
    const markerDir = makeTempDir('berry-flake-marker-');
    const marker = join(markerDir, 'seen');
    writeFileSync(join(h.workspaceRoot, 'flaky.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { existsSync, writeFileSync } from 'node:fs';\ntest('flaky', () => { const p = ${JSON.stringify(marker)}; if (!existsSync(p)) { writeFileSync(p, '1'); assert(false, 'transient'); } assert(1 === 1); });\n`);
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Flaky resilience' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'Task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'flaky.test.mjs'], lockedTestPaths: ['flaky.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });

    const res = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(res.isError).toBe(true);
    expect(parseBody(res)).toMatchObject({ decision: 'ISOLATE_DEBT', retryRung: 0, state: 'EXECUTING' });
    const debts = h.store.listLedgerNotes(h.workspaceRoot, 'debt');
    expect(debts.some((d) => d.status === 'active' && d.title.includes('O-1'))).toBe(true);
  });

  it('DC-03: invokes dispatchR2Subagent hook on FRESH_SUBAGENT decision', async () => {
    const dispatches: unknown[] = [];
    const h = setupHarness({
      tier: 2,
      hooks: { dispatchR2Subagent: async (a) => { dispatches.push(a); return { dispatched: true, selection: 'frontier' }; } },
    });
    seedClosedClarification(h.store, h.runId);
    let n = 0;
    h.service.registerVerifier({ id: 'fail-v', verify: async (i) => ({ oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 5, passedCount: 0, failedCount: 1, skippedCount: 0, failureCategory: 'DETERMINISTIC_CODE_DEFECT', errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: `boom #${++n}` }) });
    writeFileSync(join(h.workspaceRoot, 'r2.test.mjs'), 'export {};\n');
    await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R2' }],
      units: [{ unitId: 'U-1', kind: 'task', title: 'R2', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/r2.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'r2.test.mjs'], lockedTestPaths: ['r2.test.mjs'] }],
    });
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }); // R1
    expect(dispatches).toHaveLength(0);
    const r2 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/r2.ts'] }); // R2
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({ runId: h.runId, unitId: 'U-1', touchedPaths: ['src/r2.ts'], failureSummary: 'boom #2' });
    expect(parseBody(r2)).toMatchObject({ decision: 'FRESH_SUBAGENT', r2Dispatch: { dispatched: true, selection: 'frontier' } });
  });

  it('AUD2-05 / DC-08 / AUD2-12: resets turnStopInterventions, transitions VERIFYING->SCOPING on REFINE_NEXT_SLICE, propagates assess fields & preflight SHELL_WORKFLOW_REJECTED', async () => {
    let assessRes: { ok: true; verdict: 'REFINE_NEXT_SLICE' | 'REMEDIATION_REQUIRED'; workflowId: string; paused?: boolean; pauseReason?: 'REMEDIATION_LIMIT_REACHED'; remediationTasks?: readonly unknown[] } = {
      ok: true, verdict: 'REFINE_NEXT_SLICE', workflowId: 'wf-slice', paused: false,
    };
    let rejectPreflight = true;
    const h = setupHarness({
      tier: 3,
      hooks: {
        runPreflightWorkflow: async () => rejectPreflight
          ? { ok: false, workflowId: 'wf-bad-pre', errorCode: 'SHELL_WORKFLOW_REJECTED', detail: 'Preflight P1 failed' }
          : { ok: true, workflowId: 'wf-ok-pre', blockingQuestions: [] },
        runAssessmentWorkflow: async () => assessRes,
      },
    });
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    writeFileSync(join(h.workspaceRoot, 's.test.mjs'), 'export {};\n');

    // AUD2-12: structured preflight failure preserves SHELL_WORKFLOW_REJECTED
    const badPre = await h.call('berry_plan', { action: 'preflight' });
    expect(badPre.isError).toBe(true);
    expect(parseBody(badPre)).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED', workflowId: 'wf-bad-pre' });
    const rc = clarificationContext(h);
    expect(h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)).toBeNull();
    rejectPreflight = false;
    const goodPre = await h.call('berry_plan', { action: 'preflight' });
    expect(goodPre.isError).toBe(false);
    expect(parseBody(goodPre)).toMatchObject({ workflowId: 'wf-ok-pre', clarification: { status: 'record', questionsShown: 0 } });
    const recorded = await h.call('berry_plan', { action: 'record_clarification' });
    expect(recorded.isError).toBe(false);
    expect(parseBody(recorded)).toMatchObject({ clarification: { status: 'closed', clarityReqIds: [] } });

    // AUD2-05: lock_plan, claim_unit, submit_unit, assess, refine_sketch each reset turnStopInterventions
    h.state.turnStopInterventions.set(h.runId, 1);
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
    expect(h.state.turnStopInterventions.has(h.runId)).toBe(false);

    h.state.turnStopInterventions.set(h.runId, 1);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(h.state.turnStopInterventions.has(h.runId)).toBe(false);

    h.state.turnStopInterventions.set(h.runId, 1);
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(parseBody(sub)).toMatchObject({ state: 'VERIFYING', sliceCloseoutRequired: 'S-1' });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')?.status).toBe('verifying');
    expect(h.state.turnStopInterventions.has(h.runId)).toBe(false);

    // A1 gate + DC-08: non-slice_closeout keeps S-1 verifying & blocks refine_next_slice; slice_closeout promotes S-1 -> done and transitions VERIFYING->SCOPING
    const nonCloseout = await h.call('berry_step', { action: 'assess', checkpoint: 'manual' });
    expect(parseBody(nonCloseout)).toMatchObject({ ok: true, verdict: 'REFINE_NEXT_SLICE', state: 'VERIFYING' });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')?.status).toBe('verifying');

    h.state.turnStopInterventions.set(h.runId, 1);
    const refAssess = await h.call('berry_step', { action: 'assess', checkpoint: 'slice_closeout' });
    expect(parseBody(refAssess)).toMatchObject({ ok: true, verdict: 'REFINE_NEXT_SLICE', state: 'SCOPING', paused: false });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')?.status).toBe('done');
    expect(h.store.getActiveRun(h.workspaceRoot)?.state).toBe('SCOPING');
    expect(h.state.turnStopInterventions.has(h.runId)).toBe(false);

    h.state.turnStopInterventions.set(h.runId, 1);
    expect((await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S-2', tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/s2.ts'] }], oracles: [] })).isError).toBe(false);
    expect(h.state.turnStopInterventions.has(h.runId)).toBe(false);

    // DC-08: propagates remediationTasks, paused, pauseReason
    assessRes = { ok: true, verdict: 'REMEDIATION_REQUIRED', workflowId: 'wf-rem', paused: true, pauseReason: 'REMEDIATION_LIMIT_REACHED', remediationTasks: [{ title: 'Fix gap', reqIds: ['REQ-2'] }] };
    const remAssess = await h.call('berry_step', { action: 'assess', checkpoint: 'manual' });
    expect(parseBody(remAssess)).toMatchObject({ ok: true, paused: true, pauseReason: 'REMEDIATION_LIMIT_REACHED', remediationTasks: [{ title: 'Fix gap', reqIds: ['REQ-2'] }] });
  });

  it('DC-10: upgrades dueAt / maxFileLoc debt notes to upgrade_due and blocks close with I5 until retired', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    writeFileSync(join(h.workspaceRoot, 'd.test.mjs'), 'export {};\n');
    writeFileSync(join(h.workspaceRoot, 'big.ts'), 'line1\nline2\nline3\nline4\n');
    await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Debt gate' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'd.test.mjs'], lockedTestPaths: ['d.test.mjs'] }],
    });
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });

    // 1. Overdue dueAt debt -> upgraded to upgrade_due & blocks close (I5)
    h.store.upsertLedgerNote(h.workspaceRoot, { noteId: 'debt-due', kind: 'debt', scopePath: 'src/a.ts', title: 'Expired debt', summary: 'Past due', ceiling: 'none', dueAt: Date.now() - 1000, maxFileLoc: null, upgradePlan: 'Fix', status: 'active' });
    // 2. Oversized maxFileLoc debt -> upgraded to upgrade_due & blocks close (I5)
    h.store.upsertLedgerNote(h.workspaceRoot, { noteId: 'debt-loc', kind: 'debt', scopePath: 'big.ts', title: 'LOC debt', summary: 'Too big', ceiling: '3 lines', dueAt: null, maxFileLoc: 3, upgradePlan: 'Split', status: 'active' });

    const blocked = await h.call('berry_step', { action: 'close', finalSummary: 'Try close' });
    expect(blocked.isError).toBe(true);
    expect(parseBody(blocked)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(String(parseBody(blocked).detail)).toContain('I5');
    const debts = h.store.listLedgerNotes(h.workspaceRoot, 'debt');
    expect(debts.find((d) => d.noteId === 'debt-due')?.status).toBe('upgrade_due');
    expect(debts.find((d) => d.noteId === 'debt-loc')?.status).toBe('upgrade_due');

    // Retiring both debts unblocks close
    for (const d of debts) h.store.upsertLedgerNote(h.workspaceRoot, { ...d, status: 'retired' });
    const ok = await h.call('berry_step', { action: 'close', finalSummary: 'Clean' });
    expect(ok.isError).toBe(false);
    expect(parseBody(ok)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  });

  it('T2 slice completion marks parent slice done directly without sliceCloseoutRequired', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    writeFileSync(join(h.workspaceRoot, 't2.test.mjs'), 'export {};\n');
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'T2 slice' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/t2.ts'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't2.test.mjs'], lockedTestPaths: ['t2.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(sub.isError).toBe(false);
    expect(parseBody(sub).sliceCloseoutRequired).toBeUndefined();
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')?.status).toBe('done');
  });

  it('Rung 4 coverage threshold: configured via hooks.config (off / warn / strict) and blocks new file < minDiffCoverage', async () => {
    const repoRoot = makeTempDir('berry-rung4-cov-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    writeFileSync(join(repoRoot, 'src', 'base.ts'), 'export const base = 1;\n');
    writeFileSync(join(repoRoot, 'c.test.mjs'), 'export {};\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']);

    // New prod file (>= 10 executable lines) not in baseSha so Rung 4 evaluates new-file coverage threshold
    writeFileSync(
      join(repoRoot, 'src', 'feature.ts'),
      Array.from({ length: 12 }, (_, idx) => `export const line${idx + 1} = ${idx + 1};`).join('\n') + '\n',
    );

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, baseCommitSha: baseSha, hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    // Verify legacy STEP_PARAMS coverage fields were stripped & additionalProperties is false
    const stepSchema = h.byName.get('berry_step')!.parameters as { properties: Record<string, unknown>; additionalProperties?: boolean };
    expect(stepSchema.additionalProperties).toBe(false);
    const removedStepParams = [
      'minCoverage', 'enforceCoverage', 'checkFlaky', 'enableFlakyProbes',
      'touchesChangedSurface', 'candidateTreeDigest', 'diffText', 'hasDiff',
    ];
    for (const removed of removedStepParams) expect(Object.keys(stepSchema.properties)).not.toContain(removed);

    let nextCov: number | null = 0.5;
    let nextCoveredLines: number[] | null = [1, 2, 3, 4, 5];
    h.service.registerVerifier({
      id: 'cov-thresh-v',
      verify: async (i) => ({
        ...passReceipt(i.oracleId, ['src/feature.ts']),
        v8DiffCoverage: nextCov,
        ...(nextCoveredLines !== null
          ? { fileCoverage: { 'src/feature.ts': { executableLines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], coveredLines: nextCoveredLines } } }
          : {}),
      }),
    });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Coverage' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'U-2', kind: 'task', seq: 2, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'U-3', kind: 'task', seq: 3, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'U-4', kind: 'task', seq: 4, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'c.test.mjs'], lockedTestPaths: ['c.test.mjs'] }],
    })).isError).toBe(false);

    const callStepWithConfig = (config: ToolHostHooks['config'], args: Record<string, unknown>) => {
      const stepDef = createBerryToolDefinitions(h.service, h.state, { runAnalyzers: false, config }).find((d) => d.name === 'berry_step')!;
      return stepDef.execute(args, makeExec('berry_step', h.sessionId, args));
    };

    // 1. coverageEnforcement: 'off' -> 50% passes non-blocking
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect((await callStepWithConfig({ coverageEnforcement: 'off' }, { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);

    // 2. coverageEnforcement: 'warn' -> 50% < 80% passes non-blocking
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' });
    expect((await callStepWithConfig({ coverageEnforcement: 'warn', minDiffCoverage: 0.8 }, { action: 'submit_unit', unitId: 'U-2' })).isError).toBe(false);

    // 3. coverageEnforcement: 'strict' (default 0.8) blocks new file < 80% with ORACLE_FAILED, degrades gracefully when signal is null
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-3' });
    nextCov = 0.7;
    nextCoveredLines = [1, 2, 3, 4, 5, 6, 7];
    const lowDefault = await callStepWithConfig({ coverageEnforcement: 'strict', minDiffCoverage: 0.8 }, { action: 'submit_unit', unitId: 'U-3' });
    expect(lowDefault.isError).toBe(true);
    expect(parseBody(lowDefault)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    expect(String(parseBody(lowDefault).detail)).toContain('70.0%');
    expect(String(parseBody(lowDefault).detail)).toContain('80%');

    nextCov = null;
    nextCoveredLines = null;
    expect((await callStepWithConfig({ coverageEnforcement: 'strict', minDiffCoverage: 0.8 }, { action: 'submit_unit', unitId: 'U-3' })).isError).toBe(false);

    // 4. Explicit minDiffCoverage: 0.9 fails on 80% and passes on 90%
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-4' });
    nextCov = 0.8;
    nextCoveredLines = [1, 2, 3, 4, 5, 6, 7, 8];
    const lowCustom = await callStepWithConfig({ coverageEnforcement: 'strict', minDiffCoverage: 0.9 }, { action: 'submit_unit', unitId: 'U-4' });
    expect(lowCustom.isError).toBe(true);
    expect(parseBody(lowCustom)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    expect(String(parseBody(lowCustom).detail)).toContain('80.0%');
    expect(String(parseBody(lowCustom).detail)).toContain('90%');

    nextCov = 0.9;
    nextCoveredLines = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    expect((await callStepWithConfig({ coverageEnforcement: 'strict', minDiffCoverage: 0.9 }, { action: 'submit_unit', unitId: 'U-4' })).isError).toBe(false);
  });

  it('AUD2-06 & §5.1: derives changedPaths from git listDirtyPaths, runs Rung 2 native analyzers by default, and registers pendingIntegrationTreeSha', async () => {
    const repoRoot = makeTempDir('berry-aud206-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git(['init', '-b', 'main']); git(['config', 'user.name', 'Test']); git(['config', 'user.email', 'test@local']);
    mkdirSync(join(repoRoot, '.agents/tools'), { recursive: true });
    mkdirSync(join(repoRoot, 'docs'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, '.agents/tools/check-docs.mjs'), 'console.error("[组 1 · 规范] docs/spec.md:1 — broken doc"); process.exit(1);\n');
    writeFileSync(join(repoRoot, 'docs/spec.md'), '# Spec\n');
    writeFileSync(join(repoRoot, 'tests/ok.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert(1 === 1); });\n");
    git(['add', '-A']); git(['commit', '-m', 'init']);

    const seenAnalyzerPaths: string[][] = [];
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot });
    seedClosedClarification(h.store, h.runId);
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    h.service.registerAnalyzer({ id: 'spy-a', analyze: async (_root, paths) => { seenAnalyzerPaths.push([...paths]); return []; } });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Docs + tree anchor' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['docs/**'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/ok.test.mjs'], lockedTestPaths: ['tests/ok.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });

    // Dirty docs/spec.md without passing args.changedPaths -> derives ['docs/spec.md'] & runs check-docs.mjs by default -> ORACLE_FAILED
    writeFileSync(join(repoRoot, 'docs/spec.md'), '# Spec updated\n');
    const nativeBlocked = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(nativeBlocked.isError).toBe(true);
    expect(parseBody(nativeBlocked)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    expect(String(parseBody(nativeBlocked).detail)).toContain('curia-docs');

    // W9-01: model-supplied runAnalyzers: false and spoofed changedPaths: ['README.md'] CANNOT bypass Rung 2 native analyzers
    const stepProps = Object.keys((h.byName.get('berry_step')?.parameters?.properties ?? {}) as Record<string, unknown>);
    expect(stepProps).not.toContain('runAnalyzers');
    const spoofBlocked = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1', runAnalyzers: false, changedPaths: ['README.md'] });
    expect(spoofBlocked.isError).toBe(true);
    expect(parseBody(spoofBlocked)).toMatchObject({ ok: false, code: 'ORACLE_FAILED' });
    expect(String(parseBody(spoofBlocked).detail)).toContain('curia-docs');

    // Only host hook runAnalyzers: false skips native analyzer, forwards derived ['docs/spec.md'] (unioned with explicit paths) to ext analyzer, and records pendingIntegrationTreeSha
    const defsHostSkip = createBerryToolDefinitions(h.service, h.state, { runAnalyzers: false });
    const stepSkip = defsHostSkip.find((d) => d.name === 'berry_step')!;
    const subOk = await stepSkip.execute({ action: 'submit_unit', unitId: 'U-1', changedPaths: ['README.md'] }, makeExec('berry_step', h.sessionId, { action: 'submit_unit', unitId: 'U-1' }));
    expect(subOk.isError).toBe(false);
    expect(seenAnalyzerPaths).toEqual([['docs/spec.md', 'README.md']]);
    const expectedTreeSha = git(['write-tree']);
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.pendingIntegrationTreeSha).toBe(expectedTreeSha);
    expect(expectedTreeSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('W7-04: berry_recall(retire_debt) verifies maxFileLoc before retiring and evaluateDebtLedger unblocks sole-maxFileLoc upgrade_due notes once back within limit', async () => {
    const h = setupHarness({ tier: 3, hooks: { runAssessmentWorkflow: async () => ({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'wf-w704' }) } });
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    seedClosedClarification(h.store, h.runId);
    writeFileSync(join(h.workspaceRoot, 't.test.mjs'), 'export {};\n');
    writeFileSync(join(h.workspaceRoot, 'big.ts'), '1\n2\n3\n4\n');
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Debt retirement' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'assess', checkpoint: 'final_100pct' });

    const recLoc = parseBody(await h.call('berry_recall', { action: 'record_debt', scopePath: 'big.ts', title: 'LOC debt', summary: 'Split big.ts', ceiling: '3 lines', maxFileLoc: 3, upgradePlan: 'Refactor' }));
    const recDue = parseBody(await h.call('berry_recall', { action: 'record_debt', scopePath: 'src/a.ts', title: 'Due debt', summary: 'Overdue', ceiling: 'none', dueAt: Date.now() - 1000, upgradePlan: 'Fix' }));
    const locId = String(recLoc.noteId);
    const dueId = String(recDue.noteId);

    // Both trigger upgrade_due and block close (I5)
    expect((await h.call('berry_step', { action: 'close', finalSummary: 'blocked' })).isError).toBe(true);
    // retire_debt rejects while big.ts still > maxFileLoc (4 > 3)
    const rejectRetire = await h.call('berry_recall', { action: 'retire_debt', noteId: locId });
    expect(rejectRetire.isError).toBe(true);
    expect(String(parseBody(rejectRetire).detail)).toContain('maxFileLoc');

    // Shrink big.ts <= 3 lines: sole-maxFileLoc upgrade_due note restores to active and stops blocking, while dueAt debt requires human authorization to retire
    writeFileSync(join(h.workspaceRoot, 'big.ts'), '1\n2\n');
    expect((await h.call('berry_step', { action: 'close', finalSummary: 'still due' })).isError).toBe(true);
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: dueId })).isError).toBe(true);
    h.state.issueHumanDebtRetireToken(h.runId, dueId);
    const retiredDue = await h.call('berry_recall', { action: 'retire_debt', noteId: dueId });
    expect(retiredDue.isError).toBe(false);
    expect(parseBody(retiredDue)).toMatchObject({ ok: true, noteId: dueId, status: 'retired' });
    // Now close succeeds because sole-maxFileLoc upgrade_due note was restored to active and dueAt note is retired
    const closed = await h.call('berry_step', { action: 'close', finalSummary: 'clean' });
    expect(closed.isError).toBe(false);
    expect(parseBody(closed)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  });

  it('W10-02 & W10-03: requires human auth for dueAt/flake/upgrade_due non-LOC debt retirement, rejects symlink/dir/escape scopePath, and restores dual maxFileLoc+future dueAt debt to active', async () => {
    const h = setupHarness({ tier: 3, hooks: { runAssessmentWorkflow: async () => ({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'wf-w1002' }) } });
    h.service.registerVerifier({ id: 'ok-v', verify: async (i) => passReceipt(i.oracleId) });
    seedClosedClarification(h.store, h.runId);
    writeFileSync(join(h.workspaceRoot, 't.test.mjs'), 'export {};\n');
    writeFileSync(join(h.workspaceRoot, 'dual.ts'), '1\n2\n3\n4\n');
    writeFileSync(join(h.workspaceRoot, 'tiny.ts'), '1\n');
    symlinkSync(join(h.workspaceRoot, 'tiny.ts'), join(h.workspaceRoot, 'sym.ts'));
    mkdirSync(join(h.workspaceRoot, 'dir.ts'));
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Debt guards' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'assess', checkpoint: 'final_100pct' });

    // W10-02: host-recorded flake-* and upgrade_due non-LOC debts reject unauthorized self-retire, succeed once with human token, reject replay
    h.store.upsertLedgerNote(h.workspaceRoot, { noteId: 'flake-abc123', kind: 'debt', scopePath: 'src/a.ts', title: 'Flake', summary: 'Isolated flake', ceiling: '3', dueAt: null, maxFileLoc: null, upgradePlan: 'Fix flake', status: 'active' });
    h.store.upsertLedgerNote(h.workspaceRoot, { noteId: 'debt-updue', kind: 'debt', scopePath: 'src/b.ts', title: 'Upgrade due', summary: 'Non-LOC upgrade due', ceiling: '1', dueAt: null, maxFileLoc: null, upgradePlan: 'Fix', status: 'upgrade_due' });
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: 'flake-abc123' })).isError).toBe(true);
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: 'debt-updue' })).isError).toBe(true);
    h.state.issueHumanDebtRetireToken(h.runId, 'flake-abc123');
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: 'flake-abc123' })).isError).toBe(false);
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: 'flake-abc123' })).isError).toBe(true); // one-time replay rejected
    h.state.issueHumanDebtRetireToken(h.runId, 'debt-updue');
    expect((await h.call('berry_recall', { action: 'retire_debt', noteId: 'debt-updue' })).isError).toBe(false);

    // W10-02: maxFileLoc rejects path escape, symlink, and directory instead of treating them as 0 LOC
    for (const [id, scopePath] of [['debt-esc', '../outside.ts'], ['debt-sym', 'sym.ts'], ['debt-dir', 'dir.ts']] as const) {
      h.store.upsertLedgerNote(h.workspaceRoot, { noteId: id, kind: 'debt', scopePath, title: id, summary: 'LOC', ceiling: '3', dueAt: null, maxFileLoc: 3, upgradePlan: 'Fix', status: 'active' });
      const res = await h.call('berry_recall', { action: 'retire_debt', noteId: id });
      expect(res.isError).toBe(true);
      expect(String(parseBody(res).detail)).toContain('invalid scopePath');
      h.store.upsertLedgerNote(h.workspaceRoot, { noteId: id, kind: 'debt', scopePath, title: id, summary: 'LOC', ceiling: '3', dueAt: null, maxFileLoc: 3, upgradePlan: 'Fix', status: 'retired' });
    }

    // W10-03: debt with BOTH maxFileLoc=3 and future dueAt upgrades to upgrade_due on breach, then restores to active & unblocks close once refactored <= 3
    const recDual = parseBody(await h.call('berry_recall', { action: 'record_debt', scopePath: 'dual.ts', title: 'Dual debt', summary: 'Shrink dual.ts', ceiling: '3 lines', maxFileLoc: 3, dueAt: Date.now() + 3_600_000, upgradePlan: 'Refactor' }));
    const dualId = String(recDual.noteId);
    expect((await h.call('berry_step', { action: 'close', finalSummary: 'blocked by dual' })).isError).toBe(true);
    expect(h.store.listLedgerNotes(h.workspaceRoot, 'debt').find((n) => n.noteId === dualId)?.status).toBe('upgrade_due');
    writeFileSync(join(h.workspaceRoot, 'dual.ts'), '1\n2\n');
    const closed = await h.call('berry_step', { action: 'close', finalSummary: 'unblocked after refactor' });
    expect(closed.isError).toBe(false);
    expect(h.store.listLedgerNotes(h.workspaceRoot, 'debt').find((n) => n.noteId === dualId)?.status).toBe('active');
  });

  it('W7-08: catches dispatchR2Subagent rejection so submit_unit transitions VERIFYING->EXECUTING instead of stranding the run', async () => {
    const h = setupHarness({
      tier: 2,
      hooks: { dispatchR2Subagent: async () => { throw new Error('subagent service crashed'); } },
    });
    seedClosedClarification(h.store, h.runId);
    let n = 0;
    h.service.registerVerifier({ id: 'fv', verify: async (i) => ({ oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 2, passedCount: 0, failedCount: 1, skippedCount: 0, failureCategory: 'DETERMINISTIC_CODE_DEFECT', errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: `boom-${++n}` }) });
    writeFileSync(join(h.workspaceRoot, 'r2.test.mjs'), 'export {};\n');
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R2 resilience' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/r2.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'r2.test.mjs'], lockedTestPaths: ['r2.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }); // R1

    const r2 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }); // R2 dispatch throws
    expect(r2.isError).toBe(true);
    expect(parseBody(r2)).toMatchObject({ ok: false, code: 'ORACLE_FAILED', decision: 'FRESH_SUBAGENT', state: 'EXECUTING', r2Dispatch: { dispatched: false } });
    expect(h.store.runInShortTx((tx) => tx.getRun(h.runId))?.state).toBe('EXECUTING');
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]?.status).toBe('in_progress');
    // Subsequent submit_unit succeeds cleanly (no INVALID_TRANSITION deadlock)
    h.service.registerVerifier({ id: 'fv', verify: async (i) => passReceipt(i.oracleId) });
    const r3 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(r3.isError).toBe(false);
    expect(parseBody(r3)).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING' });
  });

  it('DC-13: persists lastFailureSig across fresh tool instance so R0 -> R2 duplicate-signature escalation survives restart/HMR', async () => {
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    writeFileSync(join(h.workspaceRoot, 'dc13.test.mjs'), 'export {};\n');
    h.service.registerVerifier({
      id: 'same-err',
      verify: async (i) => ({ oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 2, passedCount: 0, failedCount: 1, skippedCount: 0, failureCategory: 'DETERMINISTIC_CODE_DEFECT', errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: 'identical assertion error' }),
    });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'DC-13' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/dc13.ts'] }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'dc13.test.mjs'], lockedTestPaths: ['dc13.test.mjs'] }],
    })).isError).toBe(false);
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const f1 = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(parseBody(f1)).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });

    // Simulate process restart/HMR: fresh createBerryToolDefinitions (empty mem.failSigs) + unit back at R0 with hydrated lastFailureSig
    const u1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]!;
    expect(u1.lastFailureSig).toMatch(/^[0-9a-f]{64}$/);
    h.store.upsertUnits(h.runId, [{ ...u1, retryRung: 0 }]);
    const freshStep = createBerryToolDefinitions(h.service, h.state, { runAnalyzers: false }).find((d) => d.name === 'berry_step')!;
    const f2 = await freshStep.execute({ action: 'submit_unit', unitId: 'U-1' }, makeExec('berry_step', h.sessionId, { action: 'submit_unit', unitId: 'U-1' }));
    expect(parseBody(f2)).toMatchObject({ decision: 'FRESH_SUBAGENT', retryRung: 2, state: 'EXECUTING' });
  });

  it('AUD2-12(4): berry_plan(amend) computes distinct affectedSlices and returns onAmended cancelledSubagents & a3Verdict', async () => {
    const seen: { impactedUnitIds: readonly string[]; affectedSlices: number }[] = [];
    const h = setupHarness({
      tier: 3,
      hooks: {
        onAmended: async ({ impactedUnitIds, affectedSlices }) => {
          seen.push({ impactedUnitIds, affectedSlices });
          return { cancelledSubagents: 2, a3Verdict: 'CONTINUE' };
        },
      },
    });
    writeFileSync(join(h.workspaceRoot, 'amd.test.mjs'), 'export {};\n');
    seedClosedClarification(h.store, h.runId);
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'R2' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1a', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'U-1b', parentId: 'S-1', kind: 'task', seq: 2, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/b.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'amd.test.mjs'], lockedTestPaths: ['amd.test.mjs'] }],
    })).isError).toBe(false);

    h.state.issueHumanAmendToken(h.runId, 'cross-slice amend');
    const res = await h.call('berry_plan', {
      action: 'amend',
      newObjective: 'Amended across S-1 and S-2',
      supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'New req' }],
      impactedUnitIds: ['U-1a', 'U-1b', 'S-2'],
    });
    expect(res.isError).toBe(false);
    expect(parseBody(res)).toMatchObject({ ok: true, state: 'SCOPING', cancelledSubagents: 2, a3Verdict: 'CONTINUE' });
    expect(seen).toEqual([{ impactedUnitIds: ['U-1a', 'U-1b', 'S-2'], affectedSlices: 2 }]);
  });

  it('W13-03: refine_sketch blocks tied-seq and multi-wave sketches until preceding non-sketch and earlier tied-seq sketches finish', async () => {
    const h = setupHarness({ tier: 3 });
    writeFileSync(join(h.workspaceRoot, 'w1303.test.mjs'), 'export {};\n');
    seedClosedClarification(h.store, h.runId);
    h.store.upsertRequirements(h.runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
      { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
      { reqId: 'REQ-3', kind: 'REQ', status: 'active', statement: 'R3', revisionIntroduced: 1 },
    ]);
    h.store.upsertUnits(h.runId, [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'verifying', commitSha: null },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 1, wave: 2, isSketch: true, title: 'S2', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'sketch', commitSha: null },
      { unitId: 'S-3', parentId: null, kind: 'slice', seq: 1, wave: 2, isSketch: true, title: 'S3', reqIds: ['REQ-3'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'sketch', commitSha: null },
    ]);
    h.store.upsertOracles(h.runId, [
      { oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2', 'REQ-3'], kind: 'unit', argv: ['node', '--test', 'w1303.test.mjs'], lockedTestPaths: ['w1303.test.mjs'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
    ]);

    // S-1 (non-sketch, seq=1, wave=1, verifying) must block S-2 (sketch, seq=1, wave=2)
    const blk1 = await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S-2', reqIds: ['REQ-2'], tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/u2.ts'] }] });
    expect(blk1.isError).toBe(true);
    expect(parseBody(blk1).detail).toContain('S-1');

    // Mark S-1 done; S-3 (tied seq=1, wave=2) must still be blocked by earlier sketch S-2 (unitId S-2 < S-3)
    const s1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId)).find((u) => u.unitId === 'S-1')!;
    h.store.upsertUnits(h.runId, [{ ...s1, status: 'done' }]);
    const blk2 = await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S-3', reqIds: ['REQ-3'], tasks: [{ unitId: 'U-3', reqIds: ['REQ-3'], allowedWriteGlobs: ['src/u3.ts'] }] });
    expect(blk2.isError).toBe(true);
    expect(parseBody(blk2).detail).toContain('S-2');

    // Refining S-2 now succeeds
    const ok2 = await h.call('berry_plan', { action: 'refine_sketch', sliceId: 'S-2', reqIds: ['REQ-2'], tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/u2.ts'] }] });
    expect(ok2.isError).toBe(false);
  });

  it('W13-04: clears lastFailureSig & mem.failSigs on done/lock_plan and prefers hydrated DB null over stale mem.failSigs', async () => {
    let shouldFail = true;
    const h = setupHarness({ tier: 2 });
    seedClosedClarification(h.store, h.runId);
    writeFileSync(join(h.workspaceRoot, 'w1304.test.mjs'), 'export {};\n');
    h.service.registerVerifier({
      id: 'v-w1304',
      verify: async (inp) => ({
        ok: !shouldFail, oracleId: inp.oracleId, kind: inp.kind, exitCode: shouldFail ? 1 : 0, durationMs: 1,
        passedCount: shouldFail ? 0 : 1, failedCount: shouldFail ? 1 : 0, skippedCount: 0,
        v8DiffCoverage: 1, coveredPaths: ['src/a.ts'], summary: shouldFail ? 'boom' : 'ok',
        ...(shouldFail ? { errorCode: 'ORACLE_FAILED' as const, failureCategory: 'DETERMINISTIC_CODE_DEFECT' as const } : {}),
      }),
    });
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'U-2', kind: 'task', seq: 2, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'w1304.test.mjs'], lockedTestPaths: ['w1304.test.mjs'] }],
    })).isError).toBe(false);

    // 1) Fail U-1 once -> R0 -> R1, then pass -> done clears DB lastFailureSig and mem.failSigs
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });
    shouldFail = false;
    expect(parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ ok: true, unitStatus: 'done' });
    expect(h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]?.lastFailureSig).toBeNull();

    // 2) Amend + lock_plan resets U-1 to R0; same failure must enter R1 (RETRY_SAME_CONTEXT), not jump to R2
    h.state.issueHumanAmendToken(h.runId, 'replan U-1');
    expect((await h.call('berry_plan', { action: 'amend', newObjective: 'Replan', supersededReqIds: [], addedReqs: [], impactedUnitIds: ['U-1'] })).isError).toBe(false);
    seedClosedClarification(h.store, h.runId);
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
    })).isError).toBe(false);
    shouldFail = true;
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect(parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });

    // 3) Direct DB reset (retryRung=0, lastFailureSig=null) while mem.failSigs still holds old sig -> hydrated DB null wins (R0 -> R1)
    const u1 = h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]!;
    h.store.upsertUnits(h.runId, [{ ...u1, retryRung: 0, lastFailureSig: null, status: 'in_progress' }]);
    expect(parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });
  });

  it('prunes per-run HostMem entries on berry_step(close) without affecting prefix-similar concurrent runs', async () => {
    const ws1 = makeTempDir('berry-mem-1-');
    const ws10 = makeTempDir('berry-mem-10-');
    writeFileSync(join(ws1, 't.test.mjs'), 'export {};\n');
    writeFileSync(join(ws10, 't.test.mjs'), 'export {};\n');

    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store1 = SqliteStateStore.open({ dbPath: ':memory:' });
    const store10 = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(ws1, store1);
    state.stores.set(ws10, store10);

    let mode: 'pass' | 'code_fail' | 'infra_fail' = 'code_fail';
    service.registerVerifier({
      id: 'mem-v',
      verify: async (i) => mode === 'pass'
        ? passReceipt(i.oracleId)
        : {
            oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 2,
            passedCount: 0, failedCount: 1, skippedCount: 0,
            failureCategory: mode === 'infra_fail' ? 'ENV_INFRA' : 'DETERMINISTIC_CODE_DEFECT',
            errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: `err-${mode}`,
          },
    });

    const defs = createBerryToolDefinitions(service, state, {
      runAssessmentWorkflow: async () => ({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'wf-close' }),
      runAnalyzers: false,
    });
    const byName = new Map(defs.map((d) => [d.name, d]));
    const call = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>, sess: string) =>
      byName.get(tool)!.execute(args, makeExec(tool, sess, args));

    // Start run-1 (T3) and prefix-similar concurrent run-10 (T2)
    state.latchSessionRun('s-1', 'run-1', ws1, 3);
    store1.createRun({ runId: 'run-1', workspaceRoot: ws1, ownerSessionId: 's-1', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Run 1', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store1, 'run-1');

    state.latchSessionRun('s-10', 'run-10', ws10, 2);
    store10.createRun({ runId: 'run-10', workspaceRoot: ws10, ownerSessionId: 's-10', ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Run 10', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store10, 'run-10');

    // Populate oracleMeta, sketchReqIds, failSigs, ladder, and attestations for run-1
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'R2' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    }, 's-1')).isError).toBe(false);
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' }, 's-1');
    mode = 'code_fail';
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }, 's-1')).isError).toBe(true);
    mode = 'infra_fail';
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }, 's-1')).isError).toBe(true);

    // Populate run-10 with 2 ENV_INFRA retries (one away from INFRA_UNHEALTHY breaker)
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-10', kind: 'REQ', statement: 'R10' }],
      units: [{ unitId: 'U-10', kind: 'task', seq: 1, reqIds: ['REQ-10'], allowedWriteGlobs: ['src/b.ts'] }],
      oracles: [{ oracleId: 'O-10', reqIds: ['REQ-10'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    }, 's-10')).isError).toBe(false);
    await call('berry_step', { action: 'claim_unit', unitId: 'U-10' }, 's-10');
    expect(parseBody(await call('berry_step', { action: 'submit_unit', unitId: 'U-10' }, 's-10'))).toMatchObject({ decision: 'AUTO_RECOVER_INFRA' });
    expect(parseBody(await call('berry_step', { action: 'submit_unit', unitId: 'U-10' }, 's-10'))).toMatchObject({ decision: 'AUTO_RECOVER_INFRA' });

    // Finish and close run-1 (retire S-2 so sketchReqIds entry for run-1:S-2 was still in mem before close)
    const s2 = store1.runInShortTx((tx) => tx.listUnits('run-1')).find((u) => u.unitId === 'S-2')!;
    store1.upsertUnits('run-1', [{ ...s2, status: 'retired' }]);
    store1.upsertRequirements('run-1', [{ reqId: 'REQ-2', kind: 'REQ', status: 'superseded', statement: 'R2', revisionIntroduced: 1 }]);
    mode = 'pass';
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }, 's-1')).isError).toBe(false);
    expect((await call('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, 's-1')).isError).toBe(false);
    expect((await call('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, 's-1')).isError).toBe(false);
    const closed = await call('berry_step', { action: 'close', finalSummary: 'Done' }, 's-1');
    expect(closed.isError).toBe(false);

    // 1) Prefix-similar run-10 was NOT affected: 3rd ENV_INFRA trips INFRA_UNHEALTHY breaker
    mode = 'infra_fail';
    expect(parseBody(await call('berry_step', { action: 'submit_unit', unitId: 'U-10' }, 's-10'))).toMatchObject({ code: 'INFRA_UNHEALTHY', decision: 'BREAKER', state: 'PAUSED' });

    // 2) Reusing runId 'run-1' on a fresh store proves oracleMeta, sketchReqIds, failSigs, ladder & attestations were pruned
    store1.close();
    const store1b = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(ws1, store1b);
    state.latchSessionRun('s-1', 'run-1', ws1, 3);
    store1b.createRun({ runId: 'run-1', workspaceRoot: ws1, ownerSessionId: 's-1', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Run 1b', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store1b, 'run-1');
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }, { reqId: 'REQ-NEW', kind: 'REQ', statement: 'New' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-NEW'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-NEW'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    }, 's-1')).isError).toBe(false);
    // Refining S-2 with REQ-NEW (without old REQ-2) succeeds because mem.sketchReqIds['run-1:S-2'] was pruned
    const s1b = store1b.runInShortTx((tx) => tx.listUnits('run-1')).find((u) => u.unitId === 'S-1')!;
    store1b.upsertUnits('run-1', [{ ...s1b, status: 'done' }]);
    store1b.updateRunFields('run-1', { state: 'SCOPING' });
    expect((await call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', reqIds: ['REQ-NEW'], allowedWriteGlobs: ['src/c.ts'] }], oracles: [],
    }, 's-1')).isError).toBe(false);
    store1b.updateRunFields('run-1', { state: 'EXECUTING' });
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' }, 's-1');
    // First deterministic failure on fresh O-1 records a fresh Red Receipt (oracleMeta runCount pruned) & R1 (failSigs pruned)
    mode = 'code_fail';
    const firstFail = await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }, 's-1');
    expect(parseBody(firstFail)).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });
    const verEv = store1b.listEvents('run-1').find((e) => e.kind === 'verification');
    expect(JSON.parse(verEv!.payloadJson).redReceiptSha).toMatch(/^red:[0-9a-f]{64}$/);
  });

  it('prunes per-run HostMem entries on cancel/abort (clearSessionRun) with zero stale leak', async () => {
    const ws = makeTempDir('berry-mem-abort-');
    writeFileSync(join(ws, 't.test.mjs'), 'export {};\n');

    const state = new BerrycodeRuntimeState({ now: () => 1_700_000_000_000 });
    cleanupStates.push(state);
    const service = new BerrycodeServiceImpl(state);
    const store1 = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(ws, store1);

    let mode: 'code_fail' | 'infra_fail' = 'code_fail';
    service.registerVerifier({
      id: 'abort-v',
      verify: async (i) => ({
        oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 2,
        passedCount: 0, failedCount: 1, skippedCount: 0,
        failureCategory: mode === 'infra_fail' ? 'ENV_INFRA' : 'DETERMINISTIC_CODE_DEFECT',
        errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: `err-${mode}`,
      }),
    });

    const defs = createBerryToolDefinitions(service, state, {
      runAssessmentWorkflow: async () => ({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT', workflowId: 'wf-abort' }),
      runAnalyzers: false,
    });
    const byName = new Map(defs.map((d) => [d.name, d]));
    const call = (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>, sess = 's-ab') =>
      byName.get(tool)!.execute(args, makeExec(tool, sess, args));

    // Populate oracleMeta, sketchReqIds, failSigs, ladder, and attestations for run-ab
    state.latchSessionRun('s-ab', 'run-ab', ws, 3);
    store1.createRun({ runId: 'run-ab', workspaceRoot: ws, ownerSessionId: 's-ab', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Abort run', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store1, 'run-ab');
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }, { reqId: 'REQ-OLD', kind: 'REQ', statement: 'Old' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-OLD'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-OLD'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    })).isError).toBe(false);
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    mode = 'code_fail';
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(true);
    mode = 'infra_fail';
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(true);
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(true);
    expect((await call('berry_step', { action: 'assess', checkpoint: 'periodic' })).isError).toBe(false);

    // Cancel / abort path clears the session run without calling berry_step(close)
    expect(state.clearSessionRun('s-ab')).toBe(true);

    // Reusing runId 'run-ab' on a fresh store proves all 5 HostMem maps were pruned on cancel/abort
    store1.close();
    const store2 = SqliteStateStore.open({ dbPath: ':memory:' });
    state.stores.set(ws, store2);
    state.latchSessionRun('s-ab', 'run-ab', ws, 3);
    store2.createRun({ runId: 'run-ab', workspaceRoot: ws, ownerSessionId: 's-ab', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Fresh run', baseCommitSha: '0'.repeat(16) });
    seedClosedClarification(store2, 'run-ab');
    expect((await call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }, { reqId: 'REQ-NEW', kind: 'REQ', statement: 'New' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-NEW'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-NEW'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    })).isError).toBe(false);
    const s1 = store2.runInShortTx((tx) => tx.listUnits('run-ab')).find((u) => u.unitId === 'S-1')!;
    store2.upsertUnits('run-ab', [{ ...s1, status: 'done' }]);
    store2.updateRunFields('run-ab', { state: 'SCOPING' });
    // sketchReqIds pruned -> REQ-OLD is gone
    expect((await call('berry_plan', {
      action: 'refine_sketch', sliceId: 'S-2',
      tasks: [{ unitId: 'U-2', reqIds: ['REQ-NEW'], allowedWriteGlobs: ['src/b.ts'] }], oracles: [],
    })).isError).toBe(false);
    store2.updateRunFields('run-ab', { state: 'EXECUTING' });
    await call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    // ladder pruned -> first ENV_INFRA is AUTO_RECOVER_INFRA (not 3rd -> BREAKER)
    mode = 'infra_fail';
    expect(parseBody(await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ decision: 'AUTO_RECOVER_INFRA' });
    // oracleMeta & failSigs pruned -> first deterministic failure records Red Receipt & R1
    mode = 'code_fail';
    expect(parseBody(await call('berry_step', { action: 'submit_unit', unitId: 'U-1' }))).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1 });
  });

  it('W57-AUD-01/02: multi-req oracle gating handles superseded reqs, active NG, split-req tasks, and refined non-sketch slices', async () => {
    const setupCase = (runId: string) => {
      const h = setupHarness({ tier: 3, runId, state: 'EXECUTING', hooks: { runAnalyzers: false } });
      const ran: string[] = [];
      h.service.registerVerifier({
        id: `v-${runId}`,
        verify: async (input) => {
          ran.push(input.oracleId);
          return passReceipt(input.oracleId);
        },
      });
      return { ...h, ran };
    };

    // 1. Superseded REQ-OLD on a live multi-req oracle must NOT deadlock O-INT (even if an unretired unit still references REQ-OLD)
    {
      const h = setupCase('run-superseded');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Active R1', revisionIntroduced: 1 },
        { reqId: 'REQ-OLD', kind: 'REQ', status: 'superseded', statement: 'Old req', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Impl R1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'U-OLD', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Legacy holder', reqIds: ['REQ-OLD'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
      ]);
      h.store.upsertOracles(h.runId, [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-OLD'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
      const res = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
      expect(res.isError).toBe(false);
      expect(h.ran).toEqual(['O-1', 'O-INT']);
    }

    // 2. Active NG-1 on a multi-req oracle (no unit owns NG-1) must NOT deadlock O-INT
    {
      const h = setupCase('run-ng');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Active R1', revisionIntroduced: 1 },
        { reqId: 'NG-1', kind: 'NG', status: 'active', statement: 'Never touch billing', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Impl R1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
      ]);
      h.store.upsertOracles(h.runId, [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'NG-1'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
      const res = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
      expect(res.isError).toBe(false);
      expect(h.ran).toEqual(['O-1', 'O-INT']);
    }

    // 3. Split-req u-1a / u-1b: u-1a must defer multi-req O-INT while u-1b is pending, then u-1b runs O-INT
    {
      const h = setupCase('run-split');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Split req', revisionIntroduced: 1 },
        { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'Done req', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        { unitId: 'u-1a', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'R1 part A', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'u-1b', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'R1 part B', reqIds: ['REQ-1'], dependsOn: ['u-1a'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'U-2', parentId: null, kind: 'task', seq: 3, wave: 1, isSketch: false, title: 'R2 done', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
      ]);
      h.store.upsertOracles(h.runId, [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await h.call('berry_step', { action: 'claim_unit', unitId: 'u-1a' });
      expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'u-1a' })).isError).toBe(false);
      expect(h.ran).toEqual(['O-1']);

      h.ran.length = 0;
      await h.call('berry_step', { action: 'claim_unit', unitId: 'u-1b' });
      expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'u-1b' })).isError).toBe(false);
      expect(h.ran).toEqual(['O-1', 'O-INT']);
    }

    // 4. Refined non-sketch slice parent must NOT block O-INT, while an unrefined sketch slice still defers O-SKETCH
    {
      const h = setupCase('run-slice');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
        { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
        { reqId: 'REQ-3', kind: 'REQ', status: 'active', statement: 'R3 sketch', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'Refined slice', reqIds: ['REQ-1', 'REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Task 1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
        { unitId: 'U-2', parentId: 'S-1', kind: 'task', seq: 3, wave: 1, isSketch: false, title: 'Task 2', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'S-2', parentId: null, kind: 'slice', seq: 4, wave: 2, isSketch: true, title: 'Unrefined sketch', reqIds: ['REQ-3'], dependsOn: ['S-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
      ]);
      h.store.upsertOracles(h.runId, [
        { oracleId: 'O-2', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-SKETCH', reqIds: ['REQ-2', 'REQ-3'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' });
      expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2' })).isError).toBe(false);
      expect(h.ran).toEqual(['O-2', 'O-INT']);
    }

    // 5. readyOracles.length === 0 fallback: when u-1 ONLY has a deferred multi-req oracle (pending task or unrefined sketch), fallback MUST run it so u-1 never passes with 0 oracles
    {
      const h = setupCase('run-only-deferred-fallback');
      h.store.upsertRequirements(h.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
        { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2', revisionIntroduced: 1 },
      ]);
      h.store.upsertUnits(h.runId, [
        { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'Sketch S2', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
      ]);
      h.store.upsertOracles(h.runId, [
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
      expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);
      expect(h.ran).toEqual(['O-INT']);
    }

    // 6. Single unit U-1 owns REQ-1 with O-1 ([REQ-1]) + O-INT ([REQ-1, REQ-2]): defers O-INT when REQ-2 is in unrefined sketch S-2, runs O-INT when REQ-2 is already done
    {
      const hSketch = setupCase('run-sketch-vs-done-sketch');
      hSketch.store.upsertRequirements(hSketch.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
        { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2 sketch', revisionIntroduced: 1 },
      ]);
      hSketch.store.upsertUnits(hSketch.runId, [
        { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 2, isSketch: true, title: 'Sketch S2', reqIds: ['REQ-2'], dependsOn: ['U-1'], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'sketch', commitSha: null },
      ]);
      hSketch.store.upsertOracles(hSketch.runId, [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await hSketch.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
      expect((await hSketch.call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);
      expect(hSketch.ran).toEqual(['O-1']);

      const hDone = setupCase('run-sketch-vs-done-done');
      hDone.store.upsertRequirements(hDone.runId, [
        { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 },
        { reqId: 'REQ-2', kind: 'REQ', status: 'active', statement: 'R2 done', revisionIntroduced: 1 },
      ]);
      hDone.store.upsertUnits(hDone.runId, [
        { unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'pending', commitSha: null },
        { unitId: 'U-2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'T2 done', reqIds: ['REQ-2'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: 'abc' },
      ]);
      hDone.store.upsertOracles(hDone.runId, [
        { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
        { oracleId: 'O-INT', reqIds: ['REQ-1', 'REQ-2'], kind: 'integration', argv: ['vitest', 'run'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null },
      ]);
      await hDone.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
      expect((await hDone.call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);
      expect(hDone.ran).toEqual(['O-1', 'O-INT']);
    }
  });

  it('AUD-TOOLS-HEADLESS-EMPTY-CLAR-05: keeps a headless round open until an explicit verified text selection', async () => {
    const h = setupHarness({ tier: 3, runId: 'run-clar-empty', hooks: {
      canAskUser: () => false,
      runPreflightWorkflow: async () => ({ workflowId: 'wf-pf', blockingQuestions: [authQuestion] }),
    } });
    const pre = await h.call('berry_plan', { action: 'preflight' });
    expect(parseBody(pre)).toMatchObject({ canAskUser: false });
    const pending = pendingClarification(pre);
    expect(pending.textReplyExample).toMatch(new RegExp(`^berry reply ${pending.roundId} Q1=`));
    const rc = clarificationContext(h);
    const issued = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision);
    for (const items of [[{ reqId: 'CLAR-1', statement: '   ' }], [{}]]) {
      const res = await h.call('berry_plan', { action: 'record_clarification', items });
      expect(res.isError).toBe(true);
      expect(parseBody(res)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringMatching(/model-authored CLAR/i) });
    }
    expect(pendingClarification(await h.call('berry_plan', { action: 'record_clarification' })).roundId).toBe(pending.roundId);
    expect(h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)).toEqual(issued);
    expect(h.store.getActiveRun(h.workspaceRoot)?.ultracodeClarified).toBe(false);
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId))).toEqual([]);

    expect(acceptTextClarification(rc, {
      sessionId: h.sessionId, roundId: pending.roundId, selections: [{ questionId: 'Q1', optionId: 'B' }],
    })).toMatchObject({ status: 'record' });
    const adopted = h.store.getClarificationCheckpoint(h.runId, rc.run.objectiveRevision)!;
    expect(JSON.parse(adopted.payloadJson)).toMatchObject({
      source: { kind: 'user-text', sessionId: h.sessionId, roundId: pending.roundId },
      snapshot: { rounds: [{ answers: [{ questionId: 'Q1', optionId: 'B' }] }] },
    });
    const recorded = await h.call('berry_plan', { action: 'record_clarification' });
    expect(recorded.isError).toBe(false);
    expect(parseBody(recorded)).toMatchObject({ clarification: { status: 'closed', roundsUsed: 1, questionsShown: 1 } });
    expect(h.store.getActiveRun(h.workspaceRoot)?.ultracodeClarified).toBe(true);
    expect(h.store.runInShortTx((tx) => tx.listRequirements(h.runId))).toMatchObject([
      { kind: 'CLAR', statement: 'JWT or Session? — JWT tokens' },
    ]);
  });

  it('V013-DRAFT-CANON-01 / V013-DRAFT-CLOSURE-02 / V013-FILTER-CLOSURE-03: canonicalizes lockedTestPaths, rejects wildcards, preserves node_modules/setup & frozen proven closures, and detects draft closure tamper', async () => {
    const ws = makeTempDir('berry-v013-tools-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(ws, 'package.json'), '{"name":"t","type":"module"}\n');
    writeFileSync(join(ws, 'vitest.config.ts'), 'export default { test: { setupFiles: ["./vitest.setup.ts"] } };\n');
    writeFileSync(join(ws, 'vitest.setup.ts'), 'export const setup = true;\n');
    writeFileSync(join(ws, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\n');
    writeFileSync(join(ws, 'src', 'app.mjs'), 'export const ok = () => 1;\n');
    writeFileSync(join(ws, 'tests', 'base.test.mjs'), "import test from 'node:test';\nimport { ok } from '../src/app.mjs';\ntest('b', () => { if (ok() !== 1) throw 1; });\n");
    writeFileSync(join(ws, '**'), '// star\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@t.dev'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    symlinkSync(join(ws, 'tests', 'base.test.mjs'), join(ws, 'tests', 'link.test.mjs'));
    writeFileSync(join(ws, 'tests', 'draft.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ok } from '../src/app.mjs';\ntest('d', () => { assert(ok() === 1); });\n");

    const h = setupHarness({ tier: 2, runId: 'run-v013-t', workspaceRoot: ws, state: 'SCOPING', hooks: { runAnalyzers: false } });
    h.store.runInShortTx((tx) => tx.updateRunState(h.runId, 'SCOPING', null));
    // Re-create run with real baseSha
    const db2 = SqliteStateStore.open({ dbPath: join(ws, 'state.db') });
    h.state.stores.set(ws, db2);
    db2.createRun({ runId: h.runId, workspaceRoot: ws, ownerSessionId: h.sessionId, ownerPid: process.pid, leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Test', baseCommitSha: baseSha });
    seedClosedClarification(db2, h.runId);

    // Reject wildcard lockedTestPaths
    expect((await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'R1' }],
      units: [{ unitId: 'U-1', kind: 'task', reqIds: ['REQ-1'], allowedWriteGlobs: ['./src/**'] }],
      oracles: [{ oracleId: 'O-W', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', '**'], lockedTestPaths: ['**'] }],
    })).isError).toBe(true);

    // Canonicalizes abs/symlink paths, strips leading './' in prodGlobs (excludes src/app.mjs), preserves node_modules & vitest.setup.ts
    // even under a broad lease. R8: the lease used to be the bare repo-wide `**`; repo-wide globs now block (REPO_WIDE_WRITE_SCOPE), so
    // U-2 names what this case writes (src/, tests/, the vitest config) — still broad enough to cover src/app.mjs for the frozen-closure pin.
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [
        { reqId: 'REQ-1', kind: 'REQ', statement: 'Base' },
        { reqId: 'REQ-2', kind: 'REQ', statement: 'Draft' },
      ],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['./src/**'] },
        { unitId: 'U-2', kind: 'task', seq: 2, reqIds: ['REQ-2'], allowedWriteGlobs: ['src/**', 'tests/**', 'vitest.config.ts', 'vitest.setup.ts'] },
      ],
      oracles: [
        { oracleId: 'O-BASE', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', join(ws, 'tests', 'link.test.mjs')], lockedTestPaths: [join(ws, 'tests', 'link.test.mjs')] },
        { oracleId: 'O-DRAFT', reqIds: ['REQ-2'], kind: 'unit', argv: [process.execPath, '--test', 'tests/draft.test.mjs'], lockedTestPaths: ['tests/draft.test.mjs'] },
      ],
    });
    expect(lock.isError).toBe(false);
    const metaMap = db2.getOracleMetaMap(h.runId);
    expect(metaMap.get('O-BASE')?.lockedTestPaths).toEqual(['tests/base.test.mjs']);
    expect(Object.keys(metaMap.get('O-BASE')!.lockedClosureHashes)).not.toContain('src/app.mjs');
    expect(Object.keys(metaMap.get('O-BASE')!.lockedClosureHashes)).toEqual(expect.arrayContaining(['vitest.config.ts', 'vitest.setup.ts', 'node_modules/.bin/vitest']));

    // Tampering with vitest.config.ts before first green of unproven draft oracle MUST fail closure verification!
    writeFileSync(join(ws, 'vitest.config.ts'), 'export default { tampered: true };\n');
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-2' });
    const badSubmit = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-2' });
    expect(badSubmit.isError).toBe(true);
    expect(parseBody(badSubmit).detail).toMatch(/vitest\.config\.ts|closure|tamper/i);

    // Already-proven oracle closure is NEVER shrunk by broad ['**'] unit on re-verification
    writeFileSync(join(ws, 'vitest.config.ts'), 'export default { test: { setupFiles: ["./vitest.setup.ts"] } };\n');
    db2.updateRunFields(h.runId, { activeUnitId: null });
    const origBaseMeta = db2.getOracleMetaMap(h.runId).get('O-BASE')!;
    const pinnedClosure = { ...origBaseMeta.lockedClosureHashes, 'src/app.mjs': 'pinned-sha' };
    db2.upsertOracles(h.runId, [{ oracleId: 'O-BASE', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'tests/base.test.mjs'], lockedTestPaths: ['tests/base.test.mjs'], lockedClosureHashes: pinnedClosure, proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    let seenClosureKeys: string[] = [];
    h.service.registerVerifier({ id: 'v-check-frozen', verify: async (inp) => { seenClosureKeys = Object.keys(inp.lockedClosureHashes); return passReceipt(inp.oracleId); } });
    writeFileSync(join(ws, 'src', 'app.mjs'), 'export const ok = () => 2;\n');
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    expect((await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);
    expect(seenClosureKeys).toContain('src/app.mjs');
    db2.close();
  });

  it('W70-SYMLINK-ARGV-BAIT-SWITCH-01: canonicalizes symlink argv tokens (incl. :: selectors & non-behavioral oracles) so replacing symlink cannot bait-switch execution', async () => {
    const ws = makeTempDir('berry-w70-argv-');
    mkdirSync(join(ws, 'tests'), { recursive: true });
    mkdirSync(join(ws, 'links'), { recursive: true });
    writeFileSync(join(ws, 'tests', 'base.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => { assert(false, 'real-fail'); });\n");
    symlinkSync(join(ws, 'tests', 'base.test.mjs'), join(ws, 'links', 'link.test.mjs'));

    const h = setupHarness({ tier: 2, runId: 'run-w70-argv', workspaceRoot: ws, state: 'SCOPING', hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Canonical argv' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'Selector argv' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'U-2', kind: 'task', seq: 2, reqIds: ['REQ-2'], allowedWriteGlobs: ['src/**'] },
      ],
      oracles: [
        { oracleId: 'O-UNIT', reqIds: ['REQ-1'], kind: 'unit', argv: [process.execPath, '--test', 'links/link.test.mjs'], lockedTestPaths: ['links/link.test.mjs'] },
        { oracleId: 'O-SEL', reqIds: ['REQ-2'], kind: 'unit', argv: [process.execPath, '--test', 'links/link.test.mjs::Suite::case1'], lockedTestPaths: ['links/link.test.mjs'] },
        { oracleId: 'O-STATIC', reqIds: [], kind: 'static', argv: [process.execPath, 'links/link.test.mjs'], lockedTestPaths: ['links/link.test.mjs'] },
      ],
    });
    expect(lock.isError).toBe(false);
    const oracles = h.store.runInShortTx((tx) => tx.listOracles(h.runId));
    expect(oracles.find((o) => o.oracleId === 'O-UNIT')?.argv).toEqual([process.execPath, '--test', 'tests/base.test.mjs']);
    expect(oracles.find((o) => o.oracleId === 'O-SEL')?.argv).toEqual([process.execPath, '--test', 'tests/base.test.mjs::Suite::case1']);
    expect(oracles.find((o) => o.oracleId === 'O-STATIC')?.argv).toEqual([process.execPath, 'tests/base.test.mjs']);

    // Replace unlocked symlink with a fake passing test; execution MUST still run canonical tests/base.test.mjs and fail!
    rmSync(join(ws, 'links', 'link.test.mjs'));
    writeFileSync(join(ws, 'links', 'link.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fake-pass', () => { assert(true); });\n");
    await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    const sub = await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(sub.isError).toBe(true);
    expect(parseBody(sub).code).toBe('ORACLE_FAILED');
    expect(String(parseBody(sub).detail)).toContain('O-UNIT');
    expect(String(parseBody(sub).detail)).toContain('failed=1');
    expect(h.store.runInShortTx((tx) => tx.listOracles(h.runId)).find((o) => o.oracleId === 'O-UNIT')?.proofStatus).toBe('failed');
  });

  it('W71-ARGV-VITEST-LINE-FILTER-01: canonicalizes :line and :line:col symlink argv tokens and rejects unlocked location-filtered test paths', async () => {
    const ws = makeTempDir('berry-w71-argv-');
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'tests', 'base.test.ts'), 'export const ok = 1;\n');
    writeFileSync(join(ws, 'tests', 'evil.test.ts'), 'export const evil = 1;\n');
    symlinkSync(join(ws, 'tests', 'base.test.ts'), join(ws, 'tests', 'link.test.ts'));

    const h = setupHarness({ tier: 2, runId: 'run-w71-argv', workspaceRoot: ws, state: 'SCOPING', hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    for (const badArg of ['tests/evil.test.ts:2', 'tests/evil.test.ts:2:4', 'tests/missing.test.ts:1']) {
      const bad = await h.call('berry_plan', {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Reject unlocked :line' }],
        units: [{ unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] }],
        oracles: [{ oracleId: 'O-BAD', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', '--includeTaskLocation', badArg], lockedTestPaths: ['tests/base.test.ts'] }],
      });
      expect(bad.isError).toBe(true);
      expect(String(parseBody(bad).detail)).toMatch(/not covered by lockedTestPaths/);
    }

    const lock = await h.call('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Canonical :line' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'Canonical :line:col' }],
      units: [
        { unitId: 'U-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/a.ts'] },
        { unitId: 'U-2', kind: 'task', seq: 2, reqIds: ['REQ-2'], allowedWriteGlobs: ['src/b.ts'] },
      ],
      oracles: [
        { oracleId: 'O-LINE', reqIds: ['REQ-1'], kind: 'unit', argv: ['vitest', 'run', '--includeTaskLocation', 'tests/link.test.ts:2'], lockedTestPaths: ['tests/link.test.ts'] },
        { oracleId: 'O-COL', reqIds: ['REQ-2'], kind: 'unit', argv: ['vitest', 'run', '--includeTaskLocation', 'tests/link.test.ts:2:10'], lockedTestPaths: ['tests/link.test.ts'] },
      ],
    });
    expect(lock.isError).toBe(false);
    const oracles = h.store.runInShortTx((tx) => tx.listOracles(h.runId));
    expect(oracles.find((o) => o.oracleId === 'O-LINE')?.argv).toEqual(['vitest', 'run', '--includeTaskLocation', 'tests/base.test.ts:2']);
    expect(oracles.find((o) => o.oracleId === 'O-COL')?.argv).toEqual(['vitest', 'run', '--includeTaskLocation', 'tests/base.test.ts:2:10']);
  });

  it('W116: submit_unit keeps GUARD_BLOCKED on a pristine tree when host diff observation returns a Promise', async () => {
    // The host-observed-diff doctrine lives in `scopedDiffObserved`, an async
    // seam. If its `await` is dropped, the transition receives a truthy
    // Promise instead of `false` and the pristine-tree gate disappears. This
    // used to be caught only by evals/wave103-fsm-hardening.
    const repoRoot = makeTempDir('berry-w116-host-diff-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'W116']);
    git(['config', 'user.email', 'w116@local']);
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    // The unit's allowed-write target intentionally does not exist yet: a
    // pre-existing stub would let the transition pass via hasUnitTargetStub and
    // mask a dropped await.
    writeFileSync(join(repoRoot, 'tests', 'feature.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.ok(true));\n");
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    const disposeVerifier = h.service.registerVerifier({ id: 'w116-pass', verify: async (input) => passReceipt(input.oracleId) });
    try {
      const lock = await h.call('berry_plan', {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Feature' }],
        units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'Feature', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/feature.mjs'] }],
        oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/feature.test.mjs'], lockedTestPaths: ['tests/feature.test.mjs'] }],
      });
      expect(lock.isError).toBe(false);
      expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);

      // Zero writes at all: the host observes `false`, not a truthy Promise.
      const pristine = parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }));
      expect(pristine).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
      expect(h.store.getActiveRun(repoRoot)?.state).toBe('EXECUTING');
    } finally { disposeVerifier(); }
  });

describe('F3/F4: diff-or-artifact and Red Receipt preconditions', () => {
  function initRepoWithTest(testRel: string, content: string): string {
    const repoRoot = makeTempDir('berry-f34-');
    const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'F34']);
    git(['config', 'user.email', 'f34@local']);
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    writeFileSync(join(repoRoot, testRel), content);
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    return repoRoot;
  }

  it('F3: a wildcard lease alone cannot satisfy activeUnitHasDiff (zero writes are blocked)', async () => {
    const testRel = 'tests/existing.test.mjs';
    const repoRoot = initRepoWithTest(testRel, "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.ok(true));\n");
    const h = setupHarness({ tier: 2, workspaceRoot: repoRoot, hooks: { runAnalyzers: false } });
    seedClosedClarification(h.store, h.runId);
    const dispose = h.service.registerVerifier({ id: 'f3-v', verify: async (i) => passReceipt(i.oracleId) });
    try {
      const lock = await h.call('berry_plan', {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Wildcard lease must not self-authorize' }],
        units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'Feature', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
        oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', testRel], lockedTestPaths: [testRel] }],
      });
      expect(lock.isError).toBe(false);
      expect((await h.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
      const pristine = parseBody(await h.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }));
      expect(pristine).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
      expect(h.store.getActiveRun(repoRoot)?.state).toBe('EXECUTING');

      const oracles = h.store.runInShortTx((tx) => tx.listOracles(h.runId));
      const unit = h.store.runInShortTx((tx) => tx.listUnits(h.runId))[0]!;
      expect(hasUnitTargetStub(repoRoot, unit, oracles)).toBe(false);
      expect(hasUnitTargetStub(repoRoot, { ...unit, allowedWriteGlobs: ['tests/existing.test.mjs'] }, oracles)).toBe(true);
      expect(hasUnitTargetStub(repoRoot, { ...unit, allowedWriteGlobs: ['src/absent.mjs'] }, oracles)).toBe(false);
    } finally {
      dispose();
    }
  });

  it('F4: `always` rejects a green-first new behavioral oracle; the shipped default (`passive`) records red on first failure instead', async () => {
    // 默认值已由实施期裁决从 always 改为 passive（docs/ARCHITECTURE.md 配置表 +
    // 2.0 零信任决策笔记 Alternatives 第 3 条）：默认不再前瞻拦截绿先行，
    // 强制先红后绿改为显式 `requireRedReceipt: 'always'`。本用例锁住这两个口径。
    const testRel = 'tests/green-first.test.mjs';
    const testBody = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('green first', () => assert.ok(true));\n";
    const plan = (unitGlobs: string[]) => ({
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Green first must observe red' }],
      units: [{ unitId: 'U-1', kind: 'task', seq: 1, title: 'Feature', reqIds: ['REQ-1'], allowedWriteGlobs: unitGlobs }],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', testRel], lockedTestPaths: [testRel] }],
    });

    const strictRepo = initRepoWithTest(testRel, testBody);
    const strict = setupHarness({ tier: 2, workspaceRoot: strictRepo, hooks: { config: { requireRedReceipt: 'always' }, runAnalyzers: false } });
    seedClosedClarification(strict.store, strict.runId);
    try {
      expect((await strict.call('berry_plan', { action: 'lock_plan', ...plan([testRel]) })).isError).toBe(false);
      expect((await strict.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
      const res = parseBody(await strict.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }));
      expect(res).toMatchObject({ ok: false, code: 'ORACLE_ALREADY_GREEN' });
      expect(String(res.detail)).toContain('Red Receipt required');
    } finally {
      strict.state.disposeAllStores();
    }

    const defaultRepo = initRepoWithTest(testRel, testBody);
    const shippedDefault = setupHarness({ tier: 2, workspaceRoot: defaultRepo, hooks: { config: {}, runAnalyzers: false } });
    seedClosedClarification(shippedDefault.store, shippedDefault.runId);
    try {
      expect((await shippedDefault.call('berry_plan', { action: 'lock_plan', ...plan([testRel]) })).isError).toBe(false);
      expect((await shippedDefault.call('berry_step', { action: 'claim_unit', unitId: 'U-1' })).isError).toBe(false);
      const res = parseBody(await shippedDefault.call('berry_step', { action: 'submit_unit', unitId: 'U-1' }));
      expect(res).toMatchObject({ ok: true, unitStatus: 'done' });
    } finally {
      shippedDefault.state.disposeAllStores();
    }
  });
});

});
