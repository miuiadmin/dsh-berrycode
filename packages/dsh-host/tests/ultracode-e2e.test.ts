import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  RECOVERY_BRIEFING_MAX_BYTES,
  exportFlightReport,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  writeRingLog,
} from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDockViewModel } from '../../client/src/index.js';
import {
  ASSESSMENT_WORKFLOW_META,
  ASSESSMENT_WORKFLOW_SCRIPT,
  HMR_RETAINER_SYMBOL,
  PREFLIGHT_WORKFLOW_META,
  PREFLIGHT_WORKFLOW_SCRIPT,
  acquireRetainedState,
  apply,
  isHostAttestedWorkflowId,
  name as pluginName,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshGoalsService,
  type DshPreStepDecision,
  type DshPreStepPayload,
  type DshPreExecuteDecision,
  type DshSessionEvent,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolGuardDecision,
  type DshToolResult,
  type DshWorkflowEngine,
  type DshWorkflowRun,
  type HmrRetainedBucket,
} from '../src/index.js';
import type { ClarificationView } from '../src/tiered-clarification.js';
import { seedClosedClarification } from './clarification-fixture.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface MockE2EHost {
  readonly ctx: DshContext;
  readonly goalsCreateSpy: ReturnType<typeof vi.fn>;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  readonly projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> }>;
  readonly registeredTools: Map<string, DshToolDefinition>;
  readonly registeredCommands: Map<string, CommandDef>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  visibleToolsFor: (agent?: DshAgent) => string[];
  runCommand: (commandName: string, args: string, ctx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: DshAgent }) => Promise<string>;
  callBerryTool: (toolName: 'berry_plan' | 'berry_step' | 'berry_recall', args: Record<string, unknown>, execCtx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: DshAgent }) => Promise<DshToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: DshAgent }) => Promise<DshToolResult>;
  dispatchAskUserTool: (args: Record<string, unknown>, execCtx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: DshAgent }, toolName?: 'ask_user_question' | 'mcp__hapi__ask_user_question') => Promise<DshToolResult>;
  runPreStep: (payload: DshPreStepPayload) => Promise<DshPreStepDecision>;
  dispose: () => void;
}

