import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  attachSessionEventMeter,
  detectAvailableModelFamilies,
  extractAskUserClarificationAnswers,
  extractModelFamily,
  isWeakSandbox,
  mountBundledSkills,
  probeAskUserTool,
  probeGoalsService,
  probeLlmService,
  probeServiceForAgent,
  probeSpillStore,
  probeSubagentsService,
  probeTokenMeter,
  probeToolForAgent,
  probeWorkflowEngine,
  readContextPressure,
} from '../src/capabilities.js';
import type {
  DshAgent,
  DshContext,
  DshGoalsService,
  DshLlmService,
  DshSessionEvent,
  DshSubagentsService,
  DshTokenMeterService,
  DshToolExecution,
  DshToolResult,
  DshWorkflowEngine,
} from '../src/dsh-types.js';

interface MockHostContext {
  readonly ctx: DshContext;
  readonly emitSessionEvent: (event: DshSessionEvent & Record<string, unknown>) => void;
  readonly emitPostExecute: (exec: DshToolExecution, result: DshToolResult) => void;
  readonly sessionEventRegistrations: () => number;
  readonly pluginCalls: Array<{ readonly plugin: unknown; readonly config?: Record<string, unknown> }>;
  readonly disposed: () => boolean;
}

function createMockContext(opts: {
  readonly services?: Record<string, unknown>;
  readonly toolsByAgent?: Map<string, Record<string, unknown>>;
  readonly hasSkillsService?: boolean;
} = {}): MockHostContext {
  const services = new Map<string, unknown>(Object.entries(opts.services ?? {}));
  const listeners: Array<(event: DshSessionEvent) => void> = [];
  const postExecListeners: Array<(exec: DshToolExecution, result: DshToolResult) => void> = [];
  const pluginCalls: Array<{ readonly plugin: unknown; readonly config?: Record<string, unknown> }> = [];
  let sessionRegs = 0;
  let unsubscribed = false;

  const toolsService = {
    get: (name: string, agent?: DshAgent): unknown => {
      const key = agent?.id ?? '__root__';
      return opts.toolsByAgent?.get(key)?.[name];
    },
  };

  const ctx = {
    tools: toolsService,
    get: <T = unknown>(name: string): T | undefined => services.get(name) as T | undefined,
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      if (deps.includes('skills') && !opts.hasSkillsService) {
        return () => { /* headless noop */ };
      }
      void callback(ctx);
      return () => { /* dispose inject */ };
    },
    on: (event: string, listener: (...args: never[]) => unknown) => {
      if (event === 'session/event') {
        sessionRegs += 1;
        const typed = listener as unknown as (e: DshSessionEvent) => void;
        listeners.push(typed);
        return () => {
          unsubscribed = true;
          const idx = listeners.indexOf(typed);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      }
      if (event === 'tools/post-execute') {
        const typed = listener as unknown as (exec: DshToolExecution, result: DshToolResult) => void;
        postExecListeners.push(typed);
        return () => {
          const idx = postExecListeners.indexOf(typed);
          if (idx >= 0) postExecListeners.splice(idx, 1);
        };
      }
      return undefined;
    },
    plugin: (plugin: unknown, config?: Record<string, unknown>) => {
      pluginCalls.push(config ? { plugin, config } : { plugin });
      return undefined;
    },
  } as unknown as DshContext;

  return {
    ctx,
    emitSessionEvent: (event) => {
      for (const fn of [...listeners]) fn(event);
    },
    emitPostExecute: (exec, result) => {
      for (const fn of [...postExecListeners]) fn(exec, result);
    },
    sessionEventRegistrations: () => sessionRegs,
    pluginCalls,
    disposed: () => unsubscribed,
  };
}

