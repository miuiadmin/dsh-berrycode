import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  attachSessionEventMeter,
  detectAvailableModelFamilies,
  extractModelFamily,
  isWeakSandbox,
  mountBundledSkills,
  probeAskUserTool,
  probeGoalsService,
  probeLlmService,
  probeServiceForAgent,
  probeSubagentsService,
  probeTokenMeter,
  probeToolForAgent,
  probeWorkflowEngine,
} from '../src/capabilities.js';
import type {
  DshAgent,
  DshContext,
  DshGoalsService,
  DshLlmService,
  DshSessionEvent,
  DshSubagentsService,
  DshTokenMeterService,
  DshWorkflowEngine,
} from '../src/dsh-types.js';

interface MockHostContext {
  readonly ctx: DshContext;
  readonly emitSessionEvent: (event: DshSessionEvent & Record<string, unknown>) => void;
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

    const { ctx } = createMockContext({
      toolsByAgent: new Map([
        ['agent-a', { ask_user_question: askToolA }],
        ['agent-b', { ask_user_question: askToolB }],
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

    expect(probeAskUserTool(ctx)).toBeUndefined();
    expect(probeAskUserTool(ctx, agentA)).toBe(askToolA);
    expect(probeAskUserTool(ctx, agentB)).toBe(askToolB);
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
