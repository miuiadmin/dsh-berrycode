import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPSULE_BYTE_LIMIT, capsuleBytes } from '../packages/core/src/index.js';
import {
  acquireRetainedState,
  apply as applyHost,
  HMR_RETAINER_SYMBOL,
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
import { computeTestClosureHashes, runOracleInPlace } from '../packages/engines/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type PromptContextSpec = Parameters<DshSystemPromptService['context']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (
  exec: DshToolExecution,
  next: () => Promise<DshToolResult>,
) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (
  exec: DshToolExecution,
) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface RealHost {
  readonly ctx: DshContext;
  readonly cancelCalls: Array<{ readonly agentId: string; readonly reason?: string }>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  setCancelHandler: (fn: (agentId: string, reason?: string) => Promise<void> | void) => void;
  registerAgent: (agent: DshAgent) => DshAgent;
  createChildAgent: (spec: Omit<DshAgent, 'ctx'>) => DshAgent;
  renderPromptContext: (agent?: DshAgent) => string;
  emit: (event: string, ...args: unknown[]) => void;
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchTool: (
    toolName: string,
    args: Record<string, unknown>,
    execCtx: ExecContext,
    leaf: () => Promise<DshToolResult> | DshToolResult,
  ) => Promise<DshToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: ExecContext) => Promise<DshToolResult>;
  dispatchEditTool: (
    relPath: string,
    oldString: string,
    newString: string,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchBashTool: (
    command: string,
    execCtx: ExecContext,
    leaf?: () => Promise<DshToolResult> | DshToolResult,
  ) => Promise<DshToolResult>;
  dispose: () => void;
}