describe('Preset-scoped dynamic probing (no top-level parameterless cache)', () => {
  it('returns different tools for different agents and falls back to agent.ctx.tools', () => {
    const askToolA = { name: 'ask_user_question', scope: 'preset-a' };
    const askToolB = { name: 'ask_user_question', scope: 'preset-b' };
    const localToolC = { name: 'ask_user_question', scope: 'agent-c-local' };
    const hapiToolD = { name: 'mcp__hapi__ask_user_question', scope: 'preset-hapi' };

    const { ctx } = createMockContext({
      toolsByAgent: new Map([
        ['agent-a', { ask_user_question: askToolA }],
        ['agent-b', { ask_user_question: askToolB }],
        ['agent-d', { mcp__hapi__ask_user_question: hapiToolD }],
      ]),
    });

    const agentA: DshAgent = { id: 'agent-a' };
    const agentB: DshAgent = { id: 'agent-b' };
    const agentC: DshAgent = {
      id: 'agent-c',
      ctx: createMockContext({
        toolsByAgent: new Map([['agent-c', { ask_user_question: localToolC }]]),
      }).ctx,
    };
    const agentD: DshAgent = { id: 'agent-d' };

    expect(probeAskUserTool(ctx)).toBeUndefined();
    expect(probeAskUserTool(ctx, agentA)).toBe(askToolA);
    expect(probeAskUserTool(ctx, agentB)).toBe(askToolB);
    expect(probeAskUserTool(ctx, agentD)).toBe(hapiToolD);
    expect(probeToolForAgent(ctx, 'ask_user_question', agentC)).toBe(localToolC);
  });

  it('probes services dynamically across agent.ctx -> agentPresets.serviceFor -> root ctx', () => {
    const rootWorkflow: DshWorkflowEngine = { start: vi.fn() };
    const presetWorkflow: DshWorkflowEngine = { start: vi.fn() };
    const agentWorkflow: DshWorkflowEngine = { start: vi.fn() };
    const goalsA: DshGoalsService = { get: vi.fn() };
    const goalsB: DshGoalsService = { get: vi.fn() };
    const subagents: DshSubagentsService = { startActivation: vi.fn() };
    const tokenMeter: DshTokenMeterService = { contextPressure: vi.fn() };
    const llm: DshLlmService = { listModels: vi.fn() };

    const { ctx } = createMockContext({
      services: {
        workflowEngine: rootWorkflow,
        subagents,
        tokenMeter,
        llm,
        agentPresets: {
          serviceFor: <T = unknown>(agent: DshAgent | undefined, svc: string): T | undefined => {
            if (agent?.id === 'preset-agent' && svc === 'workflowEngine') return presetWorkflow as T;
            if (agent?.id === 'preset-agent' && svc === 'goals') return goalsA as T;
            if (agent?.id === 'other-agent' && svc === 'goals') return goalsB as T;
            return undefined;
          },
        },
      },
    });

    const presetAgent: DshAgent = { id: 'preset-agent' };
    const otherAgent: DshAgent = { id: 'other-agent' };
    const directCtxAgent: DshAgent = {
      id: 'direct-agent',
      ctx: createMockContext({ services: { workflowEngine: agentWorkflow } }).ctx,
    };

    expect(probeWorkflowEngine(ctx)).toBe(rootWorkflow);
    expect(probeWorkflowEngine(ctx, presetAgent)).toBe(presetWorkflow);
    expect(probeWorkflowEngine(ctx, directCtxAgent)).toBe(agentWorkflow);
    expect(probeGoalsService(ctx, presetAgent)).toBe(goalsA);
    expect(probeGoalsService(ctx, otherAgent)).toBe(goalsB);
    expect(probeSubagentsService(ctx, presetAgent)).toBe(subagents);
    expect(probeTokenMeter(ctx, presetAgent)).toBe(tokenMeter);
    expect(probeLlmService(ctx, presetAgent)).toBe(llm);
    expect(probeServiceForAgent(ctx, 'nonexistent', presetAgent)).toBeUndefined();
  });

  it('AUD2-11: probes spillStore dynamically and safely reads tokenMeter.contextPressure(session)', async () => {
    const rootSpill = { kind: 'root-spill' };
    const presetSpill = { kind: 'preset-spill' };
    const syncMeter: DshTokenMeterService = { contextPressure: (s) => ({ session: s, ratio: 0.72 }) };
    const asyncMeter: DshTokenMeterService = { contextPressure: async () => 0 };
    const throwingMeter: DshTokenMeterService = { contextPressure: () => { throw new Error('meter boom'); } };
    const rejectingMeter: DshTokenMeterService = { contextPressure: async () => { throw new Error('async boom'); } };

    const { ctx } = createMockContext({
      services: {
        spillStore: rootSpill,
        tokenMeter: syncMeter,
        agentPresets: {
          serviceFor: <T = unknown>(agent: DshAgent | undefined, svc: string): T | undefined => {
            if (agent?.id === 'a-preset' && svc === 'spillStore') return presetSpill as T;
            if (agent?.id === 'a-async' && svc === 'tokenMeter') return asyncMeter as T;
            if (agent?.id === 'a-throw' && svc === 'tokenMeter') return throwingMeter as T;
            if (agent?.id === 'a-reject' && svc === 'tokenMeter') return rejectingMeter as T;
            return undefined;
          },
        },
      },
    });

    expect(probeSpillStore(ctx)).toBe(rootSpill);
    expect(probeSpillStore(ctx, { id: 'a-preset' })).toBe(presetSpill);
    expect(probeSpillStore(createMockContext().ctx)).toBeUndefined();

    expect(await readContextPressure(ctx, undefined, 'sess-1')).toEqual({ session: 'sess-1', ratio: 0.72 });
    expect(await readContextPressure(ctx, { id: 'a-async' }, 'sess-2')).toBe(0);
    expect(await readContextPressure(ctx, { id: 'a-throw' }, 'sess-3')).toBeNull();
    expect(await readContextPressure(ctx, { id: 'a-reject' }, 'sess-4')).toBeNull();
    expect(await readContextPressure(createMockContext().ctx, undefined, 'sess-5')).toBeNull();
    expect(await readContextPressure(createMockContext({ services: { tokenMeter: {} } }).ctx, undefined, 'sess-6')).toBeNull();
  });
});

