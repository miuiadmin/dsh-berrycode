/**
 * Wave 98（dsh-host Wave 97 审计残项）回归：
 * - F8：Run 启动前已存活的 PTY/后台壳会话必须计入该 Run 的背景写者，unit_ready 硬门禁必须看见它们；job/settled 后解除。
 * - F12：T3 澄清门禁绑定当前预研问题；旧内存回执或无问答工具均不能替代人工选择。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transitionRun } from '@berrycode/core';
import { canonWs, SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it } from 'vitest';
import { wrapToolExecution } from '../src/bridges/firewall-post-exec.js';
import type { DshToolResult } from '../src/dsh-types.js';
import { BerrycodeRuntimeState, BerrycodeServiceImpl, buildRunSnapshot } from '../src/service.js';
import { createBerryToolDefinitions, type ToolHostHooks } from '../src/tools.js';

const cleanupPaths: string[] = [];
const cleanupStates: BerrycodeRuntimeState[] = [];

afterEach(() => {
  while (cleanupStates.length > 0) cleanupStates.pop()?.disposeAllStores();
  while (cleanupPaths.length > 0) rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
});

function setup(opts: { tier?: 2 | 3; runState?: 'SCOPING' | 'EXECUTING'; hooks?: ToolHostHooks; canAskUser?: boolean; latch?: false } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'berry-w98-'));
  cleanupPaths.push(ws);
  const state = new BerrycodeRuntimeState();
  cleanupStates.push(state);
  const service = new BerrycodeServiceImpl(state);
  const store = SqliteStateStore.open({ dbPath: ':memory:' });
  state.stores.set(ws, store);
  const runId = 'run-w98', sessionId = 'sess-w98', tier = opts.tier ?? 3;
  if (opts.latch !== false) state.latchSessionRun(sessionId, runId, ws, tier);
  store.createRun({ runId, workspaceRoot: ws, ownerSessionId: sessionId, ownerPid: process.pid, leaseMs: 60_000, tier, state: opts.runState ?? 'SCOPING', originalObjective: 'wave98 gaps', baseCommitSha: '0'.repeat(40) });
  const hooks: ToolHostHooks | undefined = opts.canAskUser === undefined ? opts.hooks : { ...opts.hooks, canAskUser: () => opts.canAskUser! };
  const defs = createBerryToolDefinitions(service, state, hooks);
  const call = async (tool: 'berry_plan' | 'berry_step', args: Record<string, unknown>): Promise<DshToolResult> =>
    defs.find((d) => d.name === tool)!.execute(args, { token: `${tool}-tok`, name: tool, arguments: args, sessionId });
  return { state, service, store, ws, runId, sessionId, call };
}

const bodyOf = (res: DshToolResult): Record<string, unknown> => JSON.parse(String(res.content)) as Record<string, unknown>;

describe('Wave 98 F8 — pre-existing PTY/background sessions are seeded into the run writer set', () => {
  it('a PTY opened BEFORE the run blocks unit_ready, and job/settled unblocks it', async () => {
    const { state, store, ws, runId, sessionId, call } = setup({ tier: 2, runState: 'EXECUTING', latch: false });
    const deps = { state, gitEngine: {} as never };

    // 1) Shell opened before the Run exists: no binding, but the host still observes the tool call.
    const opened = await wrapToolExecution(
      { token: 'tok-pre-pty', name: 'terminal_open', arguments: { terminal_id: 'term-pre' }, agent: { id: 'lead', sessionId, workspaceRoot: ws } },
      async () => ({ content: 'opened' }), deps,
    );
    expect(opened.isError).toBeUndefined();
    expect(state.liveWorkspaceWriters.get(canonWs(ws))?.has('pty:term-pre')).toBe(true);
    expect(state.activeBackgroundWriters.size).toBe(0);

    // 2) Run starts and binds: the pre-existing writer is seeded for this run.
    store.updateRunFields(runId, { activeUnitId: 'U-1' });
    store.upsertUnits(runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T', reqIds: [], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
    state.latchSessionRun(sessionId, runId, ws, 2);
    expect(state.activeBackgroundWriters.get(runId)?.has('pty:term-pre')).toBe(true);

    // 3) The FSM unit_ready gate sees the writer (not just the submit_unit pre-check).
    const snapshot = (): ReturnType<typeof buildRunSnapshot> => store.runInShortTx((tx) => buildRunSnapshot(tx.getRun(runId)!, tx.listRequirements(runId), tx.listUnits(runId), tx.listOracles(runId), { backgroundWriters: state.activeBackgroundWriters.get(runId)?.size ?? 0, activeUnitHasDiff: true }));
    const blocked = transitionRun(snapshot(), { type: 'unit_ready' });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe('BACKGROUND_JOB_ACTIVE');
    const submitBlocked = await call('berry_step', { action: 'submit_unit', unitId: 'U-1' });
    expect(submitBlocked.isError).toBe(true);
    expect(bodyOf(submitBlocked).code).toBe('BACKGROUND_JOB_ACTIVE');

    // 4) job/settled for the same identity clears both the run set and the workspace registry.
    state.settleWriters(['term-pre', 'pty:term-pre']);
    expect(state.activeBackgroundWriters.get(runId)?.has('pty:term-pre')).toBe(false);
    expect(state.liveWorkspaceWriters.has(canonWs(ws))).toBe(false);
    expect(transitionRun(snapshot(), { type: 'unit_ready' }).ok).toBe(true);
    expect((await call('berry_step', { action: 'submit_unit', unitId: 'U-1' })).isError).toBe(false);
  });

  it('a background bash job with undeterminable workspace fails closed into every new run', async () => {
    const { state } = setup({ tier: 2 });
    await wrapToolExecution(
      { token: 'tok-unknown', name: 'bash', arguments: { command: 'sleep 1', run_in_background: true } },
      async () => ({ content: 'started' }),
      { state, gitEngine: {} as never },
    );
    state.latchSessionRun('sess-other', 'run-other', '/workspace/that/cannot/be/resolved', 2);
    expect(state.activeBackgroundWriters.get('run-other')?.has('bg:tok-unknown')).toBe(true);
    expect(state.activeBackgroundWriters.values().next().value?.has('bg:tok-unknown')).toBe(true);
  });
});

describe('Wave 98 F12 — the T3 gate requires host-verified current clarification', () => {
  const blocking = [
    { id: 'Q1', header: 'Auth', question: 'JWT or session?', multi_select: false as const, recommendedOptionId: 'JWT',
      options: [{ id: 'JWT', label: 'JWT', description: 'Stateless' }, { id: 'SESSION', label: 'Session', description: 'Stateful' }] },
    { id: 'Q2', header: 'Docs', question: 'Generate docs?', multi_select: false as const, recommendedOptionId: 'NO',
      options: [{ id: 'NO', label: 'No', description: 'Keep docs as-is' }, { id: 'YES', label: 'Yes', description: 'Generate docs' }] },
  ];
  const hooks: ToolHostHooks = {
    runPreflightWorkflow: async () => ({ workflowId: 'wf-w98', blockingQuestions: blocking }),
  };

  it('persists the precise blocking questions and rejects model-authored CLAR items', async () => {
    const { store, runId, call } = setup({ tier: 3, hooks, canAskUser: true });
    const preflight = await call('berry_plan', { action: 'preflight' });
    expect(preflight.isError, String(preflight.content)).toBe(false);
    expect(bodyOf(preflight)).toMatchObject({
      workflowId: 'wf-w98', canAskUser: true,
      clarification: { status: 'awaiting', questionsShown: 2, roundsUsed: 1, questions: blocking.map(({ multi_select: _, ...q }) => q) },
    });
    const revision = store.runInShortTx((tx) => tx.getRun(runId)!).objectiveRevision;
    const checkpoint = store.getClarificationCheckpoint(runId, revision)!;
    expect(JSON.parse(checkpoint.payloadJson)).toMatchObject({
      proof: { kind: 'workflow', workflowId: 'wf-w98' },
      snapshot: { rounds: [{ status: 'issued', answers: [] }] },
    });

    const authored = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'JWT and no docs' }] });
    expect(authored.isError).toBe(true);
    expect(bodyOf(authored)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringContaining('model-authored CLAR') });
    expect(store.getClarificationCheckpoint(runId, revision)).toEqual(checkpoint);
    expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toEqual([]);
  });

  it('does not upgrade legacy count-only receipts or unbound answers into current approval', async () => {
    const { state, store, runId, call } = setup({ tier: 3, hooks, canAskUser: true });
    state.preflightReceipts.set(runId, { runId, workflowId: 'wf-legacy', blockingQuestionCount: 2, completedAt: Date.now() });
    state.clarificationAnswers.set(runId, [{ questionId: 'Q1', answer: 'JWT' }, { questionId: 'Q2', answer: 'No' }]);
    const legacy = await call('berry_plan', { action: 'record_clarification' });
    expect(legacy.isError).toBe(true);
    expect(bodyOf(legacy).detail).toContain('Preflight must complete');

    const preflight = await call('berry_plan', { action: 'preflight' });
    const pending = await call('berry_plan', { action: 'record_clarification' });
    expect(bodyOf(preflight)).toMatchObject({ workflowId: 'wf-w98', clarification: { status: 'awaiting' } });
    expect(bodyOf(pending).clarification).toEqual(bodyOf(preflight).clarification);
    expect(store.runInShortTx((tx) => tx.getRun(runId)?.ultracodeClarified)).toBe(false);
  });

  it('stays locked without a human reply even when headless questions have recommendations', async () => {
    const { store, runId, call } = setup({ tier: 3, hooks, canAskUser: false });
    const preflight = await call('berry_plan', { action: 'preflight' });
    expect(bodyOf(preflight)).toMatchObject({
      canAskUser: false,
      clarification: { status: 'awaiting', textReplyExample: expect.stringMatching(/^berry reply C[0-9a-f]+ Q1=JWT Q2=NO$/) },
    });
    const pending = await call('berry_plan', { action: 'record_clarification' });
    expect(bodyOf(pending).clarification).toEqual(bodyOf(preflight).clarification);
    const lock = await call('berry_plan', { action: 'lock_plan' });
    expect(lock.isError).toBe(true);
    expect(bodyOf(lock)).toMatchObject({ code: 'GUARD_BLOCKED', detail: expect.stringContaining('current revision clarification') });
    expect(store.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({ state: 'SCOPING', ultracodeClarified: false });
    expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toEqual([]);
  });
});
