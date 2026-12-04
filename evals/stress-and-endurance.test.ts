import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyEventHashChain } from '../packages/core/src/index.js';
import {
  acquireRetainedState,
  apply as applyHost,
  HMR_RETAINER_SYMBOL,
  isHostAttestedWorkflowId,
  name as pluginName,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshGoalsService,
  type DshLlmService,
  type DshPreExecuteDecision,
  type DshSessionEvent,
  type DshSubagentsService,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolGuardDecision,
  type DshToolResult,
  type DshWorkflowEngine,
  type DshWorkflowRun,
  type HmrRetainedBucket,
} from '../packages/dsh-host/src/index.js';
import {
  resolveExternalDbPath,
  RunLockedError,
  type SqliteStateStore,
} from '../packages/engines/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface StressHost {
  readonly ctx: DshContext;
  readonly goalsCreateSpy: ReturnType<typeof vi.fn>;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  submitClarificationText: (execCtx: ExecContext, text: string) => Promise<void>;
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: ExecContext) => Promise<DshToolResult>;
  dispatchAskUserTool: (
    result: DshToolResult,
    execCtx: ExecContext,
    toolName?: 'ask_user_question' | 'mcp__hapi__ask_user_question',
  ) => Promise<DshToolResult>;
  runEffectCleanups: () => void;
  dispose: () => void;
}