describe('Zero-copy skill mounting (mountBundledSkills)', () => {
  it('invokes skillCtx.plugin with dsh-berrycode options when skills service is present', async () => {
    const mockHost = createMockContext({ hasSkillsService: true });
    const fakeSkillFsPlugin = { name: 'dsh-skill-filesystem', apply: vi.fn() };
    const bundledSkillDir = '/tmp/dsh-berrycode/skills/';

    mountBundledSkills(mockHost.ctx, {
      bundledSkillDir,
      loadSkillFilesystem: async () => fakeSkillFsPlugin,
    });

    await vi.waitFor(() => {
      expect(mockHost.pluginCalls).toHaveLength(1);
    });

    expect(mockHost.pluginCalls[0]).toEqual({
      plugin: fakeSkillFsPlugin,
      config: {
        providerName: 'dsh-berrycode',
        includeDefaultRoots: false,
        bundledSkillDir,
        watch: false,
      },
    });
  });

  it('defaults bundledSkillDir to packages/dsh-host/skills/', async () => {
    const mockHost = createMockContext({ hasSkillsService: true });
    const fakeSkillFsPlugin = { name: 'dsh-skill-filesystem' };

    mountBundledSkills(mockHost.ctx, {
      loadSkillFilesystem: async () => fakeSkillFsPlugin,
    });

    await vi.waitFor(() => {
      expect(mockHost.pluginCalls).toHaveLength(1);
    });

    const expectedDir = resolve(fileURLToPath(new URL('../skills/', import.meta.url)));
    const actualDir = resolve(String(mockHost.pluginCalls[0]?.config?.bundledSkillDir));
    expect(actualDir).toBe(expectedDir);
  });

  it('gracefully skips when skills service is absent (Headless) or module import fails', async () => {
    const headlessHost = createMockContext({ hasSkillsService: false });
    const loader = vi.fn(async () => ({ name: 'should-not-load' }));
    mountBundledSkills(headlessHost.ctx, { loadSkillFilesystem: loader });
    await Promise.resolve();
    expect(loader).not.toHaveBeenCalled();
    expect(headlessHost.pluginCalls).toHaveLength(0);

    const failingHost = createMockContext({ hasSkillsService: true });
    mountBundledSkills(failingHost.ctx, {
      loadSkillFilesystem: async () => {
        throw new Error('Cannot find module @deepseek-ai/dsh-skill-filesystem');
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(failingHost.pluginCalls).toHaveLength(0);
  });
});

describe('Single global session/event aggregator (attachSessionEventMeter)', () => {
  it('registers exactly one listener, sums 4 mutually exclusive buckets across main+child, never adds reasoningTokens, and deduplicates attempt+message', () => {
    const mockHost = createMockContext();
    const sessionToRun = new Map([
      ['main-sess', 'run-1'],
      ['child-sess', 'run-1'],
    ]);
    const updates: number[] = [];

    const meter = attachSessionEventMeter(mockHost.ctx, {
      resolveRunId: (sid) => sessionToRun.get(sid),
      onUsageUpdated: (_runId, delta) => updates.push(delta),
    });

    expect(mockHost.sessionEventRegistrations()).toBe(1);

    // Non-final streaming attempt must be ignored
    mockHost.emitSessionEvent({
      type: 'assistant/attempt',
      sessionId: 'main-sess',
      payload: { messageId: 'm1', final: false },
      usage: { uncachedInput: 50, output: 10, reasoningTokens: 999 },
    });
    expect(meter.getUsage('run-1').totalTokens).toBe(0);

    // Final attempt with reasoningTokens (must NOT be added)
    mockHost.emitSessionEvent({
      type: 'assistant/attempt',
      sessionId: 'main-sess',
      payload: { messageId: 'm1', final: true },
      usage: { uncachedInput: 100, output: 40, cacheRead: 20, cacheWrite: 10, reasoningTokens: 500 },
    });
    expect(meter.getUsage('run-1')).toEqual({
      uncachedInput: 100,
      output: 40,
      cacheRead: 20,
      cacheWrite: 10,
      totalTokens: 170,
      costUsd: null,
      pricingUnavailable: true,
    });

    // Finalized message with same id must replace attempt rather than double-counting
    mockHost.emitSessionEvent({
      type: 'assistant/message',
      sessionId: 'main-sess',
      payload: { messageId: 'm1' },
      usage: { uncachedInput: 100, output: 45, cacheRead: 20, cacheWrite: 10, reasoningTokens: 500 },
    });
    expect(meter.getUsage('run-1').totalTokens).toBe(175);

    // Duplicate message delivery with same id must be ignored
    mockHost.emitSessionEvent({
      type: 'assistant/message',
      sessionId: 'main-sess',
      payload: { messageId: 'm1' },
      usage: { uncachedInput: 100, output: 45, cacheRead: 20, cacheWrite: 10 },
    });
    expect(meter.getUsage('run-1').totalTokens).toBe(175);

    // Child session using same messageId 'm1' aggregates cleanly under same runId without colliding
    mockHost.emitSessionEvent({
      type: 'assistant/message',
      sessionId: 'child-sess',
      payload: { messageId: 'm1' },
      usage: { uncachedInput: 60, output: 30, cacheRead: 15, cacheWrite: 5, reasoningTokens: 300 },
    });

    expect(meter.getUsage('run-1')).toEqual({
      uncachedInput: 160,
      output: 75,
      cacheRead: 35,
      cacheWrite: 15,
      totalTokens: 285,
      costUsd: null,
      pricingUnavailable: true,
    });
    expect(updates).toEqual([170, 5, 110]);

    // Anonymous attempt followed by anonymous message on same session also avoids double-counting
    mockHost.emitSessionEvent({
      type: 'assistant/attempt',
      sessionId: 'main-sess',
      usage: { uncachedInput: 10, output: 5 },
    });
    mockHost.emitSessionEvent({
      type: 'assistant/message',
      sessionId: 'main-sess',
      usage: { uncachedInput: 10, output: 8 },
    });
    expect(meter.getUsage('run-1').totalTokens).toBe(303);

    meter.resetRun('run-1');
    expect(meter.getUsage('run-1').totalTokens).toBe(0);
    meter.dispose();
    expect(mockHost.disposed()).toBe(true);
  });

  it('routes job/settled and tracks read-only audit tools per agentId (excluding writes & errors)', () => {
    const mockHost = createMockContext();
    const settledJobs: DshSessionEvent[] = [];

    const meter = attachSessionEventMeter(mockHost.ctx, {
      resolveRunId: () => 'run-1',
      onJobSettled: (ev) => settledJobs.push(ev),
      resolveCostUsd: (b) => (b.uncachedInput * 3 + b.output * 15) / 1_000_000,
    });

    mockHost.emitSessionEvent({ type: 'job/settled', jobId: 'job-42', status: 'completed' });
    expect(settledJobs).toHaveLength(1);
    expect(settledJobs[0]?.jobId).toBe('job-42');

    // Read-only audit tools counted per agentId, deduped across call+result by callId
    mockHost.emitSessionEvent({ type: 'tool/call', agentId: 'auditor-1', toolName: 'read', payload: { callId: 'c1' } });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'read', payload: { callId: 'c1' } });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'grep' });
    mockHost.emitSessionEvent({ type: 'tool/executed', agentId: 'auditor-1', payload: { toolName: 'list_files' } });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-2', toolName: 'glob' });

    // Non-read-only tools and denied/errored read tools must NOT count
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'write' });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'bash' });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'read', status: 'denied' });
    mockHost.emitSessionEvent({ type: 'tool/result', agentId: 'auditor-1', toolName: 'read', payload: { isError: true } });

    expect(meter.getReadOnlyToolCount('auditor-1')).toBe(3);
    expect(meter.getReadOnlyToolCount('auditor-2')).toBe(1);
    expect(meter.getReadOnlyToolCount('unknown-agent')).toBe(0);

    // Optional USD pricing works when explicitly provided
    mockHost.emitSessionEvent({
      type: 'assistant/message',
      sessionId: 's1',
      payload: { messageId: 'priced-1' },
      usage: { uncachedInput: 1_000_000, output: 1_000_000 },
    });
    expect(meter.getUsage('run-1').pricingUnavailable).toBe(false);
    expect(meter.getUsage('run-1').costUsd).toBeCloseTo(18, 6);
  });
});