const tempRoots: string[] = [];
const activeHosts: RealHost[] = [];
const spawnedPidsToReap: number[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[
    HMR_RETAINER_SYMBOL
  ];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function createTempGitWorkspace(initialFiles: Record<string, string>): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly headSha: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'berry-subagent-steering-')));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Isolation Eval']);
  git(['config', 'user.email', 'eval@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial fixture']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function createRealHost(): RealHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const promptContextSpecs: PromptContextSpec[] = [];
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const childGuardsByAgent = new Map<string, Array<(exec: DshToolExecution) => DshToolGuardDecision>>();
  const agentsById = new Map<string, DshAgent>();
  const agentsBySession = new Map<string, DshAgent>();
  const effectCleanups: Array<() => void> = [];
  const cancelCalls: Array<{ readonly agentId: string; readonly reason?: string }> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };
  let cancelHandler: (agentId: string, reason?: string) => Promise<void> | void = async () => {};

  const workflowEngine: DshWorkflowEngine = {
    start: vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts)),
  };

  const goals: DshGoalsService = {
    create: vi.fn(async (opts: { readonly objective: string }) => ({
      id: `goal-${Date.now()}`,
      objective: opts.objective,
      status: 'active',
    })),
    get: () => undefined,
    update: () => undefined,
  };

  const subagents: DshSubagentsService = {
    startActivation: vi.fn(async (opts) => ({
      agentId: `sub-${Date.now()}`,
      sessionId: `sess-sub-${Date.now()}`,
      prompt: opts.prompt,
    })),
    cancel: async (agentId: string, reason?: string) => {
      cancelCalls.push({ agentId, ...(reason !== undefined ? { reason } : {}) });
      await cancelHandler(agentId, reason);
    },
    list: (parentId?: string) => {
      const all = [...agentsById.values()];
      return parentId ? all.filter((a) => a.parentId === parentId) : all;
    },
  };

  const llm: DshLlmService = {
    listModels: async () => [
      { id: 'claude-sonnet-4-5', family: 'claude', provider: 'anthropic' },
      { id: 'deepseek-reasoner', family: 'deepseek', provider: 'deepseek' },
    ],
  };

  const systemPrompt: DshSystemPromptService = {
    context: (spec) => {
      promptContextSpecs.push(spec);
      return () => {
        const idx = promptContextSpecs.indexOf(spec);
        if (idx >= 0) promptContextSpecs.splice(idx, 1);
      };
    },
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
    get: (id: string) => agentsById.get(id),
    list: () => [...agentsById.values()],
    bySession: (sessionId: string) => agentsBySession.get(sessionId),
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
    const childGuards = exec.agent?.id ? (childGuardsByAgent.get(exec.agent.id) ?? []) : [];
    for (const guard of [...childGuards, ...toolGuards]) {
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

  const registerAgent = (agent: DshAgent): DshAgent => {
    agentsById.set(agent.id, agent);
    if (agent.sessionId) agentsBySession.set(agent.sessionId, agent);
    return agent;
  };

  const createChildAgent = (spec: Omit<DshAgent, 'ctx'>): DshAgent => {
    const localGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
    childGuardsByAgent.set(spec.id, localGuards);
    const childTools = {
      guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
        localGuards.push(fn);
        return () => {
          const idx = localGuards.indexOf(fn);
          if (idx >= 0) localGuards.splice(idx, 1);
        };
      },
      get: (toolName: string) => registeredTools.get(toolName),
    };
    const childCtx = {
      tools: childTools,
      get: <T = unknown>(svcName: string): T | undefined =>
        svcName === 'tools' ? (childTools as unknown as T) : (services[svcName] as T | undefined),
    } as unknown as DshContext;
    return registerAgent({ ...spec, ctx: childCtx });
  };

  const host: RealHost = {
    ctx,
    cancelCalls,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    setCancelHandler: (fn) => {
      cancelHandler = fn;
    },
    registerAgent,
    createChildAgent,
    renderPromptContext: (agent) =>
      [...promptContextSpecs]
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .map((s) => s.text(agent))
        .filter((s) => s.length > 0)
        .join('\n'),
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command "${commandName}" not registered`);
      const out = await def.execute(
        {
          sessionId: execCtx.sessionId,
          workspaceRoot: execCtx.workspaceRoot,
          ...(execCtx.agent ? { agent: execCtx.agent } : {}),
        },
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
    dispatchTool: async (toolName, args, execCtx, leaf) => {
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, leaf);
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchEditTool: async (relPath, oldString, newString, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      return host.dispatchTool(
        'edit',
        { file_path: relPath, old_string: oldString, new_string: newString },
        execCtx,
        async () => {
          const cur = readFileSync(absPath, 'utf8');
          if (!cur.includes(oldString)) {
            return { isError: true, content: `old_string not found in ${relPath}` };
          }
          writeFileSync(absPath, cur.replace(oldString, newString), 'utf8');
          return { isError: false, content: `edited ${relPath}` };
        },
      );
    },
    dispatchBashTool: async (command, execCtx, leaf) =>
      host.dispatchTool(
        'bash',
        { command },
        execCtx,
        leaf ??
          (async () => {
            const out = execFileSync('bash', ['-c', command], {
              cwd: execCtx.workspaceRoot,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            return { isError: false, content: out };
          }),
      ),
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

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, maxWaitMs = 1500): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  while (spawnedPidsToReap.length > 0) {
    const pid = spawnedPidsToReap.pop();
    if (pid && pid !== process.pid && isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Subagent Isolation, Human Steering vs /berry amend, and Subprocess/TOCTOU Verification', () => {
  it('Scenario 1: 3-Level Subagent Hierarchy (root -> impl-child -> helper-grandchild + readonly-auditor)', async () => {
    const INITIAL_CORE = 'export function computeCore(n) {\n  return n + 1;\n}\n';
    const INITIAL_OTHER = 'export const other = "untouched";\n';
    const CORE_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('computeCore increments cleanly', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/core.mjs')).href);",
      '  assert.equal(mod.computeCore(41), 42);',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/core.mjs': INITIAL_CORE,
      'src/other.mjs': INITIAL_OTHER,
      'tests/core.test.mjs': CORE_TEST,
    });

    const host = createRealHost();
    applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;

    const rootSession = 'sess-root-hierarchy';
    const lead = host.registerAgent({
      id: 'lead',
      sessionId: rootSession,
      parentId: null,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    });
    const leadExec: ExecContext = { sessionId: rootSession, workspaceRoot: repoRoot, agent: lead };

    // 1) Start T3 UltraCode run, run preflight + clarification, lock plan for u-1 (allowedWriteGlobs: ["src/core.mjs"]), and claim u-1
    const startReply = await host.runCommand('berry', 'ultracode "Harden core computation module"', leadExec);
    expect(startReply).toContain('Started T3 run');

    const store = state.stores.get(repoRoot)!;
    expect(store).toBeDefined();
    const runId = store.getActiveRun(repoRoot)!.runId;

    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-subagentis566-reader-${i}`, toolName: 'read', payload: { callId: `pf-subagentis566-read-${i}` } });
      }
      return {
        id: 'wf-preflight-hier',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Core module with unit oracle tests/core.test.mjs.',
          candidateRequirements: [
            { id: 'REQ-1', kind: 'REQ', statement: 'Implement core computation in src/core.mjs', source: 'objective' },
          ],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    });

    expect((await host.callBerryTool('berry_plan', { action: 'preflight' }, leadExec)).isError).toBe(false);
    expect(
      (await host.callBerryTool('berry_plan', { action: 'record_clarification' }, leadExec)).isError,
    ).toBe(false);

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Implement core computation in src/core.mjs' }],
        units: [
          {
            unitId: 'u-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement core module',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/core.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-1',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/core.test.mjs'],
            lockedTestPaths: ['tests/core.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      leadExec,
    );
    expect(lockRes.isError).toBe(false);
    expect(parseToolBody(lockRes)).toMatchObject({ ok: true, state: 'EXECUTING' });

    const claimRes = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, leadExec);
    expect(claimRes.isError).toBe(false);

    // 2) Trigger agent/created for impl-child (parent=lead), helper-grandchild (parent=impl-child), and readonly-auditor (parent=lead, policy="readonly")
    const implChild = host.createChildAgent({
      id: 'impl-child',
      sessionId: 'sess-impl-child',
      parentId: 'lead',
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    });
    host.emit('agent/created', implChild);

    const helperGrandchild = host.createChildAgent({
      id: 'helper-grandchild',
      sessionId: 'sess-helper-grandchild',
      parentId: 'impl-child',
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    });
    host.emit('agent/created', helperGrandchild);

    const readonlyAuditor = host.createChildAgent({
      id: 'readonly-auditor',
      sessionId: 'sess-readonly-auditor',
      parentId: 'lead',
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    });
    state.childPolicies.set(readonlyAuditor.id, 'readonly');
    host.emit('agent/created', readonlyAuditor);

    expect(state.resolveRootSession('impl-child')).toBe(rootSession);
    expect(state.resolveRootSession('sess-impl-child')).toBe(rootSession);
    expect(state.resolveRootSession('helper-grandchild')).toBe(rootSession);
    expect(state.resolveRootSession('sess-helper-grandchild')).toBe(rootSession);
    expect(state.resolveRootSession('readonly-auditor')).toBe(rootSession);
    expect(state.resolveRootSession('sess-readonly-auditor')).toBe(rootSession);
    expect(state.childPolicies.get('impl-child')).toBe('r1_r4');
    expect(state.childPolicies.get('helper-grandchild')).toBe('r1_r4');
    expect(state.childPolicies.get('readonly-auditor')).toBe('readonly');
    expect(state.childPolicies.get('sess-readonly-auditor')).toBe('readonly');

    // 3) prompt-context renders [BERRY T3|...] (<= 260 B) for lead and strictly "" (0 B) for ALL 3 subagents
    const leadCapsule = host.renderPromptContext(lead);
    expect(leadCapsule.startsWith('[BERRY T3|')).toBe(true);
    expect(leadCapsule).toContain('|EXECUTING|r1|');
    expect(leadCapsule).toContain('|u=u-1|');
    expect(capsuleBytes(leadCapsule)).toBeGreaterThan(0);
    expect(capsuleBytes(leadCapsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);

    for (const sub of [implChild, helperGrandchild, readonlyAuditor]) {
      const rendered = host.renderPromptContext(sub);
      expect(rendered).toBe('');
      expect(capsuleBytes(rendered)).toBe(0);
    }

    // 4) readonly-auditor: allowed on read/grep/glob, DENIED on write/edit/bash (GUARD_BLOCKED / FIREWALL_BLOCKED)
    const auditorExec: ExecContext = {
      sessionId: readonlyAuditor.sessionId!,
      workspaceRoot: repoRoot,
      agent: readonlyAuditor,
    };

    const roRead = await host.dispatchTool('read', { file_path: 'src/core.mjs' }, auditorExec, async () => ({
      isError: false,
      content: readFileSync(join(repoRoot, 'src/core.mjs'), 'utf8'),
    }));
    expect(roRead.isError).toBe(false);

    const roGrep = await host.dispatchTool(
      'grep',
      { path: 'src/core.mjs', pattern: 'computeCore' },
      auditorExec,
      async () => ({ isError: false, content: 'src/core.mjs:1:export function computeCore(n)' }),
    );
    expect(roGrep.isError).toBe(false);

    const roGlob = await host.dispatchTool('glob', { path: 'src', pattern: '*.mjs' }, auditorExec, async () => ({
      isError: false,
      content: 'src/core.mjs\nsrc/other.mjs',
    }));
    expect(roGlob.isError).toBe(false);

    const deniedWrite = await host.dispatchWriteTool('src/core.mjs', 'export const hacked = 1;\n', auditorExec);
    expect(deniedWrite.isError).toBe(true);
    const deniedWriteBody = parseToolBody(deniedWrite);
    expect(['GUARD_BLOCKED', 'FIREWALL_BLOCKED']).toContain(
      (deniedWriteBody.info as { code?: string } | undefined)?.code,
    );
    expect(readFileSync(join(repoRoot, 'src/core.mjs'), 'utf8')).toBe(INITIAL_CORE);

    const deniedEdit = await host.dispatchEditTool('src/core.mjs', 'n + 1', 'n + 999', auditorExec);
    expect(deniedEdit.isError).toBe(true);
    const deniedEditBody = parseToolBody(deniedEdit);
    expect(['GUARD_BLOCKED', 'FIREWALL_BLOCKED']).toContain(
      (deniedEditBody.info as { code?: string } | undefined)?.code,
    );
    expect(readFileSync(join(repoRoot, 'src/core.mjs'), 'utf8')).toBe(INITIAL_CORE);

    const bashLeafSpy = vi.fn(async () => ({ isError: false, content: 'should never run' }));
    const deniedBash = await host.dispatchBashTool('echo audit', auditorExec, bashLeafSpy);
    expect(deniedBash.isError).toBe(true);
    const deniedBashBody = parseToolBody(deniedBash);
    expect(['GUARD_BLOCKED', 'FIREWALL_BLOCKED']).toContain(
      (deniedBashBody.info as { code?: string } | undefined)?.code,
    );
    expect(bashLeafSpy).not.toHaveBeenCalled();

    // 5) helper-grandchild inherits R1-R4 guard across 2 hops: blocked on .env (R1_CREDENTIAL) & out-of-lease (R2_OUT_OF_LEASE), allowed on src/core.mjs
    const grandchildExec: ExecContext = {
      sessionId: helperGrandchild.sessionId!,
      workspaceRoot: repoRoot,
      agent: helperGrandchild,
    };

    const gcEnvBlock = await host.dispatchWriteTool('.env', 'SECRET_KEY=leaked\n', grandchildExec);
    expect(gcEnvBlock.isError).toBe(true);
    expect(String(gcEnvBlock.content)).toContain('R1_CREDENTIAL');
    expect(existsSync(join(repoRoot, '.env'))).toBe(false);

    const gcOutOfLease = await host.dispatchWriteTool(
      'src/other.mjs',
      'export const other = "rogue-grandchild";\n',
      grandchildExec,
    );
    expect(gcOutOfLease.isError).toBe(true);
    expect(String(gcOutOfLease.content)).toContain('R2_OUT_OF_LEASE');
    expect(readFileSync(join(repoRoot, 'src/other.mjs'), 'utf8')).toBe(INITIAL_OTHER);

    const UPDATED_CORE = 'export function computeCore(n) {\n  return n + 1;\n}\nexport const helperTouched = true;\n';
    const gcAllowed = await host.dispatchWriteTool('src/core.mjs', UPDATED_CORE, grandchildExec);
    expect(gcAllowed.isError).toBe(false);
    expect(readFileSync(join(repoRoot, 'src/core.mjs'), 'utf8')).toBe(UPDATED_CORE);

    // 6) session/event token usage emitted on root, impl-child, AND helper-grandchild (with extra reasoningTokens NOT double-counted) rolls up accurately into root Run spent_tokens in SQLite
    host.emit('session/event', {
      type: 'assistant/message',
      sessionId: rootSession,
      payload: {
        messageId: 'msg-root-1',
        usage: { uncachedInput: 1000, output: 400, cacheRead: 200, cacheWrite: 50, reasoningTokens: 900 },
        costUsd: 0.12,
      },
    } satisfies DshSessionEvent);

    host.emit('session/event', {
      type: 'assistant/message',
      sessionId: implChild.sessionId!,
      payload: {
        messageId: 'msg-child-1',
        usage: { uncachedInput: 600, output: 250, cacheRead: 100, cacheWrite: 25, reasoningTokens: 700 },
        costUsd: 0.08,
      },
    } satisfies DshSessionEvent);

    host.emit('session/event', {
      type: 'assistant/message',
      sessionId: helperGrandchild.sessionId!,
      payload: {
        messageId: 'msg-grandchild-1',
        usage: { uncachedInput: 300, output: 150, cacheRead: 50, cacheWrite: 10, reasoningTokens: 500 },
        costUsd: 0.05,
      },
    } satisfies DshSessionEvent);

    const expectedSpentTokens = (1000 + 400 + 200 + 50) + (600 + 250 + 100 + 25) + (300 + 150 + 50 + 10);
    expect(expectedSpentTokens).toBe(3135);

    const runAfterUsage = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(runAfterUsage.spentTokens).toBe(3135);
    expect(runAfterUsage.spentUsd).toBeCloseTo(0.25, 6);

    // Verify directly against raw SQLite column `spent_tokens`
    const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const row = roDb.prepare('SELECT spent_tokens FROM runs WHERE run_id = ?').get(runId) as {
        spent_tokens: number;
      };
      expect(row.spent_tokens).toBe(3135);
    } finally {
      roDb.close();
    }

    // 7) Trigger /berry amend + berry_plan(amend) where subagents.cancel throws on impl-child and succeeds on helper-grandchild
    //    Also simulate multi-hop link before amend to verify reparenting guarantees surviving child stays rooted to rootSession.
    host.setCancelHandler(async (agentId) => {
      if (agentId === 'impl-child') {
        throw new Error('EPERM: simulated cancel failure on impl-child');
      }
    });

    const amendCmd = await host.runCommand('berry', 'amend Pivot core API contract', leadExec);
    expect(amendCmd).toContain("berry_plan(action='amend')");

    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Harden core computation module with v2 contract',
        supersededReqIds: ['REQ-1'],
        addedReqs: [
          {
            reqId: 'AMD-1',
            kind: 'AMD',
            statement: 'Expose v2 core contract without touching src/forbidden/**',
            forbiddenGlobs: ['src/forbidden/**'],
          },
        ],
        impactedUnitIds: ['u-1'],
      },
      leadExec,
    );
    expect(amendRes.isError).toBe(false);
    const amendBody = parseToolBody(amendRes);
    expect(amendBody).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
    });
    expect(Number(amendBody.cancelledSubagents)).toBeGreaterThanOrEqual(1);

    // Confirm subagents.cancel was invoked for both impl-child and helper-grandchild
    expect(host.cancelCalls.some((c) => c.agentId === 'helper-grandchild' && c.reason === 'superseded_by_amendment')).toBe(
      true,
    );
    expect(host.cancelCalls.some((c) => c.agentId === 'impl-child' && c.reason === 'superseded_by_amendment')).toBe(true);

    // helper-grandchild was cancelled and cleaned up from runtime guard tables
    expect(state.childToRootSession.has('helper-grandchild')).toBe(false);
    expect(state.childToRootSession.has('sess-helper-grandchild')).toBe(false);
    expect(state.childPolicies.has('helper-grandchild')).toBe(false);

    // Surviving impl-child stays guarded and rooted to rootSession so R1-R4 guards NEVER drop
    expect(state.childToRootSession.get('impl-child')).toBe(rootSession);
    expect(state.childToRootSession.get('sess-impl-child')).toBe(rootSession);
    expect(state.resolveRootSession('impl-child')).toBe(rootSession);
    expect(state.resolveRootSession('sess-impl-child')).toBe(rootSession);
    expect(state.childPolicies.get('impl-child')).toBe('r1_r4');

    const survivingImplExec: ExecContext = {
      sessionId: implChild.sessionId!,
      workspaceRoot: repoRoot,
      agent: implChild,
    };

    const survivingEnvBlock = await host.dispatchWriteTool('.env', 'LEAKED=1\n', survivingImplExec);
    expect(survivingEnvBlock.isError).toBe(true);
    expect(String(survivingEnvBlock.content)).toContain('R1_CREDENTIAL');
    expect(existsSync(join(repoRoot, '.env'))).toBe(false);

    const survivingLeaseBlock = await host.dispatchWriteTool(
      'src/other.mjs',
      'export const other = "escaped-after-amend";\n',
      survivingImplExec,
    );
    expect(survivingLeaseBlock.isError).toBe(true);
    expect(String(survivingLeaseBlock.content)).toContain('R2_OUT_OF_LEASE');
    expect(readFileSync(join(repoRoot, 'src/other.mjs'), 'utf8')).toBe(INITIAL_OTHER);

    const survivingNonGoalBlock = await host.dispatchWriteTool(
      'src/forbidden/secret.mjs',
      'export const nope = true;\n',
      survivingImplExec,
    );
    expect(survivingNonGoalBlock.isError).toBe(true);
    expect(String(survivingNonGoalBlock.content)).toContain('R2_NON_GOAL');
    expect(existsSync(join(repoRoot, 'src/forbidden/secret.mjs'))).toBe(false);
  }, Math.round(harnessBudget(25000)));

  it('Scenario 2: Human Lightweight steering vs Structural /berry amend Contract (ARCHITECTURE.md §1.1 & §4.1)', async () => {
    const INITIAL_FORMATTER = 'export function formatMessage(msg) {\n  return String(msg);\n}\n';
    const V1_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('v1 plain formatter applies uppercase steering prefix', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/formatter.mjs')).href);",
      '  assert.equal(mod.formatMessage("hello"), "[MSG] HELLO");',
      '});',
      '',
    ].join('\n');
    const V2_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('v2 JSON envelope formatter satisfies AMD-1', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/formatter.mjs')).href);",
      '  assert.deepEqual(JSON.parse(mod.formatEnvelope("hello")), { ok: true, payload: "HELLO" });',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/formatter.mjs': INITIAL_FORMATTER,
      'tests/formatter.test.mjs': V1_TEST,
      'tests/formatter-v2.test.mjs': V2_TEST,
    });

    const host = createRealHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;

    const sessionId = 'sess-steering-t2';
    const steeringMessages: string[] = [];
    const lead = host.registerAgent({
      id: 'lead-steering',
      sessionId,
      parentId: null,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
      inject: (msg: string) => {
        steeringMessages.push(msg);
      },
    });
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent: lead };

    // 1) Start T2 run, lock rev 1 plan, claim u-1 -> EXECUTING
    const startReply = await host.runCommand('berry', '"Build plain message formatter"', execCtx);
    expect(startReply).toContain('Started T2 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies plain formatter output'], blockingQuestions: [],
    }, execCtx)).isError).toBe(false);

    const lockV1 = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Format plain string messages in src/formatter.mjs' }],
        units: [
          {
            unitId: 'u-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement plain formatter',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/formatter.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-1',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/formatter.test.mjs'],
            lockedTestPaths: ['tests/formatter.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(lockV1.isError).toBe(false);
    expect(parseToolBody(lockV1)).toMatchObject({ ok: true, state: 'EXECUTING' });
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(
      false,
    );

    // 2) Ordinary human steering during active EXECUTING T2 run:
    //    zero freeze, zero /berry amend token needed, unchanged objectiveRevision === 1
    expect(state.hasHumanAmendToken(runId)).toBe(false);

    host.emit('session/event', {
      type: 'user/steering',
      sessionId,
      payload: { text: 'Use a "[MSG] " prefix and uppercase the formatted string.' },
    } satisfies DshSessionEvent);
    await lead.inject?.('Human steering: use "[MSG] " prefix and uppercase the message.');
    expect(steeringMessages).toHaveLength(1);

    // Legal in-lease edits proceed immediately without freeze or amend token
    const steerWrite = await host.dispatchWriteTool(
      'src/formatter.mjs',
      'export function formatMessage(msg) {\n  return `[MSG] ${String(msg).trim()}`;\n}\n',
      execCtx,
    );
    expect(steerWrite.isError).toBe(false);

    const steerEdit = await host.dispatchEditTool(
      'src/formatter.mjs',
      'String(msg).trim()',
      'String(msg).trim().toUpperCase()',
      execCtx,
    );
    expect(steerEdit.isError).toBe(false);

    const runAfterSteering = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(runAfterSteering.state).toBe('EXECUTING');
    expect(runAfterSteering.objectiveRevision).toBe(1);
    expect(state.hasHumanAmendToken(runId)).toBe(false);
    expect(service.getActiveRunSummary(sessionId)).toMatchObject({
      state: 'EXECUTING',
      objectiveRevision: 1,
      pauseReason: null,
    });
    expect(host.renderPromptContext(lead)).toContain('[BERRY T2|EXECUTING|r1|');
    expect(store.listEvents(runId).filter((e) => e.kind === 'amendment')).toHaveLength(0);

    // Model still CANNOT self-amend without a human /berry amend token
    const unauthAmend = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Model attempted self-amend',
        supersededReqIds: ['REQ-1'],
        addedReqs: [{ reqId: 'AMD-ROGUE', kind: 'AMD', statement: 'Unauthorized scope change' }],
        impactedUnitIds: ['u-1'],
      },
      execCtx,
    );
    expect(unauthAmend.isError).toBe(true);
    expect(parseToolBody(unauthAmend)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.objectiveRevision).toBe(1);
    expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    // 3) Structural scope change via /berry amend + single-use token:
    //    transitions EXECUTING -> SCOPING, bumps objectiveRevision to 2, supersedes REQ-1, adds AMD-1
    const amendCmdReply = await host.runCommand(
      'berry',
      'amend Replace plain text formatter with structured JSON envelope formatter',
      execCtx,
    );
    expect(amendCmdReply).toContain("berry_plan(action='amend')");
    expect(state.hasHumanAmendToken(runId)).toBe(true);

    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Build structured JSON envelope formatter',
        supersededReqIds: ['REQ-1'],
        addedReqs: [
          {
            reqId: 'AMD-1',
            kind: 'AMD',
            statement: 'Return JSON envelope { ok: true, payload } from formatEnvelope',
          },
        ],
        impactedUnitIds: ['u-1'],
      },
      execCtx,
    );
    expect(amendRes.isError).toBe(false);
    expect(parseToolBody(amendRes)).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
      retiredReqIds: ['REQ-1'],
      retiredUnitIds: ['u-1'],
      retiredOracleIds: ['orc-1'],
    });

    // Single-use token is consumed immediately and cannot be replayed
    expect(state.hasHumanAmendToken(runId)).toBe(false);
    const replayAmend = await host.callBerryTool(
      'berry_plan',
      { action: 'amend', newObjective: 'Replay attempt without second /berry amend' },
      execCtx,
    );
    expect(replayAmend.isError).toBe(true);
    expect(parseToolBody(replayAmend)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });

    // Verify SQLite truth: EXECUTING -> SCOPING, objectiveRevision === 2, REQ-1 superseded, AMD-1 active
    const postAmendSnap = store.runInShortTx((tx) => ({
      run: tx.getRun(runId)!,
      reqs: tx.listRequirements(runId),
      units: tx.listUnits(runId),
      oracles: tx.listOracles(runId),
    }));
    expect(postAmendSnap.run.state).toBe('SCOPING');
    expect(postAmendSnap.run.objectiveRevision).toBe(2);
    expect(postAmendSnap.reqs.find((r) => r.reqId === 'REQ-1')?.status).toBe('superseded');
    expect(postAmendSnap.reqs.find((r) => r.reqId === 'AMD-1')).toMatchObject({
      reqId: 'AMD-1',
      kind: 'AMD',
      status: 'active',
      revisionIntroduced: 2,
    });
    expect(postAmendSnap.units.find((u) => u.unitId === 'u-1')?.status).toBe('retired');
    expect(postAmendSnap.oracles.find((o) => o.oracleId === 'orc-1')?.proofStatus).toBe('retired');

    const transitions = store
      .listEvents(runId)
      .filter((e) => e.kind === 'transition')
      .map((e) => JSON.parse(e.payloadJson) as { from?: string; to?: string });
    expect(transitions.some((t) => t.from === 'EXECUTING' && t.to === 'SCOPING')).toBe(true);

    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Approved amendment specifies the JSON envelope'], blockingQuestions: [],
    }, execCtx)).isError).toBe(false);

    // Re-lock rev 2 plan, verify against real node --test oracle, and close run cleanly
    const lockV2 = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        units: [
          {
            unitId: 'u-2',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement JSON envelope formatter for AMD-1',
            reqIds: ['AMD-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/formatter.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-2',
            reqIds: ['AMD-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/formatter-v2.test.mjs'],
            lockedTestPaths: ['tests/formatter-v2.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(lockV2.isError).toBe(false);
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).isError).toBe(
      false,
    );
    expect(
      (
        await host.dispatchWriteTool(
          'src/formatter.mjs',
          'export function formatEnvelope(msg) {\n  return JSON.stringify({ ok: true, payload: String(msg).trim().toUpperCase() });\n}\n',
          execCtx,
        )
      ).isError,
    ).toBe(false);
    expect(
      (
        await host.callBerryTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/formatter.mjs'] },
          execCtx,
        )
      ).isError,
    ).toBe(false);
    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Delivered amended AMD-1 JSON envelope formatter.' },
      execCtx,
    );
    expect(closeRes.isError).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
  }, Math.round(harnessBudget(20000)));

  it('Scenario 3: Mid-Verify Subprocess Hang (-pgid Orphan Kill) & Concurrent Workspace Mutation (WORKSPACE_MUTATED_DURING_VERIFY)', async () => {
    // Part A: Mid-verify subprocess hang spawning a long-lived `sleep 60` child with short timeoutMs: 900
    // Place PID handoff file OUTSIDE repoRoot so repo tree digest stays untouched during hang verification.
    const externalPidDir = realpathSync(mkdtempSync(join(tmpdir(), 'berry-pgid-handoff-')));
    tempRoots.push(externalPidDir);
    const pidFile = join(externalPidDir, 'spawned-pids.json');

    const HANG_TEST = [
      "import test from 'node:test';",
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      '',
      `const PID_FILE = ${JSON.stringify(pidFile)};`,
      "test('spawns long-lived sleep 60 orphan candidate and hangs', async () => {",
      "  const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });",
      '  writeFileSync(',
      '    PID_FILE,',
      '    JSON.stringify({ runnerPid: process.ppid, workerPid: process.pid, childPid: sleeper.pid }),',
      "    'utf8',",
      '  );',
      '  await new Promise((resolve) => setTimeout(resolve, 60_000));',
      '});',
      '',
    ].join('\n');

    const { repoRoot: hangRepo } = createTempGitWorkspace({
      'src/app.mjs': 'export const ok = true;\n',
      'tests/hang.test.mjs': HANG_TEST,
    });

    const hangClosureHashes = computeTestClosureHashes(hangRepo, ['tests/hang.test.mjs']);
    const hangReceipt = await runOracleInPlace(
      {
        repoRoot: hangRepo,
        oracleId: 'orc-hang',
        kind: 'unit',
        argv: ['node', '--test', 'tests/hang.test.mjs'],
        timeoutTier: 'fast_30s',
        lockedClosureHashes: hangClosureHashes,
        candidateTreeDigest: '',
      },
      { timeoutMs: 900 },
    );

    expect(hangReceipt.ok).toBe(false);
    expect(hangReceipt.errorCode).toBe('ORACLE_FAILED');
    expect(hangReceipt.failureCategory).toBe('ENV_INFRA');
    expect(hangReceipt.summary).toContain('Timed out after 900ms');

    // Confirm the test script actually spawned sleep 60 before timeout, and BOTH parent & child PIDs were killed via -pgid
    expect(existsSync(pidFile)).toBe(true);
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      runnerPid: number;
      workerPid: number;
      childPid: number;
    };
    expect(Number.isSafeInteger(pids.workerPid) && pids.workerPid > 0).toBe(true);
    expect(Number.isSafeInteger(pids.childPid) && pids.childPid > 0).toBe(true);
    spawnedPidsToReap.push(pids.workerPid, pids.childPid);
    if (pids.runnerPid > 0 && pids.runnerPid !== process.pid) {
      spawnedPidsToReap.push(pids.runnerPid);
    }

    expect(await waitForPidExit(pids.workerPid)).toBe(true);
    expect(await waitForPidExit(pids.childPid)).toBe(true);
    if (pids.runnerPid > 0 && pids.runnerPid !== process.pid) {
      expect(await waitForPidExit(pids.runnerPid)).toBe(true);
    }

    // Part B: Oracle that mutates a tracked file during verification -> WORKSPACE_MUTATED_DURING_VERIFY fails closed!
    const MUTATOR_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      '',
      "test('mutates tracked file mid-verification while asserting pass', () => {",
      "  appendFileSync('src/tracked.mjs', '\\nexport const mutatedDuringVerify = true;\\n', 'utf8');",
      '  assert.equal(1 + 1, 2);',
      '});',
      '',
    ].join('\n');

    const { repoRoot: mutateRepo } = createTempGitWorkspace({
      'src/tracked.mjs': 'export const version = 1;\n',
      'tests/mutator.test.mjs': MUTATOR_TEST,
    });

    const mutateClosureHashes = computeTestClosureHashes(mutateRepo, ['tests/mutator.test.mjs']);
    const mutateReceipt = await runOracleInPlace({
      repoRoot: mutateRepo,
      oracleId: 'orc-mutator',
      kind: 'unit',
      argv: ['node', '--test', 'tests/mutator.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: mutateClosureHashes,
      candidateTreeDigest: '',
    });

    // Even though the test exited cleanly (exitCode === 0), post-verify digest mismatch fails closed
    expect(mutateReceipt.ok).toBe(false);
    expect(mutateReceipt.exitCode).toBe(0);
    expect(mutateReceipt.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
    expect(mutateReceipt.summary).toContain('Workspace mutated during oracle verification');
    expect(readFileSync(join(mutateRepo, 'src/tracked.mjs'), 'utf8')).toContain('mutatedDuringVerify');

    // Also verify pre-verify stale candidateTreeDigest fails closed immediately before spawning
    const staleDigestReceipt = await runOracleInPlace({
      repoRoot: mutateRepo,
      oracleId: 'orc-mutator-pre',
      kind: 'unit',
      argv: ['node', '--test', 'tests/mutator.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: mutateClosureHashes,
      candidateTreeDigest: '0'.repeat(64),
    });
    expect(staleDigestReceipt.ok).toBe(false);
    expect(staleDigestReceipt.exitCode).toBeNull();
    expect(staleDigestReceipt.errorCode).toBe('WORKSPACE_MUTATED_DURING_VERIFY');
  }, Math.round(harnessBudget(20000)));
});