const tempRoots: string[] = [];
const activeHosts: StressHost[] = [];
const spawnedChildren: ChildProcess[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function createTempGitWorkspace(
  initialFiles: Record<string, string>,
): { readonly root: string; readonly repoRoot: string; readonly dshHome: string; readonly headSha: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'berry-stress-')));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Stress Eval']);
  git(['config', 'user.email', 'stress@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial stress fixture']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function createStressHost(): StressHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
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

  const subagents: DshSubagentsService = {
    startActivation: async () => ({ agentId: 'sub-1', sessionId: 'sess-sub-1' }),
    cancel: async () => {},
    list: () => [],
  };

  const llm: DshLlmService = {
    listModels: async () => [
      { id: 'claude-sonnet-4-5', family: 'claude', provider: 'anthropic' },
      { id: 'deepseek-reasoner', family: 'deepseek', provider: 'deepseek' },
    ],
  };

  const systemPrompt: DshSystemPromptService = {
    context: () => () => {},
  };

  const commands: DshCommandsService = {
    register: (def) => {
      registeredCommands.set(def.name, def);
      return () => {
        registeredCommands.delete(def.name);
      };
    },
  };

  const tools = {
    register: (def: DshToolDefinition) => {
      registeredTools.set(def.name, def);
      return () => {
        registeredTools.delete(def.name);
      };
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
    appendPluginRecord: () => {},
  };

  const services: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
    goals,
    subagents,
    llm,
    workflowEngine,
    sessionProjections,
  };

  const ctx = {
    agents,
    tools,
    systemPrompt,
    commands,
    goals,
    subagents,
    llm,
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

  const dispatchPipeline = async (
    exec: DshToolExecution,
    leaf: () => Promise<DshToolResult> | DshToolResult,
  ): Promise<DshToolResult> => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const listener of [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[]) {
      const decision = await listener(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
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

  const runEffectCleanups = (): void => {
    while (effectCleanups.length > 0) effectCleanups.pop()?.();
  };

  const host: StressHost = {
    ctx,
    goalsCreateSpy,
    workflowStartSpy,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    submitClarificationText: async (execCtx: ExecContext, text: string) => {
      const messages = [{ id: 'human-clarification', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }];
      const payload = { agent: execCtx.agent, turn: 2, step: 1, messages };
      const handlers = [...(eventListeners.get('agent/pre-step') ?? [])];
      const next = async (): Promise<unknown> => {
        const handler = handlers.shift();
        return handler ? handler(payload, next) : { kind: 'enter', messages };
      };
      const decision = await next() as { kind: string; messages: readonly { source: { kind: string } }[] };
      expect(decision.kind).toBe('enter');
      expect(decision.messages[0]?.source.kind).toBe('dsh-berrycode');
    },
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command "${commandName}" not registered`);
      const out = await def.execute(
        { sessionId: execCtx.sessionId, workspaceRoot: execCtx.workspaceRoot, ...(execCtx.agent ? { agent: execCtx.agent } : {}) },
        args,
      );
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
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchAskUserTool: async (result, execCtx, toolName = 'ask_user_question') => {
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: {},
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, async () => result);
    },
    runEffectCleanups,
    dispose: runEffectCleanups,
  };

  activeHosts.push(host);
  return host;
}

function parseToolBody(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

function killChildAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    child.once('exit', () => resolveExit());
    try {
      child.kill('SIGKILL');
    } catch {
      resolveExit();
    }
  });
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child) await killChildAndWait(child);
  }
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

async function closeRevisedPreflight(host: StressHost, execCtx: ExecContext, workflowId: string): Promise<void> {
  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: workflowId + '-reader-' + i, toolName: 'read', payload: { callId: workflowId + '-read-' + i } });
    }
    return {
      id: workflowId,
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'The approved amendment resolves all behavior questions in this fixture',
        candidateRequirements: [], autoResolvedDecisions: [], blockingQuestions: [],
      }),
    };
  });
  const preflight = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
  expect(preflight.isError, String(preflight.content)).toBe(false);
  expect(parseToolBody(preflight)).toMatchObject({ workflowId, clarification: { status: 'record' } });
  const closed = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
  expect(closed.isError, String(closed.content)).toBe(false);
  expect(parseToolBody(closed)).toMatchObject({ clarification: { status: 'closed' } });
}

describe('Stress & Endurance End-to-End Scenarios', () => {
  it('Scenario 1: 25-Task, 3-Slice UltraCode Marathon with mid-run amend, A1 slice closeouts, W7-03 fallback remediation synthesis, P1-P4 closeout, and >= 50-event hash chain', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/app.mjs': 'export const marathonReady = true;\n',
      'tests/marathon.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { existsSync } from 'node:fs';",
        '',
        "test('marathon entrypoint exists', () => {",
        "  assert.equal(existsSync('src/app.mjs'), true);",
        '});',
        '',
      ].join('\n'),
    });

    const host = createStressHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-marathon-25';
    const agent: DshAgent = { id: 'lead-marathon', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1) Start /berry ultracode
    const startReply = await host.runCommand(
      'berry',
      'ultracode "Deliver 25-module 3-slice marathon platform" --budget 50 --hours 8',
      execCtx,
    );
    expect(startReply).toContain('Started T3 run');

    const store = state.stores.get(repoRoot)!;
    expect(store).toBeDefined();
    expect(store.dbPath).toBe(resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath);
    const runId = store.getActiveRun(repoRoot)!.runId;

    // 2) Preflight + ask_user_question capture + record_clarification
    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-stressande428-reader-${i}`, toolName: 'read', payload: { callId: `pf-stressande428-read-${i}` } });
      }
      return {
        id: 'wf-marathon-preflight',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Marathon repository with src/app.mjs and tests/marathon.test.mjs.',
          candidateRequirements: Array.from({ length: 25 }, (_, i) => ({
            id: `REQ-${i + 1}`,
            kind: 'REQ',
            statement: `Implement marathon module ${i + 1}`,
            source: 'objective',
          })),
          autoResolvedDecisions: [{ topic: 'Runner', decision: 'node --test', evidence: 'tests/marathon.test.mjs:1' }],
          blockingQuestions: [
            {
              id: 'Q1',
              header: 'Module Contract',
              question: 'Should every slice module export computeModN() returning its index?',
              multi_select: false,
              recommendedOptionId: 'A',
              options: [
                { id: 'A', label: 'Export computeModN() across S-1..S-3', description: 'Uniform numeric export contract' },
                { id: 'B', label: 'No', description: 'Custom export per module' },
              ],
            },
          ],
        }),
      };
    });

    const preflightRes = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
    expect(preflightRes.isError).toBe(false);
    expect(parseToolBody(preflightRes)).toMatchObject({ ok: true, workflowId: 'wf-marathon-preflight' });

    const { clarification: round } = parseToolBody(preflightRes) as { clarification: { roundId: string } };
    await host.dispatchAskUserTool({
      isError: false,
      content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['Export computeModN() across S-1..S-3'] }] }),
    }, execCtx);
    const pending = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(parseToolBody(pending)).toMatchObject({ clarification: { status: 'awaiting', roundId: round.roundId } });
    await host.submitClarificationText(execCtx, 'berry reply ' + round.roundId + ' Q1=A');
    const clarRes = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(clarRes.isError, String(clarRes.content)).toBe(false);
    const { clarification: closed } = parseToolBody(clarRes) as { clarification: { status: string; clarityReqIds: string[] } };
    expect(closed.status).toBe('closed');
    expect(closed.clarityReqIds).toHaveLength(1);
    const [marathonRequirement] = closed.clarityReqIds;
    expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toContainEqual(expect.objectContaining({
      reqId: marathonRequirement, statement: 'Should every slice module export computeModN() returning its index? — Export computeModN() across S-1..S-3',
    }));

    // 3) Lock Slice 1 (S-1, u-1..u-8, REQ-1..REQ-8) + sketch S-2 (REQ-9..REQ-16) + sketch S-3 (REQ-17..REQ-25)
    const allReqs = Array.from({ length: 25 }, (_, i) => ({
      reqId: `REQ-${i + 1}`,
      kind: 'REQ',
      statement: `Implement marathon module ${i + 1} in src/mod-${i + 1}.mjs`,
    }));
    const s1ReqIds = [marathonRequirement, ...Array.from({ length: 8 }, (_, i) => `REQ-${i + 1}`)];
    const s2ReqIds = Array.from({ length: 8 }, (_, i) => `REQ-${i + 9}`);
    const s3ReqIds = Array.from({ length: 9 }, (_, i) => `REQ-${i + 17}`);

    const slice1Tasks = Array.from({ length: 8 }, (_, i) => ({
      unitId: `u-${i + 1}`,
      parentId: 'S-1',
      kind: 'task',
      seq: i + 1,
      wave: 1,
      title: `Implement S-1 module ${i + 1}`,
      reqIds: i === 0 ? ['REQ-1', marathonRequirement] : [`REQ-${i + 1}`],
      dependsOn: i === 0 ? [] : [`u-${i}`],
      allowedWriteGlobs: [`src/mod-${i + 1}.mjs`],
    }));

    const lockS1Res = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: allReqs,
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            wave: 1,
            isSketch: false,
            title: 'Slice 1: Foundation modules 1..8',
            reqIds: s1ReqIds,
            dependsOn: [],
            allowedWriteGlobs: [],
          },
          ...slice1Tasks,
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            wave: 2,
            isSketch: true,
            title: 'Slice 2 Sketch: Core modules 9..16',
            reqIds: s2ReqIds,
            dependsOn: ['S-1'],
            allowedWriteGlobs: [],
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            wave: 3,
            isSketch: true,
            title: 'Slice 3 Sketch: Scale modules 17..25',
            reqIds: s3ReqIds,
            dependsOn: ['S-2'],
            allowedWriteGlobs: [],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-marathon',
            reqIds: [marathonRequirement, ...allReqs.map((r) => r.reqId)],
            kind: 'unit',
            argv: ['node', '--test', 'tests/marathon.test.mjs'],
            lockedTestPaths: ['tests/marathon.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(lockS1Res.isError).toBe(false);
    expect(parseToolBody(lockS1Res)).toMatchObject({ ok: true, state: 'EXECUTING' });

    const executeTask = async (unitId: string, modNum: number, extraLine = ''): Promise<Record<string, unknown>> => {
      const relPath = `src/mod-${modNum}.mjs`;
      const claimRes = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId }, execCtx);
      expect(claimRes.isError, String(claimRes.content)).toBe(false);

      const writeRes = await host.dispatchWriteTool(
        relPath,
        `export const MOD_NUM = ${modNum};\nexport function computeMod${modNum}() {\n  return ${modNum};\n}\n${extraLine}`,
        execCtx,
      );
      expect(writeRes.isError, String(writeRes.content)).toBe(false);

      const submitRes = await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId, changedPaths: [relPath] },
        execCtx,
      );
      expect(submitRes.isError, String(submitRes.content)).toBe(false);
      const body = parseToolBody(submitRes);
      expect(body).toMatchObject({ ok: true, unitId, unitStatus: 'done' });
      return body;
    };

    const buildValidAuditForActiveReqs = (): Array<{
      readonly reqId: string;
      readonly status: 'VERIFIED_100';
      readonly evidenceRef: string;
      readonly evidenceSymbol: string;
      readonly gap: string;
    }> => {
      const reqs = store.runInShortTx((tx) => tx.listRequirements(runId)).filter((r) => r.status === 'active');
      return reqs.map((r) => {
        const numMatch = /^REQ-(\d+)$/.exec(r.reqId);
        const modRel = numMatch
          ? `src/mod-${numMatch[1]}.mjs`
          : r.reqId === 'AMD-1'
            ? 'src/mod-10.mjs'
            : 'src/mod-1.mjs';
        const evidenceRef = existsSync(join(repoRoot, modRel)) ? `${modRel}:1` : 'src/app.mjs:1';
        const evidenceSymbol = evidenceRef === 'src/app.mjs:1' ? 'marathonReady' : 'MOD_NUM';
        return { reqId: r.reqId, status: 'VERIFIED_100' as const, evidenceRef, evidenceSymbol, gap: '' };
      });
    };

    const installCleanAssessWorkflow = (workflowId: string, verdict: 'REFINE_NEXT_SLICE' | 'CONTINUE' | 'READY_FOR_100PCT_CLOSEOUT'): void => {
      host.setWorkflowHandler(async () => {
        host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: `${workflowId}-1` } } satisfies DshSessionEvent);
        host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: `${workflowId}-2` } } satisfies DshSessionEvent);
        return {
          id: workflowId,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict,
            requirementAudit: buildValidAuditForActiveReqs(),
            evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
            planMandatedDefects: [],
            remediationTasks: [],
          }),
        };
      });
    };

    // 4) Execute u-1..u-8, verify S-1 enters verifying (A1 gate!)
    let lastS1Body: Record<string, unknown> = {};
    for (let i = 1; i <= 8; i += 1) {
      lastS1Body = await executeTask(`u-${i}`, i);
    }
    expect(lastS1Body.sliceCloseoutRequired).toBe('S-1');
    expect(lastS1Body.state).toBe('VERIFYING');
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-1')?.status).toBe('verifying');

    // Run A1 slice_closeout returning REFINE_NEXT_SLICE -> promotes S-1 to done & transitions VERIFYING -> SCOPING
    installCleanAssessWorkflow('wf-a1-slice-1', 'REFINE_NEXT_SLICE');
    const s1CloseoutRes = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx);
    expect(s1CloseoutRes.isError).toBe(false);
    expect(parseToolBody(s1CloseoutRes)).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REFINE_NEXT_SLICE',
      state: 'SCOPING',
    });
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-1')?.status).toBe('done');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('SCOPING');

    // 5) refine_sketch S-2 (u-9..u-16) + lock_plan
    const slice2Tasks = Array.from({ length: 8 }, (_, i) => {
      const n = i + 9;
      return {
        unitId: `u-${n}`,
        parentId: 'S-2',
        kind: 'task',
        seq: n,
        wave: 2,
        title: `Implement S-2 module ${n}`,
        reqIds: [`REQ-${n}`],
        dependsOn: [],
        allowedWriteGlobs: [`src/mod-${n}.mjs`],
      };
    });
    const refineS2Res = await host.callBerryTool(
      'berry_plan',
      { action: 'refine_sketch', sliceId: 'S-2', tasks: slice2Tasks },
      execCtx,
    );
    expect(refineS2Res.isError, String(refineS2Res.content)).toBe(false);
    expect(parseToolBody(refineS2Res)).toMatchObject({ ok: true, sliceId: 'S-2', tasksUpserted: 8 });

    const lockS2Res = await host.callBerryTool('berry_plan', { action: 'lock_plan', sliceId: 'S-2' }, execCtx);
    expect(lockS2Res.isError, String(lockS2Res.content)).toBe(false);
    expect(parseToolBody(lockS2Res)).toMatchObject({ ok: true, state: 'EXECUTING' });

    // 6) Mid-Slice-2: complete u-9, then run /berry amend + authorized berry_plan(amend) superseding REQ-10 and adding AMD-1
    await executeTask('u-9', 9);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    const amendCmdReply = await host.runCommand('berry', 'amend Supersede REQ-10 with AMD-1 enhanced module 10', execCtx);
    expect(amendCmdReply).toContain("berry_plan(action='amend')");

    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Deliver 25-module 3-slice marathon platform with AMD-1 replacing REQ-10',
        supersededReqIds: ['REQ-10'],
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Implement amended module 10 with enhanced contract' }],
        impactedUnitIds: ['u-10'],
      },
      execCtx,
    );
    expect(amendRes.isError, String(amendRes.content)).toBe(false);
    expect(parseToolBody(amendRes)).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
      retiredReqIds: ['REQ-10'],
      retiredUnitIds: ['u-10'],
    });

    const postAmendReqs = store.runInShortTx((tx) => tx.listRequirements(runId));
    expect(postAmendReqs.find((r) => r.reqId === 'REQ-10')?.status).toBe('superseded');
    expect(postAmendReqs.find((r) => r.reqId === 'AMD-1')?.status).toBe('active');

    await closeRevisedPreflight(host, execCtx, 'wf-marathon-revision-2');

    // Re-lock Slice 2 with replacement unit u-10-amd and oracle orc-amd-1 covering AMD-1
    const relockS2Res = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-2',
        units: [
          {
            unitId: 'u-10-amd',
            parentId: 'S-2',
            kind: 'task',
            seq: 10,
            wave: 2,
            title: 'Implement amended module 10 (AMD-1)',
            reqIds: ['AMD-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/mod-10.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-amd-1',
            reqIds: ['AMD-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/marathon.test.mjs'],
            lockedTestPaths: ['tests/marathon.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(relockS2Res.isError, String(relockS2Res.content)).toBe(false);
    expect(parseToolBody(relockS2Res)).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Complete remaining S-2 tasks (u-10-amd, u-11..u-16)
    await executeTask('u-10-amd', 10, 'export const AMENDED_CONTRACT = true;\n');
    let lastS2Body: Record<string, unknown> = {};
    for (let i = 11; i <= 16; i += 1) {
      lastS2Body = await executeTask(`u-${i}`, i);
    }
    expect(lastS2Body.sliceCloseoutRequired).toBe('S-2');
    expect(lastS2Body.state).toBe('VERIFYING');
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-2')?.status).toBe('verifying');

    // A1 slice_closeout for S-2 -> promotes S-2 to done & transitions VERIFYING -> SCOPING
    installCleanAssessWorkflow('wf-a1-slice-2', 'REFINE_NEXT_SLICE');
    const s2CloseoutRes = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx);
    expect(s2CloseoutRes.isError).toBe(false);
    expect(parseToolBody(s2CloseoutRes)).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'REFINE_NEXT_SLICE',
      state: 'SCOPING',
    });
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-2')?.status).toBe('done');

    // 7) refine_sketch S-3 (u-17..u-25) + lock_plan + execute u-17..u-25
    const slice3Tasks = Array.from({ length: 9 }, (_, i) => {
      const n = i + 17;
      return {
        unitId: `u-${n}`,
        parentId: 'S-3',
        kind: 'task',
        seq: n,
        wave: 3,
        title: `Implement S-3 module ${n}`,
        reqIds: [`REQ-${n}`],
        dependsOn: [],
        allowedWriteGlobs: [`src/mod-${n}.mjs`],
      };
    });
    const refineS3Res = await host.callBerryTool(
      'berry_plan',
      { action: 'refine_sketch', sliceId: 'S-3', tasks: slice3Tasks },
      execCtx,
    );
    expect(refineS3Res.isError, String(refineS3Res.content)).toBe(false);
    expect(parseToolBody(refineS3Res)).toMatchObject({ ok: true, sliceId: 'S-3', tasksUpserted: 9 });

    const lockS3Res = await host.callBerryTool('berry_plan', { action: 'lock_plan', sliceId: 'S-3' }, execCtx);
    expect(lockS3Res.isError, String(lockS3Res.content)).toBe(false);
    expect(parseToolBody(lockS3Res)).toMatchObject({ ok: true, state: 'EXECUTING' });

    let lastS3Body: Record<string, unknown> = {};
    for (let i = 17; i <= 25; i += 1) {
      lastS3Body = await executeTask(`u-${i}`, i);
    }
    expect(lastS3Body.sliceCloseoutRequired).toBe('S-3');
    expect(lastS3Body.state).toBe('VERIFYING');
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-3')?.status).toBe('verifying');

    // A1 slice_closeout for S-3 returning CONTINUE -> promotes S-3 to done, stays in VERIFYING
    installCleanAssessWorkflow('wf-a1-slice-3', 'CONTINUE');
    const s3CloseoutRes = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx);
    expect(s3CloseoutRes.isError).toBe(false);
    expect(parseToolBody(s3CloseoutRes)).toMatchObject({
      ok: true,
      checkpoint: 'slice_closeout',
      verdict: 'CONTINUE',
      state: 'VERIFYING',
    });
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-3')?.status).toBe('done');

    // 8) Trigger P3 REMEDIATION_REQUIRED with remediationTasks: [] (exercising W7-03 fallback synthesis!)
    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 'w703-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 'w703-2' } } satisfies DshSessionEvent);
      const partialAudit = buildValidAuditForActiveReqs().map((item) =>
        item.reqId === 'REQ-25'
          ? { reqId: 'REQ-25', status: 'PARTIAL' as const, evidenceRef: '', gap: 'Missing boundary guard in src/mod-25.mjs' }
          : item,
      );
      return {
        id: 'wf-p3-fallback-synth',
        agentsStarted: 2,
        result: Promise.resolve({
          // Model optimistically claims READY_FOR_100PCT_CLOSEOUT with empty remediationTasks; P3 overrides to REMEDIATION_REQUIRED
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: partialAudit,
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const p3RemRes = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(p3RemRes.isError).toBe(false);
    const p3RemBody = parseToolBody(p3RemRes);
    expect(p3RemBody).toMatchObject({
      ok: true,
      checkpoint: 'final_100pct',
      verdict: 'REMEDIATION_REQUIRED',
      state: 'EXECUTING',
    });
    expect(Array.isArray(p3RemBody.remediationTasks)).toBe(true);
    expect((p3RemBody.remediationTasks as unknown[]).length).toBe(1);

    // Verify synthesized rem-* unit persisted in SQLite & run transitioned VERIFYING -> EXECUTING
    const unitsAfterSynth = store.runInShortTx((tx) => tx.listUnits(runId));
    const remUnit = unitsAfterSynth.find((u) => u.unitId.startsWith('rem-'));
    expect(remUnit).toBeDefined();
    expect(remUnit!.status).toBe('pending');
    expect(remUnit!.reqIds).toContain('REQ-25');
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    // Complete synthesized rem-* unit -> transitions back to VERIFYING
    const remDoneBody = await executeTask(remUnit!.unitId, 25, 'export const BOUNDARY_GUARD = true;\n');
    expect(remDoneBody.state).toBe('VERIFYING');
    expect(store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === remUnit!.unitId)?.status).toBe('done');

    // 9) Pass P1-P4 final_100pct -> close (IDLE / completed)
    installCleanAssessWorkflow('wf-marathon-final-100pct', 'READY_FOR_100PCT_CLOSEOUT');
    const finalAssessRes = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(finalAssessRes.isError).toBe(false);
    expect(parseToolBody(finalAssessRes)).toMatchObject({
      ok: true,
      checkpoint: 'final_100pct',
      verdict: 'READY_FOR_100PCT_CLOSEOUT',
      workflowId: 'wf-marathon-final-100pct',
    });
    expect(isHostAttestedWorkflowId(state, runId, 'wf-marathon-final-100pct')).toBe(true);

    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: '25-task 3-slice UltraCode marathon completed with amendment and W7-03 remediation.' },
      execCtx,
    );
    expect(closeRes.isError, String(closeRes.content)).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({
      ok: true,
      runId,
      state: 'IDLE',
      outcome: 'completed',
    });
    expect(service.getActiveRunSummary(sessionId)).toBeNull();

    // 10) Verify full SQLite event hash chain (ok: true, >= 50 events)
    const events = store.listEvents(runId);
    expect(events.length).toBeGreaterThanOrEqual(50);
    const chainCheck = verifyEventHashChain(events);
    expect(chainCheck.ok).toBe(true);
  }, Math.round(harnessBudget(45000)));

  it('Scenario 2: Multi-Session Contention & Dead-PID Atomic Takeover', async () => {
    const { repoRoot, dshHome, headSha } = createTempGitWorkspace({
      'src/worker.mjs': 'export function runWorker() {\n  return "initial";\n}\n',
      'tests/worker.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { resolve } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        '',
        "test('worker returns ready status', async () => {",
        "  const url = pathToFileURL(resolve('src/worker.mjs')).href;",
        '  const { runWorker } = await import(url);',
        '  assert.equal(runWorker(), "ready");',
        '});',
        '',
      ].join('\n'),
    });

    const host = createStressHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;

    const sessionA = 'sess-contention-A';
    const sessionB = 'sess-contention-B';
    const agentA: DshAgent = { id: 'lead-A', sessionId: sessionA, workspaceRoot: repoRoot, cwd: repoRoot };
    const agentB: DshAgent = { id: 'lead-B', sessionId: sessionB, workspaceRoot: repoRoot, cwd: repoRoot };
    const execA: ExecContext = { sessionId: sessionA, workspaceRoot: repoRoot, agent: agentA };
    const execB: ExecContext = { sessionId: sessionB, workspaceRoot: repoRoot, agent: agentB };

    // Spawn a real child process to represent Session A's live OS PID
    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    spawnedChildren.push(liveChild);
    const sessionAPid = liveChild.pid!;
    expect(Number.isSafeInteger(sessionAPid) && sessionAPid > 0).toBe(true);

    // 1) Session A starts T2 run, binds its live PID, locks plan, and claims u-worker
    const startReply = await host.runCommand('berry', '"Implement multi-session worker"', execA);
    expect(startReply).toContain('Started T2 run');

    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Bind run lease to Session A's live child PID (through store tx so RAM sentinel stays valid)
    const leasedA = store.acquireRunLease(runId, sessionA, sessionAPid, 30 * 60_000);
    expect(leasedA.ownerSessionId).toBe(sessionA);
    expect(leasedA.ownerPid).toBe(sessionAPid);

    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies the worker readiness contract'], blockingQuestions: [],
    }, execA)).isError).toBe(false);

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Worker returns ready' }],
        units: [
          {
            unitId: 'u-worker',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Update worker output',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/worker.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-worker',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/worker.test.mjs'],
            lockedTestPaths: ['tests/worker.test.mjs'],
          },
        ],
      },
      execA,
    );
    expect(lockRes.isError).toBe(false);
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-worker' }, execA)).isError).toBe(false);

    // 2) While Session A PID is alive, Session B acquireRunLease / createRun / takeoverRunLease MUST throw RunLockedError
    let acquireErr: unknown;
    try {
      store.acquireRunLease(runId, sessionB, process.pid, 60_000, () => true);
    } catch (err) {
      acquireErr = err;
    }
    expect(acquireErr).toBeInstanceOf(RunLockedError);
    expect((acquireErr as RunLockedError).code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
    expect((acquireErr as RunLockedError).ownerSessionId).toBe(sessionA);
    expect((acquireErr as RunLockedError).ownerPid).toBe(sessionAPid);

    let createErr: unknown;
    try {
      store.createRun({
        runId: 'run-competing-B',
        workspaceRoot: repoRoot,
        ownerSessionId: sessionB,
        ownerPid: process.pid,
        leaseMs: 60_000,
        tier: 2,
        originalObjective: 'Competing session B run',
        baseCommitSha: headSha,
        isPidAlive: () => true,
      });
    } catch (err) {
      createErr = err;
    }
    expect(createErr).toBeInstanceOf(RunLockedError);
    expect((createErr as RunLockedError).code).toBe('RUN_LOCKED_BY_OTHER_SESSION');

    let prematureTakeoverErr: unknown;
    try {
      store.takeoverRunLease(runId, sessionB, process.pid, 60_000);
    } catch (err) {
      prematureTakeoverErr = err;
    }
    expect(prematureTakeoverErr).toBeInstanceOf(RunLockedError);
    expect((prematureTakeoverErr as RunLockedError).code).toBe('RUN_LOCKED_BY_OTHER_SESSION');

    // Competing /berry start from Session B is also blocked by RunLockedError
    const blockedStartB = await host.runCommand('berry', '"Competing session B run"', execB);
    expect(blockedStartB).toContain(`Workspace locked by session ${sessionA}`);

    // Meanwhile /berry status from Session B stays read-only safe and does not steal the lease
    const statusB = await host.runCommand('berry', 'status', execB);
    expect(statusB).toContain(`run=${runId}`);
    expect(statusB).toContain('state=EXECUTING');
    expect(statusB).toContain('sentinel=OK');
    expect(store.getActiveRun(repoRoot)?.ownerSessionId).toBe(sessionA);
    expect(state.sessionToRun.has(sessionB)).toBe(false);

    // 3) Simulate Session A PID death (SIGKILL + wait for OS reap)
    await killChildAndWait(liveChild);

    // Atomic takeover via store.takeoverRunLease succeeds once owner PID is dead
    const taken = store.takeoverRunLease(runId, sessionB, process.pid, 0);
    expect(taken.ownerSessionId).toBe(sessionB);
    expect(taken.ownerPid).toBe(process.pid);

    // Session B runs /berry resume to recover run, re-latch sessionB, and release sessionA
    const resumeReply = await host.runCommand('berry', 'resume', execB);
    expect(resumeReply).toContain(`Resumed run ${runId}`);
    expect(resumeReply).toContain('EXECUTING -> PAUSED -> EXECUTING');
    expect(state.sessionToRun.get(sessionB)?.runId).toBe(runId);
    expect(state.sessionToRun.has(sessionA)).toBe(false);
    expect(store.getActiveRun(repoRoot)?.ownerSessionId).toBe(sessionB);

    // 4) Session B completes u-worker and closes cleanly
    const writeRes = await host.dispatchWriteTool(
      'src/worker.mjs',
      'export function runWorker() {\n  return "ready";\n}\n',
      execB,
    );
    expect(writeRes.isError).toBe(false);

    const submitRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-worker', changedPaths: ['src/worker.mjs'] },
      execB,
    );
    expect(submitRes.isError, String(submitRes.content)).toBe(false);
    expect(parseToolBody(submitRes)).toMatchObject({ ok: true, unitId: 'u-worker', unitStatus: 'done', state: 'VERIFYING' });

    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Taken over after dead-PID crash and completed cleanly.' },
      execB,
    );
    expect(closeRes.isError, String(closeRes.content)).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({ ok: true, runId, state: 'IDLE', outcome: 'completed' });
    expect(service.getActiveRunSummary(sessionB)).toBeNull();
  }, Math.round(harnessBudget(20000)));

  it('Scenario 3: Live HMR replacement Mid-Run State Preservation vs removal Teardown', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/hmr.mjs': 'export function hmrReady() {\n  return false;\n}\n',
      'tests/hmr.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { resolve } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        '',
        "test('hmr target exports hmrReady returning true', async () => {",
        "  const url = pathToFileURL(resolve('src/hmr.mjs')).href;",
        '  const { hmrReady } = await import(url);',
        '  assert.equal(hmrReady(), true);',
        '});',
        '',
      ].join('\n'),
    });

    const host = createStressHost();
    applyHost(host.ctx, { dshHome });
    const bucketBefore = acquireRetainedState(pluginName);
    const stateBefore = bucketBefore.state;
    const sessionId = 'sess-hmr-live';
    const agent: DshAgent = { id: 'lead-hmr', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1) Start T3 run, complete preflight + ask_user_question + record_clarification + lock_plan
    expect(await host.runCommand('berry', 'ultracode "Verify HMR preservation and teardown" --budget 15 --hours 2', execCtx))
      .toContain('Started T3 run');
    const storeBefore: SqliteStateStore = stateBefore.stores.get(repoRoot)!;
    expect(storeBefore).toBeDefined();
    expect(storeBefore.assertIntegritySentinel().ok).toBe(true);
    const runId = storeBefore.getActiveRun(repoRoot)!.runId;

    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-stressande1097-reader-${i}`, toolName: 'read', payload: { callId: `pf-stressande1097-read-${i}` } });
      }
      return {
        id: 'wf-hmr-preflight',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'HMR test workspace',
          candidateRequirements: [{ id: 'REQ-1', kind: 'REQ', statement: 'Implement hmrReady()', source: 'objective' }],
          autoResolvedDecisions: [],
          blockingQuestions: [
            {
              id: 'Q1',
              header: 'HMR Behavior',
              question: 'Return boolean true from hmrReady()?',
              multi_select: false,
              recommendedOptionId: 'A',
              options: [{ id: 'A', label: 'Return boolean true', description: 'Expose a ready boolean' }, { id: 'B', label: 'Return a status object', description: 'Expose details instead of a boolean' }],
            },
          ],
        }),
      };
    });
    const preflight = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
    expect(preflight.isError, String(preflight.content)).toBe(false);
    const { clarification: round } = parseToolBody(preflight) as { clarification: { roundId: string } };
    await host.submitClarificationText(execCtx, 'berry reply ' + round.roundId + ' Q1=A');
    const clar = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(clar.isError, String(clar.content)).toBe(false);
    const { clarification: closed } = parseToolBody(clar) as { clarification: { status: string; clarityReqIds: string[] } };
    expect(closed.status).toBe('closed');
    expect(closed.clarityReqIds).toHaveLength(1);
    const [hmrRequirement] = closed.clarityReqIds;

    expect(
      (
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Implement hmrReady in src/hmr.mjs' }],
            units: [
              {
                unitId: 'u-hmr-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Implement hmrReady',
                reqIds: ['REQ-1', hmrRequirement],
                dependsOn: [],
                allowedWriteGlobs: ['src/hmr.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-hmr',
                reqIds: ['REQ-1', hmrRequirement],
                kind: 'unit',
                argv: ['node', '--test', 'tests/hmr.test.mjs'],
                lockedTestPaths: ['tests/hmr.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    // 2) Issue /berry amend token & populate reuseCatalogs, childPolicies, AbortController
    const amendCmdReply = await host.runCommand('berry', 'amend Add AMD-1 hot-reload resilience requirement', execCtx);
    expect(amendCmdReply).toContain("berry_plan(action='amend')");
    const issuedAmendToken = stateBefore.pendingHumanAmendTokens.get(runId);
    expect(issuedAmendToken).toBeDefined();

    const catalogSnapshot = '### Living Reuse Catalog\n- hmrReady(): src/hmr.mjs';
    stateBefore.reuseCatalogs.set(runId, catalogSnapshot);
    stateBefore.childPolicies.set('child-auditor-hmr', 'readonly');
    const abortCtrl = new AbortController();
    bucketBefore.abortControllers.set('hmr-active-wf', abortCtrl);

    const clarSnapshot = storeBefore.getClarificationCheckpoint(runId, 1);
    expect(JSON.parse(clarSnapshot!.payloadJson)).toMatchObject({ snapshot: { status: 'closed', revision: 1 } });

    // 3) Emit internal/plugin { uid: 42, reason: 'replacement' }, dispose old effects, and re-invoke apply(ctx, { dshHome })
    host.emit('internal/plugin', { uid: 42, reason: 'replacement' });
    host.runEffectCleanups();

    const serviceAfterHmr = applyHost(host.ctx, { dshHome });
    const bucketAfter = acquireRetainedState(pluginName);
    const stateAfter = bucketAfter.state;

    // Verify ALL retained maps & open RAM-sentinel SqliteStateStore survived intact
    expect(bucketAfter).toBe(bucketBefore);
    expect(stateAfter).toBe(stateBefore);
    expect(stateAfter.stores.get(repoRoot)).toBe(storeBefore);
    expect(storeBefore.assertIntegritySentinel()).toEqual({ ok: true });
    expect(stateAfter.sessionToRun.get(sessionId)?.runId).toBe(runId);
    expect(stateAfter.pendingHumanAmendTokens.get(runId)).toEqual(issuedAmendToken);
    expect(stateAfter.reuseCatalogs.get(runId)).toBe(catalogSnapshot);
    expect(stateAfter.stores.get(repoRoot)!.getClarificationCheckpoint(runId, 1)).toEqual(clarSnapshot);
    expect(stateAfter.childPolicies.get('child-auditor-hmr')).toBe('readonly');
    expect(abortCtrl.signal.aborted).toBe(false);
    expect(bucketAfter.abortControllers.get('hmr-active-wf')).toBe(abortCtrl);

    // 4) Single-use amend token STILL authorizes berry_plan(amend) cleanly after HMR replacement
    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Verify HMR preservation + AMD-1 hot-reload resilience',
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Preserve HMR state and expose hmrReady()' }],
        impactedUnitIds: ['u-hmr-1'],
      },
      execCtx,
    );
    expect(amendRes.isError, String(amendRes.content)).toBe(false);
    expect(parseToolBody(amendRes)).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
    });

    // Replaying amend without a fresh /berry amend is rejected (single-use preserved)
    const replayAmend = await host.callBerryTool(
      'berry_plan',
      { action: 'amend', newObjective: 'Unauthorized second amend after HMR' },
      execCtx,
    );
    expect(replayAmend.isError).toBe(true);
    expect(parseToolBody(replayAmend)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });

    await closeRevisedPreflight(host, execCtx, 'wf-hmr-revision-2');

    // Re-lock, complete unit, pass P1-P4 final_100pct, and close run cleanly
    expect(
      (
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            units: [
              {
                unitId: 'u-hmr-2',
                kind: 'task',
                seq: 2,
                wave: 1,
                title: 'Implement hmrReady with AMD-1',
                reqIds: ['REQ-1', hmrRequirement, 'AMD-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/hmr.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-hmr-v2',
                reqIds: ['REQ-1', hmrRequirement, 'AMD-1'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/hmr.test.mjs'],
                lockedTestPaths: ['tests/hmr.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-hmr-2' }, execCtx)).isError).toBe(false);
    expect(
      (await host.dispatchWriteTool('src/hmr.mjs', 'export function hmrReady() {\n  return true;\n}\n', execCtx)).isError,
    ).toBe(false);
    expect(
      (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-hmr-2', changedPaths: ['src/hmr.mjs'] }, execCtx))
        .isError,
    ).toBe(false);

    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-1', toolName: 'read', payload: { callId: 'hmr-f1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-2', toolName: 'grep', payload: { callId: 'hmr-f2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-hmr-final',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: hmrRequirement, status: 'VERIFIED_100', evidenceRef: 'src/hmr.mjs:1', evidenceSymbol: 'hmrReady', gap: '' },
            { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/hmr.mjs:1', evidenceSymbol: 'hmrReady', gap: '' },
            { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'src/hmr.mjs:2', evidenceSymbol: 'hmrReady', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    expect((await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx)).isError).toBe(false);

    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed cleanly after live HMR replacement.' },
      execCtx,
    );
    expect(closeRes.isError, String(closeRes.content)).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({ ok: true, runId, state: 'IDLE', outcome: 'completed' });
    expect(serviceAfterHmr.getActiveRunSummary(sessionId)).toBeNull();

    // 5) Emit internal/plugin { uid: null, reason: 'removal' } and verify full disposal/clearing of retained state
    expect(stateAfter.stores.size).toBe(1);
    expect(stateAfter.childPolicies.size).toBeGreaterThanOrEqual(1);
    expect(bucketAfter.abortControllers.size).toBe(1);

    host.emit('internal/plugin', { uid: null, reason: 'removal' });
    host.runEffectCleanups();

    expect(abortCtrl.signal.aborted).toBe(true);
    expect(bucketAfter.abortControllers.size).toBe(0);
    expect(stateAfter.stores.size).toBe(0);
    expect(() => storeBefore.getActiveRun(repoRoot)).toThrow();
    expect(stateAfter.sessionToRun.size).toBe(0);
    expect(stateAfter.childPolicies.size).toBe(0);
    expect(stateAfter.pendingHumanAmendTokens.size).toBe(0);
    expect(stateAfter.preflightReceipts.size).toBe(0);
    expect(stateAfter.clarificationAnswers.size).toBe(0);
    expect(stateAfter.pauseReasons.size).toBe(0);

    const globalMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
    expect(globalMap?.has(pluginName)).toBe(false);

    // Re-acquiring after removal creates a clean fresh bucket with empty maps
    const freshBucket = acquireRetainedState(pluginName);
    expect(freshBucket).not.toBe(bucketBefore);
    expect(freshBucket.state).not.toBe(stateBefore);
    expect(freshBucket.state.reuseCatalogs.size).toBe(0);
  }, Math.round(harnessBudget(20000)));

  it('Scenario 4: Full Debt Lifecycle (record_debt -> maxFileLoc Breach -> upgrade_due Blocks close -> Refactor Under Limit -> retire_debt -> close Succeeds)', async () => {
    const initialFiveLineSource = [
      'export function computeBig(value) {',
      '  const doubled = value * 2;',
      '  return doubled;',
      '}',
      'export const BIG_VERSION = 1;',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/big.mjs': initialFiveLineSource,
      'tests/big.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { resolve } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        '',
        "test('computeBig doubles input accurately', async () => {",
        "  const url = pathToFileURL(resolve('src/big.mjs')).href;",
        '  const { computeBig } = await import(url);',
        '  assert.equal(computeBig(21), 42);',
        '});',
        '',
      ].join('\n'),
    });

    const host = createStressHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-debt-lifecycle';
    const agent: DshAgent = { id: 'lead-debt', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1) Start T3 UltraCode run (required for berry_recall), preflight + clarify + lock_plan
    expect(await host.runCommand('berry', 'ultracode "Enforce maxFileLoc debt ceiling on src/big.mjs" --budget 10 --hours 2', execCtx))
      .toContain('Started T3 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-stressande1365-reader-${i}`, toolName: 'read', payload: { callId: `pf-stressande1365-read-${i}` } });
      }
      return {
        id: 'wf-debt-preflight',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Debt lifecycle workspace with src/big.mjs.',
          candidateRequirements: [{ id: 'REQ-1', kind: 'REQ', statement: 'Maintain computeBig under LOC debt ceiling', source: 'objective' }],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    });
    expect((await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)).isError).toBe(false);
    expect((await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx)).isError).toBe(false);

    expect(
      (
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Maintain computeBig cleanly under LOC ceiling' }],
            units: [
              {
                unitId: 'u-big',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Update src/big.mjs',
                reqIds: ['REQ-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/big.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-big',
                reqIds: ['REQ-1'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/big.test.mjs'],
                lockedTestPaths: ['tests/big.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-big' }, execCtx)).isError).toBe(false);

    // 2) Record debt on src/big.mjs with maxFileLoc: 10
    const recordDebtRes = await host.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'src/big.mjs',
        title: 'Keep src/big.mjs concise',
        summary: 'Refactor src/big.mjs if it ever exceeds 10 lines',
        ceiling: '10 LOC',
        maxFileLoc: 10,
        upgradePlan: 'Split helpers and keep src/big.mjs <= 10 lines',
      },
      execCtx,
    );
    expect(recordDebtRes.isError, String(recordDebtRes.content)).toBe(false);
    const debtBody = parseToolBody(recordDebtRes);
    const debtNoteId = String(debtBody.noteId);
    expect(debtBody.maxFileLoc).toBe(10);
    expect(store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === debtNoteId)?.status).toBe('active');

    // 3) Grow src/big.mjs to 20 lines, submit u-big, pass P1-P4 final_100pct
    const twentyLineSource = [
      'const STEP_ONE = 1;',
      'const STEP_TWO = 1;',
      'const STEP_THREE = 0;',
      'const STEP_FOUR = 0;',
      'const STEP_FIVE = 0;',
      'const STEP_SIX = 0;',
      'const STEP_SEVEN = 0;',
      'const STEP_EIGHT = 0;',
      'const STEP_NINE = 0;',
      'const STEP_TEN = 0;',
      'const STEP_ELEVEN = 0;',
      'const STEP_TWELVE = 0;',
      'const STEP_THIRTEEN = 0;',
      'const STEP_FOURTEEN = 0;',
      'const STEP_FIFTEEN = 0;',
      'export function computeBig(value) {',
      '  const factor = STEP_ONE + STEP_TWO + STEP_THREE + STEP_FOUR + STEP_FIVE + STEP_SIX + STEP_SEVEN + STEP_EIGHT + STEP_NINE + STEP_TEN + STEP_ELEVEN + STEP_TWELVE + STEP_THIRTEEN + STEP_FOURTEEN + STEP_FIFTEEN;',
      '  return value * factor;',
      '}',
      'export const BIG_VERSION = 2;',
      '',
    ].join('\n');
    expect(twentyLineSource.replace(/\n$/, '').split('\n').length).toBe(20);

    expect((await host.dispatchWriteTool('src/big.mjs', twentyLineSource, execCtx)).isError).toBe(false);
    expect(
      (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-big', changedPaths: ['src/big.mjs'] }, execCtx))
        .isError,
    ).toBe(false);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('VERIFYING');

    // evidenceSymbol must exist at src/big.mjs:1 in the version being assessed (STEP_ONE before refactor, computeBig after)
    const runFinalAssess = async (workflowId: string, evidenceSymbol: string): Promise<DshToolResult> => {
      host.setWorkflowHandler(async () => {
        host.emit('session/event', { type: 'tool/executed', agentId: 'aud-1', toolName: 'read', payload: { callId: `${workflowId}-1` } } satisfies DshSessionEvent);
        host.emit('session/event', { type: 'tool/executed', agentId: 'aud-2', toolName: 'grep', payload: { callId: `${workflowId}-2` } } satisfies DshSessionEvent);
        return {
          id: workflowId,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'READY_FOR_100PCT_CLOSEOUT',
            requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/big.mjs:1', evidenceSymbol, gap: '' }],
            evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
            planMandatedDefects: [],
            remediationTasks: [],
          }),
        };
      });
      return host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    };

    const assess1 = await runFinalAssess('wf-debt-final-1', 'STEP_ONE');
    expect(assess1.isError).toBe(false);
    expect(parseToolBody(assess1)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

    // 4) close MUST auto-upgrade debt note to upgrade_due and block with I5 (ledgerOk: false)
    const closeBlockedRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Attempt close while src/big.mjs is 20 LOC' },
      execCtx,
    );
    expect(closeBlockedRes.isError).toBe(true);
    const closeBlockedBody = parseToolBody(closeBlockedRes);
    expect(closeBlockedBody.code).toBe('GUARD_BLOCKED');
    expect(String(closeBlockedBody.detail)).toContain('I5 可持续性未通过');
    expect(store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === debtNoteId)?.status).toBe('upgrade_due');

    // 5) Attempting berry_recall(retire_debt) while still 20 lines MUST be rejected with GUARD_BLOCKED
    const retireBlockedRes = await host.callBerryTool(
      'berry_recall',
      { action: 'retire_debt', noteId: debtNoteId },
      execCtx,
    );
    expect(retireBlockedRes.isError).toBe(true);
    const retireBlockedBody = parseToolBody(retireBlockedRes);
    expect(retireBlockedBody.code).toBe('GUARD_BLOCKED');
    expect(String(retireBlockedBody.detail)).toContain('20 > 10');
    expect(store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === debtNoteId)?.status).toBe('upgrade_due');

    // 6) Refactor/shrink src/big.mjs to 5 lines. The run is VERIFYING here, where every workspace write is
    //    denied (plan §3.2 / V2-R04), so the refactor goes through the real remediation path:
    //    assess -> REMEDIATION_REQUIRED -> EXECUTING -> claim the rem-* unit -> refactor under its lease -> submit.
    const refactoredFiveLineSource = [
      'export function computeBig(value) {',
      '  return value * 2;',
      '}',
      'export const BIG_VERSION = 3;',
      'export const COMPACT = true;',
      '',
    ].join('\n');
    expect(refactoredFiveLineSource.replace(/\n$/, '').split('\n').length).toBe(5);
    expect(store.getActiveRun(repoRoot)?.state).toBe('VERIFYING');
    const verifyingWrite = await host.dispatchWriteTool('src/big.mjs', refactoredFiveLineSource, execCtx);
    expect(verifyingWrite.isError).toBe(true);
    expect(String(verifyingWrite.content)).toContain('R2_OUT_OF_LEASE');

    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-1', toolName: 'read', payload: { callId: 'wf-debt-rem-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-2', toolName: 'grep', payload: { callId: 'wf-debt-rem-2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-debt-remediate',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REMEDIATION_REQUIRED',
          requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/big.mjs:1', gap: 'src/big.mjs is 20 LOC, over the 10 LOC debt ceiling' }],
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [{ title: 'Shrink src/big.mjs under the 10 LOC ceiling', reason: 'upgrade_due debt', reqIds: ['REQ-1'], priority: 'P0' }],
        }),
      };
    });
    const remAssess = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(remAssess.isError, String(remAssess.content)).toBe(false);
    expect(parseToolBody(remAssess)).toMatchObject({ ok: true, verdict: 'REMEDIATION_REQUIRED', state: 'EXECUTING' });
    const refactorUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId.startsWith('rem-') && u.status === 'pending');
    expect(refactorUnit).toBeDefined();
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: refactorUnit!.unitId }, execCtx)).isError).toBe(false);
    expect((await host.dispatchWriteTool('src/big.mjs', refactoredFiveLineSource, execCtx)).isError).toBe(false);

    // 7) berry_recall(retire_debt) now succeeds with status: "retired"
    const retireOkRes = await host.callBerryTool(
      'berry_recall',
      { action: 'retire_debt', noteId: debtNoteId },
      execCtx,
    );
    expect(retireOkRes.isError, String(retireOkRes.content)).toBe(false);
    expect(parseToolBody(retireOkRes)).toMatchObject({
      ok: true,
      action: 'retire_debt',
      noteId: debtNoteId,
      status: 'retired',
      scopePath: 'src/big.mjs',
    });
    expect(store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === debtNoteId)?.status).toBe('retired');

    expect(
      (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: refactorUnit!.unitId, changedPaths: ['src/big.mjs'] }, execCtx))
        .isError,
    ).toBe(false);

    // Re-verify if refactoring src/big.mjs rippled orc-big stale, then re-attest at the new workspaceTreeEpoch
    const staleAfterRefactor = store
      .runInShortTx((tx) => tx.listOracles(runId))
      .some((o) => o.proofStatus !== 'proven');
    if (staleAfterRefactor) {
      const rippleAssess = await runFinalAssess('wf-debt-ripple-remediate', 'computeBig');
      expect(rippleAssess.isError).toBe(false);
      expect(parseToolBody(rippleAssess)).toMatchObject({ ok: true, verdict: 'REMEDIATION_REQUIRED', state: 'EXECUTING' });
      const remUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId.startsWith('rem-') && u.status === 'pending');
      expect(remUnit).toBeDefined();
      expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: remUnit!.unitId }, execCtx)).isError).toBe(false);
      expect(
        (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: remUnit!.unitId, changedPaths: ['src/big.mjs'] }, execCtx))
          .isError,
      ).toBe(false);
    }

    const assess2 = await runFinalAssess('wf-debt-final-2', 'computeBig');
    expect(assess2.isError).toBe(false);
    expect(parseToolBody(assess2)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

    // 8) close now succeeds (IDLE / completed)
    const closeOkRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Refactored src/big.mjs to 5 LOC, retired debt, and closed cleanly.' },
      execCtx,
    );
    expect(closeOkRes.isError, String(closeOkRes.content)).toBe(false);
    expect(parseToolBody(closeOkRes)).toMatchObject({
      ok: true,
      runId,
      state: 'IDLE',
      outcome: 'completed',
    });
    expect(service.getActiveRunSummary(sessionId)).toBeNull();
  }, Math.round(harnessBudget(20000)));
});