describe('Model family discovery & sandbox tightening', () => {
  it('detects multiple distinct model families and groups gpt/o1/o3 under one openai family', async () => {
    const listModels = vi.fn(async () => [
      'anthropic/claude-sonnet-4',
      { id: 'claude-opus-4' },
      'deepseek-reasoner',
      'openai/gpt-4o',
      { id: 'o3-mini' },
      { id: 'o1-preview' },
      { id: 'gemini-2.5-pro', family: 'gemini' },
    ]);
    const { ctx } = createMockContext({ services: { llm: { listModels } } });

    const count = await detectAvailableModelFamilies(ctx, 'default');
    expect(listModels).toHaveBeenCalledWith('default');
    expect(count).toBe(4);
    expect(extractModelFamily('gpt-4.1')).toBe('openai');
    expect(extractModelFamily('o3-mini')).toBe('openai');
  });

  it('defaults cleanly to 1 for single-family, empty, missing llm, or rejecting listModels', async () => {
    const singleCtx = createMockContext({
      services: { llm: { listModels: async () => ['deepseek-chat', 'deepseek-reasoner'] } },
    }).ctx;
    expect(await detectAvailableModelFamilies(singleCtx)).toBe(1);

    const emptyCtx = createMockContext({
      services: { llm: { listModels: async () => [] } },
    }).ctx;
    expect(await detectAvailableModelFamilies(emptyCtx)).toBe(1);

    const missingCtx = createMockContext().ctx;
    expect(await detectAvailableModelFamilies(missingCtx)).toBe(1);

    const errorCtx = createMockContext({
      services: {
        llm: {
          listModels: async () => {
            throw new Error('provider offline');
          },
        },
      },
    }).ctx;
    expect(await detectAvailableModelFamilies(errorCtx)).toBe(1);
  });

  it('identifies weak sandbox when danger-full-access or unset', () => {
    expect(isWeakSandbox()).toBe(true);
    expect(isWeakSandbox({ id: 'a1' })).toBe(true);
    expect(isWeakSandbox({ id: 'a2', sandboxMode: '' })).toBe(true);
    expect(isWeakSandbox({ id: 'a3', sandboxMode: 'danger-full-access' })).toBe(true);
    expect(isWeakSandbox({ id: 'a4', sandboxMode: 'workspace-write' })).toBe(false);
    expect(isWeakSandbox({ id: 'a5', sandboxMode: 'read-only' })).toBe(false);
  });
});