const tempRoots: string[] = [];
const activeHosts: MockE2EHost[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function createTempGitWorkspace(initialFiles: Record<string, string>): { readonly root: string; readonly repoRoot: string; readonly dshHome: string } {
  const root = mkdtempSync(join(tmpdir(), 'berry-ultracode-e2e-'));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): void => {
    execFileSync('git', [...args], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry UltraCode E2E']);
  git(['config', 'user.email', 'ultracode-e2e@berry.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial fixture']);

  return { root, repoRoot, dshHome };
}

function createMockE2EHost(extraServices: Record<string, unknown> = {}): MockE2EHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  const projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> }> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };

  const workflowStartSpy = vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts));
  const workflowEngine: DshWorkflowEngine = { start: workflowStartSpy };

  const goalsCreateSpy = vi.fn(async (opts: { readonly objective: string; readonly sessionId?: string; readonly maxGoalRounds?: number }) => ({
    id: `goal-${Date.now()}`,
    objective: opts.objective,
    status: 'active',
  }));
  const goals: DshGoalsService = {
    create: goalsCreateSpy,
    get: () => undefined,
    update: () => undefined,
  };

  const systemPrompt: DshSystemPromptService = {
    context: () => () => {},
  };

  const commands: DshCommandsService = {
    register: (def) => {
      registeredCommands.set(def.name, def);
      return () => { registeredCommands.delete(def.name); };
    },
  };

  const tools = {
    register: (def: DshToolDefinition) => {
      registeredTools.set(def.name, def);
      return () => { registeredTools.delete(def.name); };
    },
    guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
      toolGuards.push(fn);
      return () => {
        const idx = toolGuards.indexOf(fn);
        if (idx >= 0) toolGuards.splice(idx, 1);
      };
    },
    get: (toolName: string) => registeredTools.get(toolName),
  };

  const agents = {
    get: () => undefined,
    list: () => [],
    bySession: () => undefined,
  };

  const sessionProjections = {
    register: () => () => {},
    appendPluginRecord: (session: unknown, kind: string, payload: Record<string, unknown>) => {
      projectionUpdates.push({ session, kind, payload });
    },
  };

  const services: Record<string, unknown> = {
    ...extraServices,
    agents,
    tools,
    systemPrompt,
    commands,
    goals,
    workflowEngine,
    sessionProjections,
  };

  const ctx = {
    agents,
    tools,
    systemPrompt,
    commands,
    goals,
    workflowEngine,
    sessionProjections,
    get: <T = unknown>(svcName: string): T | undefined => services[svcName] as T | undefined,
    provide: (svcName: string, value?: unknown) => {
      services[svcName] = value;
    },
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      if (deps.every((d) => d in services)) {
        void callback(ctx);
      }
      return () => {};
    },
    on: (event: string, listener: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = eventListeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      eventListeners.set(event, list);
      return () => {
        const cur = eventListeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    plugin: () => undefined,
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
  } as unknown as DshContext;

  const dispatchPipeline = async (exec: DshToolExecution, leaf: () => Promise<DshToolResult> | DshToolResult): Promise<DshToolResult> => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    for (const listener of [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[]) {
      const decision = await listener(exec);
      if (decision?.kind === 'deny') {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    const middlewares = [...(eventListeners.get('tools/execute') ?? [])] as ExecuteMiddleware[];
    let idx = 0;
    const runNext = async (): Promise<DshToolResult> => {
      const mw = middlewares[idx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();
    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) {
      await listener(exec, result);
    }
    return result;
  };

  const host: MockE2EHost = {
    ctx,
    goalsCreateSpy,
    workflowStartSpy,
    projectionUpdates,
    registeredTools,
    registeredCommands,
    setWorkflowHandler: (fn) => { workflowHandler = fn; },
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    visibleToolsFor: (agent) => [...registeredTools.values()].filter((t) => t.when?.(agent) === true).map((t) => t.name),
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command "${commandName}" not registered`);
      const out = await def.execute({ sessionId: execCtx.sessionId, workspaceRoot: execCtx.workspaceRoot, ...(execCtx.agent ? { agent: execCtx.agent } : {}) }, args);
      return typeof out === 'string' ? out : '';
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const def = registeredTools.get(toolName);
      if (!def) throw new Error(`Tool "${toolName}" not registered`);
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, () => def.execute(args, exec));
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, async () => {
        mkdirSync(resolve(absPath, '..'), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchAskUserTool: async (args, execCtx, toolName = 'ask_user_question') => {
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, async () => ({ isError: false, content: '{}' }));
    },
    runPreStep: async (payload) => {
      const listeners = [...(eventListeners.get('agent/pre-step') ?? [])] as Array<
        (payload: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>
      >;
      const next = async (): Promise<DshPreStepDecision> => {
        const listener = listeners.shift();
        return listener ? listener(payload, next) : { kind: 'enter', messages: payload.messages };
      };
      return next();
    },
    dispose: () => {
      while (effectCleanups.length > 0) effectCleanups.pop()?.();
    },
  };

  activeHosts.push(host);
  return host;
}

function parseToolBody(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

type AwaitingClarification = Extract<ClarificationView, { status: 'awaiting' }>;

function pendingRound(res: DshToolResult, questionIds: string[]): AwaitingClarification {
  expect(res.isError, String(res.content)).toBe(false);
  const round = parseToolBody(res).clarification as ClarificationView;
  expect(round.status).toBe('awaiting');
  if (round.status !== 'awaiting') throw new Error('Expected an issued clarification round');
  expect(round.questions.map((q) => q.id)).toEqual(questionIds);
  return round;
}

function nativeAsk(
  host: MockE2EHost,
  sessionId: string,
  seq: number,
  request: AwaitingClarification['nativeRequest'],
  name = 'ask_user_question',
) {
  const callId = 'ask-clarification-' + seq;
  const location = { turn: seq, step: 1 };
  host.emit('session/event', { id: sessionId }, {
    type: 'tool/call', seq, data: { ...location, callId, name, arguments: JSON.stringify(request) },
  });
  return (
    outcome: { answers: readonly { id: string; selected: readonly string[] }[] } | { pending: true },
    opts: { sessionId?: string; sourceSeq?: number } = {},
  ) => {
    const result = 'pending' in outcome ? { ...outcome, callId, message: 'Answer later' } : outcome;
    host.emit('session/event', { id: opts.sessionId ?? sessionId }, {
      type: 'tool/result', seq: seq + 1, surfaceOp: 'append', sourceEventSeqs: [opts.sourceSeq ?? seq],
      data: {
        ...location,
        message: {
          role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        },
      },
    });
  };
}

function selections(round: AwaitingClarification, ...optionIds: Array<string | null>) {
  expect(optionIds).toHaveLength(round.nativeRequest.questions.length);
  return {
    answers: round.nativeRequest.questions.map((q, i) => {
      const optionId = optionIds[i];
      const option = q.options.find(({ label }) => label.startsWith(optionId + '. '));
      if (optionId !== null && !option) throw new Error('Test requested an unknown option: ' + optionId);
      return { id: q.id, selected: option ? [option.label] : [] };
    }),
  };
}

function binaryQuestion(id: string, question: string) {
  return {
    id, header: 'Choice', question, recommendedOptionId: 'A',
    options: [{ id: 'A', label: 'Yes', description: 'Include this behavior' }, { id: 'B', label: 'No', description: 'Leave it unchanged' }],
  };
}

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe('UltraCode M2 End-to-End Integration', () => {
  it('completes full /berry ultracode 15-task lifecycle with preflight, clarification, 0-token A2 fast-path, adversarial blocks, P1-P4 closeout, Dock, and flight report', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({
      'README.md': '# 15-module pipeline\n',
      'src/app.ts': 'export const pipelineReady = true;\n',
      'tests/pipeline.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { existsSync } from 'node:fs';",
        '',
        "test('pipeline entrypoint exists', () => {",
        "  assert.equal(existsSync('src/app.ts'), true);",
        '});',
        '',
      ].join('\n'),
    });

    const host = createMockE2EHost();
    const service = apply(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-ultracode-15';
    const leadAgent: DshAgent = { id: 'lead-ultracode', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };

    // T0/IDLE baseline: this mock host mounts no Web app, so the ACP/headless self-bootstrap entry is visible
    expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);
    expect(buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();

    // 1) Start T3 run via /berry ultracode
    const startReply = await host.runCommand(
      'berry',
      'ultracode "Build 15-module pipeline" --budget 20 --hours 4',
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(startReply).toContain('Started T3 run');
    expect(startReply).toContain('budget=$20');
    expect(startReply).toContain('hours=4h');

    // Verify the tools latch without arming autonomous execution during scoping.
    expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(host.goalsCreateSpy).not.toHaveBeenCalled();

    const store = state.stores.get(repoRoot);
    expect(store).toBeDefined();
    const expectedDb = resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath;
    expect(store!.dbPath).toBe(expectedDb);
    expect(existsSync(expectedDb)).toBe(true);
    expect(expectedDb.startsWith(repoRoot)).toBe(false);

    const activeRun = store!.getActiveRun(repoRoot);
    expect(activeRun).not.toBeNull();
    const runId = activeRun!.runId;
    expect(activeRun!.tier).toBe(3);
    expect(activeRun!.state).toBe('SCOPING');
    expect(activeRun!.maxBudgetUsd).toBe(20);
    expect(activeRun!.maxHours).toBe(4);

    const scopingDock = buildDockViewModel(service.getActiveRunSummary(sessionId));
    expect(scopingDock).not.toBeNull();
    expect(scopingDock!.visible).toBe(true);
    expect(scopingDock!.tone).toBe('scoping');
    expect(scopingDock!.badge).toBe('Berry T3');
    expect(scopingDock!.text).toContain('T3');
    expect(scopingDock!.text).toContain('SCOPING');
    expect(scopingDock!.text).not.toContain('\n');

    // 2) Stage 0: host-direct preflight via PREFLIGHT_WORKFLOW_SCRIPT (agentsStarted: 4)
    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-ultracodee2e400-reader-${i}`, toolName: 'read', payload: { callId: `pf-ultracodee2e400-read-${i}` } });
      }
      return {
        id: 'wf-preflight-15',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Mapped src/app.ts and tests/pipeline.test.mjs for 15-module pipeline.',
          candidateRequirements: Array.from({ length: 15 }, (_, idx) => ({
            id: `REQ-${idx + 1}`,
            kind: 'REQ',
            statement: `Implement pipeline module ${idx + 1}`,
            source: 'objective',
          })),
          autoResolvedDecisions: [
            { topic: 'Test framework', decision: 'node --test', evidence: 'tests/pipeline.test.mjs:1' },
          ],
          blockingQuestions: [
            {
              id: 'Q1',
              header: 'Module Export Contract',
              question: 'Should each pipeline module export runModN() returning its index?',
              recommendedOptionId: 'YES',
              options: [
                { id: 'YES', label: 'Yes', description: 'Uniform numeric contract across all 15 modules' },
                { id: 'NO', label: 'No', description: 'Custom export signature per module' },
              ],
            },
          ],
        }),
      };
    });

    const preflightRes = await host.callBerryTool('berry_plan', { action: 'preflight' }, { sessionId, workspaceRoot: repoRoot, agent: leadAgent });
    expect(preflightRes.isError).toBe(false);
    const preflightBody = parseToolBody(preflightRes);
    expect(preflightBody.workflowId).toBe('wf-preflight-15');
    const round = pendingRound(preflightRes, ['Q1']);
    expect(host.workflowStartSpy).toHaveBeenCalledTimes(1);
    expect(host.workflowStartSpy.mock.calls[0]?.[0]?.script).toBe(PREFLIGHT_WORKFLOW_SCRIPT);
    expect(host.workflowStartSpy.mock.calls[0]?.[0]?.meta).toEqual(PREFLIGHT_WORKFLOW_META);

    // Stage 1: a real host-issued card accepts a matching native receipt, not model-authored CLAR text.
    const execCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };
    expect(state.preflightReceipts.get(runId)?.autoResolvedDecisions).toHaveLength(1);
    const blockedClarRes = await host.callBerryTool('berry_plan', {
      action: 'record_clarification', items: [{ reqId: 'CLAR-1', statement: 'Premature' }],
    }, execCtx);
    expect(blockedClarRes.isError).toBe(true);
    expect(parseToolBody(blockedClarRes)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    nativeAsk(host, sessionId, 10, round.nativeRequest)(selections(round, 'YES'));

    const clarRes = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(clarRes.isError, String(clarRes.content)).toBe(false);
    const clarReqId = 'CLAR-' + runId + '-' + activeRun!.objectiveRevision + '-Q1';
    expect(parseToolBody(clarRes)).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [clarReqId] } });
    const postClar = store!.runInShortTx((tx) => ({
      run: tx.getRun(runId)!,
      reqs: tx.listRequirements(runId),
    }));
    expect(postClar.run.ultracodeClarified).toBe(true);
    expect(postClar.reqs).toContainEqual(expect.objectContaining({
      reqId: clarReqId, kind: 'CLAR', status: 'active',
      statement: 'Should each pipeline module export runModN() returning its index? — Yes',
    }));

    // 3) Stage 2: lock_plan with 15 atomic tasks (u-1..u-15), REQ-1..REQ-15, and behavioral unit oracle
    const reqs = Array.from({ length: 15 }, (_, idx) => ({
      reqId: `REQ-${idx + 1}`,
      kind: 'REQ',
      statement: `Implement pipeline module ${idx + 1} in src/mod-${idx + 1}.ts`,
    }));
    const units = Array.from({ length: 15 }, (_, idx) => ({
      unitId: `u-${idx + 1}`,
      kind: 'task',
      seq: idx + 1,
      wave: Math.floor(idx / 5) + 1,
      title: `Build module ${idx + 1}`,
      reqIds: idx === 0 ? ['REQ-1', clarReqId] : [`REQ-${idx + 1}`],
      dependsOn: idx === 0 ? [] : [`u-${idx}`],
      allowedWriteGlobs: [`src/mod-${idx + 1}.ts`],
    }));
    const allAuditedReqIds = [clarReqId, ...reqs.map((r) => r.reqId)];
    const oracles = [
      {
        oracleId: 'orc-pipeline',
        reqIds: allAuditedReqIds,
        kind: 'unit',
        argv: ['node', '--test', 'tests/pipeline.test.mjs'],
        lockedTestPaths: ['tests/pipeline.test.mjs'],
        timeoutTier: 'fast_30s',
      },
    ];

    const lockRes = await host.callBerryTool(
      'berry_plan',
      { action: 'lock_plan', reqs, units, oracles },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(lockRes.isError, String(lockRes.content)).toBe(false);
    expect(host.goalsCreateSpy).toHaveBeenCalledTimes(1);
    expect(host.goalsCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ objective: expect.stringContaining('Build 15-module pipeline') }),
    );
    expect(parseToolBody(lockRes)).toMatchObject({
      ok: true,
      state: 'EXECUTING',
      reqsUpserted: 15,
      unitsUpserted: 15,
      oraclesUpserted: 1,
    });

    // Execute all 15 tasks (claim_unit -> legal write -> submit_unit) + periodic A2 fast-path + mid-run amend block
    let fastPathChecks = 0;
    for (let i = 1; i <= 15; i += 1) {
      const unitId = `u-${i}`;
      const modRelPath = `src/mod-${i}.ts`;

      const claimRes = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId }, { sessionId, workspaceRoot: repoRoot, agent: leadAgent });
      expect(claimRes.isError).toBe(false);

      const writeRes = await host.dispatchWriteTool(
        modRelPath,
        `export const MOD_INDEX = ${i};\nexport function runMod${i}(): number {\n  return ${i};\n}\n`,
        { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
      );
      expect(writeRes.isError).toBe(false);

      const submitRes = await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId, changedPaths: [modRelPath] },
        { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
      );
      expect(submitRes.isError).toBe(false);
      expect(parseToolBody(submitRes)).toMatchObject({ ok: true, unitId, unitStatus: 'done' });

      // Periodic A2 assessment after tasks 5 and 10 must take 0-Token deterministic fast-path (< 500ms)
      if (i === 5 || i === 10) {
        const wfCountBefore = host.workflowStartSpy.mock.calls.length;
        const t0 = performance.now();
        const a2Res = await host.callBerryTool(
          'berry_step',
          { action: 'assess', checkpoint: 'periodic' },
          { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
        );
        const elapsedMs = performance.now() - t0;
        expect(a2Res.isError).toBe(false);
        const a2Body = parseToolBody(a2Res);
        expect(a2Body.verdict).toBe('CONTINUE');
        expect(String(a2Body.workflowId)).toMatch(/^deterministic-periodic-/);
        expect(host.workflowStartSpy.mock.calls.length).toBe(wfCountBefore);
        expect(elapsedMs).toBeLessThan(500);
        fastPathChecks += 1;
      }

      // Mid-run adversarial check: model self-calling berry_plan(action='amend') without /berry amend token -> GUARD_BLOCKED
      if (i === 6) {
        const selfAmendRes = await host.callBerryTool(
          'berry_plan',
          { action: 'amend', newObjective: 'Drop remaining modules', supersededReqIds: ['REQ-15'] },
          { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
        );
        expect(selfAmendRes.isError).toBe(true);
        expect(parseToolBody(selfAmendRes)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
      }
    }
    expect(fastPathChecks).toBe(2);
    expect(store!.getActiveRun(repoRoot)?.state).toBe('VERIFYING');

    const validRequirementAudit = [
      { reqId: clarReqId, status: 'VERIFIED_100', evidenceRef: 'src/mod-1.ts:2', evidenceSymbol: 'runMod1', gap: '' },
      ...Array.from({ length: 15 }, (_, idx) => ({
        reqId: `REQ-${idx + 1}`,
        status: 'VERIFIED_100',
        evidenceRef: `src/mod-${idx + 1}.ts:2`,
        evidenceSymbol: `runMod${idx + 1}`,
        gap: '',
      })),
    ];

    // 4) Adversarial check: shell assessment with agentsStarted: 0 -> SHELL_WORKFLOW_REJECTED
    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-1', toolName: 'read', payload: { callId: 'zero-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-2', toolName: 'grep', payload: { callId: 'zero-2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-shell-zero',
        agentsStarted: 0,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: validRequirementAudit,
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    const shellZeroRes = await host.callBerryTool(
      'berry_step',
      { action: 'assess', checkpoint: 'final_100pct' },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(shellZeroRes.isError).toBe(true);
    expect(parseToolBody(shellZeroRes)).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED' });
    expect(isHostAttestedWorkflowId(state, runId, 'wf-shell-zero')).toBe(false);

    // 5) Adversarial check: shell assessment with hallucinated disk evidence src/ghost.ts:999 -> SHELL_WORKFLOW_REJECTED
    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-1', toolName: 'read', payload: { callId: 'ghost-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-2', toolName: 'grep', payload: { callId: 'ghost-2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-shell-ghost',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: validRequirementAudit.map((item) =>
            item.reqId === 'REQ-7' ? { ...item, evidenceRef: 'src/ghost.ts:999' } : item,
          ),
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    const shellGhostRes = await host.callBerryTool(
      'berry_step',
      { action: 'assess', checkpoint: 'final_100pct' },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(shellGhostRes.isError).toBe(true);
    expect(parseToolBody(shellGhostRes)).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED' });
    expect(isHostAttestedWorkflowId(state, runId, 'wf-shell-ghost')).toBe(false);

    // 6) Adversarial check: berry_step(action='close') before attested READY_FOR_100PCT_CLOSEOUT -> ULTRACODE_ASSESSMENT_REQUIRED
    const prematureCloseRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Attempt premature close' },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(prematureCloseRes.isError).toBe(true);
    expect(parseToolBody(prematureCloseRes)).toMatchObject({ ok: false, code: 'ULTRACODE_ASSESSMENT_REQUIRED' });
    expect(store!.getActiveRun(repoRoot)?.state).toBe('VERIFYING');

    // 7) Stage 3: host-direct final_100pct assessment passing all 4 proofs (P1-P4)
    host.setWorkflowHandler(async (opts) => {
      expect(opts.script).toBe(ASSESSMENT_WORKFLOW_SCRIPT);
      expect(opts.meta).toEqual(ASSESSMENT_WORKFLOW_META);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 'final-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 'final-2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-final-100pct-ok',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: validRequirementAudit,
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const finalAssessRes = await host.callBerryTool(
      'berry_step',
      { action: 'assess', checkpoint: 'final_100pct' },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(finalAssessRes.isError).toBe(false);
    expect(parseToolBody(finalAssessRes)).toMatchObject({
      ok: true,
      checkpoint: 'final_100pct',
      verdict: 'READY_FOR_100PCT_CLOSEOUT',
      workflowId: 'wf-final-100pct-ok',
    });
    expect(isHostAttestedWorkflowId(state, runId, 'wf-final-100pct-ok')).toBe(true);

    // Export external JSON flight report via /berry export --json (while run is active, before close clears active binding)
    const exportPath = await host.runCommand('berry', 'export --json', { sessionId, workspaceRoot: repoRoot, agent: leadAgent });
    expect(exportPath.endsWith('.json')).toBe(true);
    expect(existsSync(exportPath)).toBe(true);
    expect(exportPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
    expect(exportPath.startsWith(repoRoot)).toBe(false);

    const exportedReport = JSON.parse(readFileSync(exportPath, 'utf8')) as {
      readonly eventChain: { readonly valid: boolean; readonly count: number };
      readonly units: readonly { readonly status: string }[];
      readonly requirementMatrix: readonly { readonly proven: boolean }[];
    };
    expect(exportedReport.eventChain.valid).toBe(true);
    expect(exportedReport.eventChain.count).toBeGreaterThan(15);
    expect(exportedReport.units).toHaveLength(15);
    expect(exportedReport.units.every((u) => u.status === 'done')).toBe(true);
    expect(exportedReport.requirementMatrix).toHaveLength(16);
    expect(exportedReport.requirementMatrix.every((r) => r.proven)).toBe(true);

    // Close run -> IDLE / completed, Dock returns null (zero render), post-close flight report also valid
    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'All 15 pipeline modules implemented and 100% attested.' },
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(closeRes.isError).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({
      ok: true,
      runId,
      state: 'IDLE',
      outcome: 'completed',
    });

    const closedRun = store!.runInShortTx((tx) => tx.getRun(runId))!;
    expect(closedRun.state).toBe('IDLE');
    expect(closedRun.outcome).toBe('completed');
    expect(service.getActiveRunSummary(sessionId)).toBeNull();
    expect(buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();

    const postCloseExport = exportFlightReport({
      store: store!,
      runId,
      exportDir: join(dshHome, 'berrycode', 'exports'),
    });
    expect(postCloseExport.eventChainValid).toBe(true);
    const finalJson = JSON.parse(readFileSync(postCloseExport.jsonPath, 'utf8')) as {
      readonly run: { readonly state: string; readonly outcome: string };
      readonly eventChain: { readonly valid: boolean };
    };
    expect(finalJson.run.state).toBe('IDLE');
    expect(finalJson.run.outcome).toBe('completed');
    expect(finalJson.eventChain.valid).toBe(true);
  }, 45_000);

  it('recovers non-destructively from simulated SIGKILL crash + stale index.lock + dirty managed file while preserving human WIP, redacting secrets, and authorizing single-use /berry amend in < 2s', async () => {
    const ORIGINAL_APP = 'export const appVersion = "1.0.0";\n';
    const HUMAN_WIP = 'human draft notes: keep this untouched across crash recovery\n';
    const FAKE_SECRET = 'sk-secret1234567890abcdef';

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/app.ts': ORIGINAL_APP,
      'tests/app.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { existsSync } from 'node:fs';",
        '',
        "test('app file exists', () => {",
        "  assert.equal(existsSync('src/app.ts'), true);",
        '});',
        '',
      ].join('\n'),
    });

    // Create pre-run human WIP before T3 run starts
    writeFileSync(join(repoRoot, 'human-wip.txt'), HUMAN_WIP, 'utf8');
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();

    // Start T3 run and advance to EXECUTING with active unit u-1
    const initialHost = createMockE2EHost();
    apply(initialHost.ctx, { dshHome });
    const initialState = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-crash-recovery';
    const leadAgent: DshAgent = { id: 'lead-crash', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };

    const startReply = await initialHost.runCommand(
      'berry',
      'ultracode "Harden app service" --budget 10 --hours 2',
      { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
    );
    expect(startReply).toContain('Started T3 run');

    const initialStore = initialState.stores.get(repoRoot)!;
    const runId = initialStore.getActiveRun(repoRoot)!.runId;

    seedClosedClarification(initialStore, runId);
    expect(
      (
        await initialHost.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Harden src/app.ts' }],
            units: [
              {
                unitId: 'u-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Update app',
                reqIds: ['REQ-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/app.ts'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-app',
                reqIds: ['REQ-1'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/app.test.mjs'],
                lockedTestPaths: ['tests/app.test.mjs'],
              },
            ],
          },
          { sessionId, workspaceRoot: repoRoot, agent: leadAgent },
        )
      ).isError,
    ).toBe(false);
    expect((await initialHost.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, { sessionId, workspaceRoot: repoRoot, agent: leadAgent })).isError).toBe(false);

    // Pause run & simulate SIGKILL crash artifacts: dirty managed file + stale .git/index.lock + secret-bearing log + full host restart
    const pauseReply = await initialHost.runCommand('berry', 'pause', { sessionId, workspaceRoot: repoRoot, agent: leadAgent });
    expect(pauseReply).toContain('EXECUTING -> PAUSED');

    writeFileSync(join(repoRoot, 'src/app.ts'), 'export const appVersion = "PARTIAL_CRASH_WRITE";\n', 'utf8');
    const lockPath = join(repoRoot, '.git', 'index.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: 999999 }), 'utf8');
    const crashLogPath = join(dshHome, 'berrycode', 'logs', `${runId}.log`);
    writeRingLog(crashLogPath, `[FATAL] SIGKILL during u-1; leaked auth header api_key=${FAKE_SECRET}\n`);

    // Tear down initial host & retained memory to simulate fresh process after SIGKILL
    initialHost.dispose();
    resetRetainedPluginBucket();

    // Measure full recovery + /berry resume + /berry amend SLA (< 2,000ms, well under 10s)
    const recoveryStart = performance.now();

    const recoveryPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId,
      state: 'PAUSED',
      activeUnitId: 'u-1',
      managedPaths: ['src/app.ts'],
      preRunWipPaths: ['human-wip.txt'],
      logPath: crashLogPath,
      lastEventsSummary: [`SIGKILL interrupted u-1 with token ${FAKE_SECRET}`],
      isPidAlive: () => false,
    });

    // Boot fresh host instance against the same external dshHome SQLite DB
    const recoveredHost = createMockE2EHost();
    const recoveredService = apply(recoveredHost.ctx, { dshHome });
    const recoveredAgent: DshAgent = { id: 'lead-recovered', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };

    const resumeReply = await recoveredHost.runCommand('berry', 'resume', { sessionId, workspaceRoot: repoRoot, agent: recoveredAgent });
    const amendCmdReply = await recoveredHost.runCommand('berry', 'amend Add circuit breaker to app service', { sessionId, workspaceRoot: repoRoot, agent: recoveredAgent });
    const amendToolRes = await recoveredHost.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Harden app service + add circuit breaker',
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Add circuit breaker guard in src/app.ts' }],
        impactedUnitIds: ['u-1'],
      },
      { sessionId, workspaceRoot: repoRoot, agent: recoveredAgent },
    );

    const recoveryElapsedMs = performance.now() - recoveryStart;
    expect(recoveryElapsedMs).toBeLessThan(2_000);

    // Verify non-destructive crash snapshot, stale lock removal, managed restoration, intact human WIP, and unchanged HEAD
    expect(recoveryPlan.clearedLocks).toContain('.git/index.lock');
    expect(existsSync(lockPath)).toBe(false);
    expect(recoveryPlan.crashRef).toMatch(/^refs\/berrycode\/crash\//);
    const crashRefSha = execFileSync('git', ['rev-parse', '--verify', recoveryPlan.crashRef!], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(crashRefSha).toMatch(/^[0-9a-f]{40}$/);
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(headAfter).toBe(headBefore);

    expect(recoveryPlan.restoredPaths).toContain('src/app.ts');
    expect(readFileSync(join(repoRoot, 'src/app.ts'), 'utf8')).toBe(ORIGINAL_APP);
    expect(recoveryPlan.preservedWipPaths).toContain('human-wip.txt');
    expect(readFileSync(join(repoRoot, 'human-wip.txt'), 'utf8')).toBe(HUMAN_WIP);

    // Verify RecoveryBriefing secret redaction & <= 1,536 B ceiling
    const briefingJson = JSON.stringify(recoveryPlan.briefing);
    expect(Buffer.byteLength(briefingJson, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(briefingJson).not.toContain(FAKE_SECRET);
    expect(briefingJson).toContain('[REDACTED]');

    // Verify /berry resume + /berry amend + single-use berry_plan(action='amend') enforcement
    expect(resumeReply).toContain('PAUSED -> EXECUTING');
    expect(amendCmdReply).toContain("berry_plan(action='amend')");
    expect(amendToolRes.isError).toBe(false);
    expect(parseToolBody(amendToolRes)).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
    });

    const dockAfterAmend = buildDockViewModel(recoveredService.getActiveRunSummary(sessionId));
    expect(dockAfterAmend).not.toBeNull();
    expect(dockAfterAmend!.tone).toBe('scoping');
    expect(dockAfterAmend!.text).toContain('r2/');

    // Replaying berry_plan(action='amend') a second time without another /berry amend must be blocked
    const replayAmendRes = await recoveredHost.callBerryTool(
      'berry_plan',
      { action: 'amend', newObjective: 'Unauthorized second amend' },
      { sessionId, workspaceRoot: repoRoot, agent: recoveredAgent },
    );
    expect(replayAmendRes.isError).toBe(true);
    expect(parseToolBody(replayAmendRes)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
  });

  it('T2 groups its two blockers in one round and ignores skips, wrong sessions, and unlinked results', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({ 'src/app.ts': 'export const ok = true;\n' });
    const host = createMockE2EHost();
    host.ctx.tools!.register({ name: 'ask_user_question', execute: async () => ({ content: '{}' }) });
    apply(host.ctx, { dshHome });
    const sessionId = 'sess-t2-only';
    const agent: DshAgent = { id: 'lead-t2', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx = { sessionId, workspaceRoot: repoRoot, agent };
    const plan = (args: Record<string, unknown>) => host.callBerryTool('berry_plan', args, execCtx);
    expect(await host.runCommand('berry', 'start "Small T2 task"', execCtx)).toContain('Started T2 run');
    const runId = acquireRetainedState(pluginName).state.sessionToRun.get(sessionId)!.runId;
    const store = acquireRetainedState(pluginName).state.stores.get(repoRoot)!;
    const preflight = await plan({ action: 'preflight', evidence: ['src/app.ts:1'], blockingQuestions: [
      binaryQuestion('Q1', 'Enable retries?'), binaryQuestion('Q2', 'Expose retry counts?'),
    ] });
    expect(parseToolBody(preflight)).toMatchObject({ canAskUser: true });
    const round = pendingRound(preflight, ['Q1', 'Q2']);
    expect(round).toMatchObject({ roundsUsed: 1, questionsShown: 2 });
    expect((await host.dispatchAskUserTool(round.nativeRequest, execCtx)).isError).toBe(false);

    const deliver = nativeAsk(host, sessionId, 10, round.nativeRequest);
    deliver({ pending: true });
    deliver(selections(round, 'B', 'A'), { sessionId: 'another-session' });
    deliver(selections(round, 'B', 'A'), { sourceSeq: 9 });
    nativeAsk(host, sessionId, 20, round.nativeRequest)(selections(round, null, null));
    expect(pendingRound(await plan({ action: 'record_clarification' }), ['Q1', 'Q2'])).toEqual(round);
    expect(await plan({ action: 'lock_plan' })).toMatchObject({ isError: true });
    expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toEqual([]);

    nativeAsk(host, sessionId, 30, round.nativeRequest)(selections(round, 'B', null));
    const remaining = pendingRound(await plan({ action: 'record_clarification' }), ['Q2']);
    expect(remaining.roundId).toBe(round.roundId);
    expect(remaining).toMatchObject({ roundsUsed: 1, questionsShown: 2 });
    expect(await plan({ action: 'lock_plan' })).toMatchObject({ isError: true });
    expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toEqual([]);

    nativeAsk(host, sessionId, 40, remaining.nativeRequest)(selections(remaining, 'A'));
    const closed = await plan({ action: 'record_clarification' });
    expect(parseToolBody(closed)).toMatchObject({ ok: true, clarification: { status: 'closed', roundsUsed: 1, questionsShown: 2 } });
    expect(store.runInShortTx((tx) => tx.listRequirements(runId)).map(({ statement }) => statement).sort()).toEqual([
      'Enable retries? — No', 'Expose retry counts? — Yes',
    ]);
    expect(host.workflowStartSpy).not.toHaveBeenCalled();
  });

  it('T3 resumes the same issued batch from SQLite and groups only applicable follow-ups in the next round', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({ 'src/app.ts': 'export const ok = true;\n' });
    let host = createMockE2EHost();
    apply(host.ctx, { dshHome });
    const sessionId = 'sess-t3-timed';
    const agent: DshAgent = { id: 'lead-t3', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx = { sessionId, workspaceRoot: repoRoot, agent };
    const plan = (action: string) => host.callBerryTool('berry_plan', { action }, execCtx);
    expect(await host.runCommand('berry', 'ultracode "Configure export"', execCtx)).toContain('Started T3 run');
    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: 'pf-reader-' + i, toolName: 'read', payload: { callId: 'pf-read-' + i } });
      }
      return { id: 'wf-preflight-timed', agentsStarted: 4, result: Promise.resolve({
        codebaseSummary: 'Minimal repo', candidateRequirements: [], autoResolvedDecisions: [],
        blockingQuestions: [
          binaryQuestion('Q1', 'Enable export?'), binaryQuestion('Q2', 'Enable sharing?'),
          { ...binaryQuestion('Q3', 'Include details?'), dependsOn: { questionId: 'Q1', optionId: 'A' } },
          { ...binaryQuestion('Q4', 'Include timestamps?'), dependsOn: { questionId: 'Q1', optionId: 'A' } },
          { ...binaryQuestion('Q5', 'Update sharing settings?'), dependsOn: { questionId: 'Q2', optionId: 'A' } },
        ],
      }) };
    });
    const first = pendingRound(await plan('preflight'), ['Q1', 'Q2']);
    nativeAsk(host, sessionId, 10, first.nativeRequest)(selections(first, 'A', null));
    const remaining = pendingRound(await plan('record_clarification'), ['Q2']);
    expect(remaining.roundId).toBe(first.roundId);
    expect(await host.runCommand('berry', 'pause', execCtx)).toContain('SCOPING -> PAUSED');
    host.dispose();
    resetRetainedPluginBucket();
    host = createMockE2EHost();
    apply(host.ctx, { dshHome });
    expect(await host.runCommand('berry', 'resume', execCtx)).toContain('SCOPING');
    expect(pendingRound(await plan('preflight'), ['Q2'])).toEqual(remaining);
    expect(host.workflowStartSpy).not.toHaveBeenCalled();

    // Even a properly linked response for a real follow-up cannot be used before it is issued.
    const premature = { ...first.nativeRequest.questions[0]!, id: first.roundId + '_Q3', question: 'Include details?' };
    nativeAsk(host, sessionId, 20, { questions: [premature] })({
      answers: [{ id: premature.id, selected: [premature.options[0]!.label] }],
    });
    expect(pendingRound(await plan('record_clarification'), ['Q2'])).toEqual(remaining);
    nativeAsk(host, sessionId, 30, remaining.nativeRequest)(selections(remaining, 'B'));
    const second = pendingRound(await plan('record_clarification'), ['Q3', 'Q4']);
    expect(second.roundId).not.toBe(first.roundId);
    expect(second).toMatchObject({ roundsUsed: 2, questionsShown: 4 });

    nativeAsk(host, sessionId, 40, first.nativeRequest)(selections(first, 'B', 'A'));
    expect(pendingRound(await plan('record_clarification'), ['Q3', 'Q4'])).toEqual(second);
    expect(await plan('lock_plan')).toMatchObject({ isError: true });
    nativeAsk(host, sessionId, 50, second.nativeRequest)(selections(second, 'B', 'A'));
    const closed = await plan('record_clarification');
    expect(parseToolBody(closed)).toMatchObject({ ok: true, clarification: { status: 'closed', roundsUsed: 2, questionsShown: 4 } });
    const state = acquireRetainedState(pluginName).state;
    const runId = state.sessionToRun.get(sessionId)!.runId;
    expect(state.stores.get(repoRoot)!.runInShortTx((tx) => tx.listRequirements(runId)).map(({ statement }) => statement).sort()).toEqual([
      'Enable export? — Yes', 'Enable sharing? — No', 'Include details? — No', 'Include timestamps? — Yes',
    ]);
  });

  it('rejects an unapproved HAPI alias and resolves through an authenticated text reply instead', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({ 'src/app.ts': 'export const ok = true;\n' });
    const host = createMockE2EHost();
    host.ctx.tools!.register({ name: 'mcp__hapi__ask_user_question', execute: async () => ({ content: '{}' }) });
    apply(host.ctx, { dshHome });
    const sessionId = 'sess-hapi-only';
    const agent: DshAgent = { id: 'lead-hapi', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx = { sessionId, workspaceRoot: repoRoot, agent };
    expect(await host.runCommand('berry', 'start "Confirm compatibility"', execCtx)).toContain('Started T2 run');
    const preflight = await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['src/app.ts:1'], blockingQuestions: [binaryQuestion('Q1', 'Keep old API?')],
    }, execCtx);
    expect(parseToolBody(preflight)).toMatchObject({ canAskUser: false });
    const round = pendingRound(preflight, ['Q1']);
    expect((await host.dispatchAskUserTool(round.nativeRequest, execCtx, 'mcp__hapi__ask_user_question')).isError).toBe(true);
    nativeAsk(host, sessionId, 10, round.nativeRequest, 'mcp__hapi__ask_user_question')(selections(round, 'A'));
    expect(pendingRound(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx), ['Q1'])).toEqual(round);
    expect(round.textReplyExample).toBe('berry reply ' + round.roundId + ' Q1=A');
    await host.runPreStep({ agent, turn: 2, step: 1, messages: [{
      id: 'human-reply', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'berry reply ' + round.roundId + ' Q1=B' }],
    }] });
    const closed = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(parseToolBody(closed)).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const state = acquireRetainedState(pluginName).state;
    const runId = state.sessionToRun.get(sessionId)!.runId;
    expect(state.stores.get(repoRoot)!.runInShortTx((tx) => tx.listRequirements(runId))).toContainEqual(expect.objectContaining({
      kind: 'CLAR', statement: 'Keep old API? — No',
    }));
  });

  it('W110: a Web/desktop host (webApp service mounted) keeps T0 at zero Berry tools and never advertises berry_plan(action=start)', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({ 'src/app.ts': 'export const ok = true;\n' });
    // dsh-web-app provides the webApp service: user input goes through the slash-command channel.
    const webHost = createMockE2EHost({ webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:0/' } });
    apply(webHost.ctx, { dshHome });
    const sessionId = 'sess-web-t0';
    const agent: DshAgent = { id: 'lead-web', session: { id: sessionId }, sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    expect(webHost.visibleToolsFor(agent)).toEqual([]);

    const planDef = webHost.ctx.tools!.get!('berry_plan') as { readonly parameters: { readonly properties: { readonly action: { readonly enum: readonly string[] } } } };
    expect(planDef.parameters.properties.action.enum).not.toContain('start');
    // Direct invocation still fails closed rather than silently booting a run behind /berry's back.
    const direct = await webHost.callBerryTool('berry_plan', { action: 'start', objective: 'sneaky' }, { sessionId, workspaceRoot: repoRoot, agent });
    expect(direct.isError).toBe(true);
    webHost.dispose();

    // Same build on a command-less host (ACP/headless) exposes the bootstrap entry instead.
    const acpHost = createMockE2EHost();
    apply(acpHost.ctx, { dshHome });
    const acpAgent: DshAgent = { id: 'lead-acp', session: { id: 'sess-acp-t0' }, sessionId: 'sess-acp-t0', workspaceRoot: repoRoot, cwd: repoRoot };
    expect(acpHost.visibleToolsFor(acpAgent)).toEqual(['berry_plan']);
    acpHost.dispose();
  });
});
