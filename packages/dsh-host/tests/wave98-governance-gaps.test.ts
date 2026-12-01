/**
 * Wave 98（dsh-host Wave 97 审计残项）回归：
 * - F8：Run 启动前已存活的 PTY/后台壳会话必须计入该 Run 的背景写者，unit_ready 硬门禁必须看见它们；job/settled 后解除。
 * - F12：T3 澄清门禁必须绑定 preflight 的 blocking question id，答非阻塞问题不得通关；legacy 回执退回计数检查并在 detail 标注。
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

describe('Wave 98 F12 — the T3 clarification gate is bound to blocking question ids', () => {
  const blocking = [
    { id: 'Q1', header: 'Auth', question: 'JWT or session?', multi_select: false, options: [{ label: 'JWT (Recommended)', description: 'Stateless' }, { label: 'Session', description: 'Stateful' }] },
    { id: 'Q2', header: 'Docs', question: 'Generate docs?', multi_select: false, options: [{ label: 'No (Recommended)', description: 'Skip' }] },
  ];
  const hooks = (canAskUser?: boolean): ToolHostHooks => ({
    runPreflightWorkflow: async () => ({ workflowId: 'wf-w98', blockingQuestions: blocking }),
    ...(canAskUser === undefined ? {} : { canAskUser: () => canAskUser }),
  });

  it('persists ids/options, rejects a NON-blocking answer, and succeeds only when every blocking id is answered', async () => {
    const { state, runId, call } = setup({ tier: 3, hooks: hooks() });
    expect((await call('berry_plan', { action: 'preflight' })).isError).toBe(false);
    const receipt = state.preflightReceipts.get(runId)!;
    expect(receipt.blockingQuestionIds).toEqual(['Q1', 'Q2']);
    expect(receipt.blockingQuestionOptions).toEqual({ Q1: ['JWT (Recommended)', 'Session'], Q2: ['No (Recommended)'] });

    // Trivial/non-blocking question answered: must NOT satisfy the gate.
    state.clarificationAnswers.set(runId, [{ questionId: 'Q9', answer: 'trivial' }]);
    const unrelated = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'Self-composed' }] });
    expect(unrelated.isError).toBe(true);
    expect(bodyOf(unrelated).code).toBe('GUARD_BLOCKED');
    expect(String(bodyOf(unrelated).detail)).toContain('Q1, Q2');

    // Partial coverage: still blocked on the missing blocking id.
    state.clarificationAnswers.set(runId, [{ questionId: 'Q1', answer: 'JWT' }]);
    const partial = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'JWT' }] });
    expect(partial.isError).toBe(true);
    expect(String(bodyOf(partial).detail)).toContain('Q2');

    // Every blocking id answered -> succeeds and hard-closes clarification.
    state.clarificationAnswers.set(runId, [{ questionId: 'Q1', answer: 'JWT' }, { questionId: 'Q2', answer: 'No' }]);
    const ok = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'JWT stateless' }, { reqId: 'CLAR-2', statement: 'No docs' }] });
    expect(ok.isError).toBe(false);
    expect(bodyOf(ok)).toMatchObject({ ok: true, clarifiedCount: 2, ultracodeClarified: true });
    expect(bodyOf(ok).legacyReceipt).toBeUndefined();
  });

  it('keeps legacy receipts on the old count check and marks them legacy in the detail/payload', async () => {
    const { state, runId, call } = setup({ tier: 3, hooks: hooks() });
    state.preflightReceipts.set(runId, { runId, workflowId: 'wf-legacy', blockingQuestionCount: 2, completedAt: Date.now() });
    const noAnswer = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'x' }] });
    expect(noAnswer.isError).toBe(true);
    expect(String(bodyOf(noAnswer).detail)).toContain('legacy receipt');

    state.clarificationAnswers.set(runId, [{ questionId: 'anything', answer: 'human said so' }]);
    const legacyOk = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'x' }] });
    expect(legacyOk.isError).toBe(false);
    expect(bodyOf(legacyOk).legacyReceipt).toBe(true);
  });

  it('keeps the documented headless recommended-defaults path (no ask tool) working', async () => {
    const { state, runId, call } = setup({ tier: 3, hooks: hooks(), canAskUser: false });
    expect((await call('berry_plan', { action: 'preflight' })).isError).toBe(false);
    expect(state.preflightReceipts.get(runId)?.blockingQuestionIds).toEqual(['Q1', 'Q2']);
    const ok = await call('berry_plan', { action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'Use recommended defaults' }] });
    expect(ok.isError).toBe(false);
    expect(bodyOf(ok)).toMatchObject({ ok: true, ultracodeClarified: true, mode: 'headless_recommended_defaults' });
  });
});