describe('Live ask_user_question clarification extraction & capture', () => {
  it('extracts immediate answer batch (selected, multi-select + custom, custom-only, skipped default) from JSON string or object content', () => {
    const jsonResult: DshToolResult = {
      isError: false,
      content: JSON.stringify({
        status: 'answered',
        answers: [
          { id: 'Q1', selected: ['PostgreSQL (Recommended)'] },
          { id: 'Q2', selected: ['Auth', 'RBAC'], custom: 'JWT with 1h TTL' },
          { id: 'Q3', selected: [], custom: 'Keep existing webhook format' },
          { id: 'Q4', selected: [], custom: '' },
          { id: 'Q5', selected: [] },
        ],
      }),
    };

    expect(extractAskUserClarificationAnswers(jsonResult)).toEqual([
      { questionId: 'Q1', answer: 'PostgreSQL (Recommended)' },
      { questionId: 'Q2', answer: 'Auth, RBAC; JWT with 1h TTL' },
      { questionId: 'Q3', answer: 'Keep existing webhook format' },
      { questionId: 'Q4', answer: '(skipped — default recommended)' },
      { questionId: 'Q5', answer: '(skipped — default recommended)' },
    ]);

    const objResult: DshToolResult = {
      isError: false,
      content: {
        answers: [{ id: 'Q1', selected: ['Yes'] }],
      },
    };
    expect(extractAskUserClarificationAnswers(objResult)).toEqual([
      { questionId: 'Q1', answer: 'Yes' },
    ]);
  });

  it('returns null for mode: timed pending state, errored results, malformed JSON, or empty answers', () => {
    expect(extractAskUserClarificationAnswers({
      isError: false,
      content: JSON.stringify({ status: 'pending', requestId: 'req-1' }),
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({
      isError: false,
      content: JSON.stringify({ status: 'pending', answers: [{ id: 'Q1', selected: ['A'] }] }),
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({
      isError: false,
      content: { pending: true, answers: [{ id: 'Q1', selected: ['A'] }] },
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({
      isError: true,
      content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['A'] }] }),
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({
      isError: false,
      content: JSON.stringify({ isError: true, answers: [{ id: 'Q1', selected: ['A'] }] }),
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({
      isError: false,
      content: JSON.stringify({ answers: [] }),
    })).toBeNull();
    expect(extractAskUserClarificationAnswers({ isError: false, content: '{not-json' })).toBeNull();
    expect(extractAskUserClarificationAnswers(null)).toBeNull();
  });

  it('captures tools/post-execute (ask_user_question + mcp__hapi__ask_user_question), ignores pending/error, and converges mode: timed via session/event', () => {
    const mockHost = createMockContext();
    const captured: Array<{ readonly runId: string; readonly answers: readonly { readonly questionId: string; readonly answer: string }[] }> = [];

    const meter = attachSessionEventMeter(mockHost.ctx, {
      resolveRunId: (sid) => (sid === 'sess-t3' ? 'run-t3' : null),
      onClarificationResolved: (runId, answers) => captured.push({ runId, answers }),
    });

    // 1) mode: timed pending post-execute must be ignored
    mockHost.emitPostExecute(
      { token: 't1', name: 'ask_user_question', arguments: {}, sessionId: 'sess-t3' },
      { isError: false, content: JSON.stringify({ status: 'pending', pending: true, requestId: 'req-timed' }) },
    );
    expect(captured).toHaveLength(0);

    // 2) errored post-execute must be ignored
    mockHost.emitPostExecute(
      { token: 't2', name: 'ask_user_question', arguments: {}, sessionId: 'sess-t3' },
      { isError: true, content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['A'] }] }) },
    );
    expect(captured).toHaveLength(0);

    // 3) unrelated tool or unbound session must be ignored
    mockHost.emitPostExecute(
      { token: 't3', name: 'read', arguments: {}, sessionId: 'sess-t3' },
      { isError: false, content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['A'] }] }) },
    );
    mockHost.emitPostExecute(
      { token: 't4', name: 'ask_user_question', arguments: {}, sessionId: 'sess-unbound' },
      { isError: false, content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['A'] }] }) },
    );
    expect(captured).toHaveLength(0);

    // 4) mode: timed async convergence via session/event ask_user/resolved
    mockHost.emitSessionEvent({
      type: 'ask_user/resolved',
      sessionId: 'sess-t3',
      status: 'pending',
      payload: { answers: [{ id: 'Q1', selected: ['Premature'] }] },
    });
    expect(captured).toHaveLength(0);

    mockHost.emitSessionEvent({
      type: 'ask_user/resolved',
      sessionId: 'sess-t3',
      payload: {
        status: 'resolved',
        answers: [
          { id: 'Q1', selected: ['Option A'] },
          { id: 'Q2', selected: [], custom: '' },
        ],
      },
    });
    expect(captured).toEqual([
      {
        runId: 'run-t3',
        answers: [
          { questionId: 'Q1', answer: 'Option A' },
          { questionId: 'Q2', answer: '(skipped — default recommended)' },
        ],
      },
    ]);

    // 5) mcp__hapi__ask_user_question alias via tools/post-execute (resolved via agent.sessionId)
    mockHost.emitPostExecute(
      { token: 't5', name: 'mcp__hapi__ask_user_question', arguments: {}, agent: { id: 'lead', sessionId: 'sess-t3' } },
      { isError: false, content: JSON.stringify({ answers: [{ id: 'Q9', selected: ['Yes'], custom: 'strict' }] }) },
    );
    expect(captured).toHaveLength(2);
    expect(captured[1]).toEqual({
      runId: 'run-t3',
      answers: [{ questionId: 'Q9', answer: 'Yes; strict' }],
    });

    // 6) session/event tool/result for ask_user_question
    mockHost.emitSessionEvent({
      type: 'tool/result',
      sessionId: 'sess-t3',
      toolName: 'ask_user_question',
      payload: {
        result: {
          isError: false,
          content: JSON.stringify({ answers: [{ id: 'Q10', selected: ['From tool/result'] }] }),
        },
      },
    });
    expect(captured).toHaveLength(3);
    expect(captured[2]).toEqual({
      runId: 'run-t3',
      answers: [{ questionId: 'Q10', answer: 'From tool/result' }],
    });

    // 7) dispose removes both session/event and tools/post-execute listeners
    meter.dispose();
    mockHost.emitPostExecute(
      { token: 't6', name: 'ask_user_question', arguments: {}, sessionId: 'sess-t3' },
      { isError: false, content: JSON.stringify({ answers: [{ id: 'Q11', selected: ['After dispose'] }] }) },
    );
    expect(captured).toHaveLength(3);
  });
});

describe('detectAvailableModelFamilies without listProviders (V2-R09)', () => {
  it('never calls listModels(undefined) when listProviders is missing and no provider is given', async () => {
    const calls: unknown[] = [];
    const listModels = async (p?: string) => {
      calls.push(p);
      if (p === undefined) throw new Error('NO_ADAPTER');
      return ['gpt-5', 'claude-opus-4'];
    };
    const { ctx } = createMockContext({ services: { llm: { listModels } } });
    expect(await detectAvailableModelFamilies(ctx)).toBe(1);
    expect(calls).toEqual([]);
    expect(await detectAvailableModelFamilies(ctx, 'openai')).toBe(2);
    expect(calls).toEqual(['openai']);
  });
});
