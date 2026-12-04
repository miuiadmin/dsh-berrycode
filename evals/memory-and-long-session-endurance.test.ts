import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPSULE_BYTE_LIMIT,
  GENESIS_HASH,
  capsuleBytes,
  verifyEventHashChain,
} from '../packages/core/src/index.js';
import {
  acquireRetainedState,
  apply as applyHost,
  attachSessionEventMeter,
  HMR_RETAINER_SYMBOL,
  name as pluginName,
  type BerrycodeRuntimeState,
  type BerrycodeServiceImpl,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshGoalsService,
  type DshLlmService,
  type DshPluginConfig,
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
import { resolveExternalDbPath } from '../packages/engines/src/index.js';

// ============================================================================
// Harness Types & Utilities
// ============================================================================

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (
  exec: DshToolExecution,
  next: () => Promise<DshToolResult>,
) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (
  exec: DshToolExecution,
  next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>,
) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface PromptContextEntry {
  readonly name: string;
  readonly order?: number;
  readonly interpolate?: boolean;
  readonly text: (agent?: DshAgent) => string;
}

interface ProjectionEntry {
  readonly id: string;
  readonly name?: string;
  readonly project: (session: unknown) => unknown;
}

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: DshAgent;
}

interface MountedScope {
  readonly ctx: DshContext;
  readonly service: BerrycodeServiceImpl;
  readonly dispose: () => void;
}

interface CordisEnduranceHost {
  readonly eventListeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  readonly registeredTools: Map<string, { readonly def: DshToolDefinition; readonly when?: (agent?: DshAgent) => boolean }>;
  readonly registeredCommands: Map<string, CommandDef>;
  readonly toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision>;
  readonly promptContexts: PromptContextEntry[];
  readonly registeredProjections: Map<string, ProjectionEntry>;
  readonly agentsMap: Map<string, DshAgent>;
  readonly subagentStartSpy: ReturnType<typeof vi.fn>;
  readonly subagentCancelSpy: ReturnType<typeof vi.fn>;
  registerAgent: (agent: DshAgent) => void;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  mount: (config?: DshPluginConfig) => BerrycodeServiceImpl;
  hmrReplace: (config?: DshPluginConfig) => {
    readonly unloadedEventListeners: number;
    readonly unloadedTools: number;
    readonly unloadedCommands: number;
    readonly unloadedGuards: number;
    readonly unloadedPromptContexts: number;
    readonly service: BerrycodeServiceImpl;
  };
  hmrRemove: () => void;
  getActiveCtx: () => DshContext;
  getActiveService: () => BerrycodeServiceImpl;
  snapshotListenerCounts: () => Record<string, number>;
  totalListenerCount: () => number;
  emit: (event: string, ...args: unknown[]) => void;
  submitClarificationText: (execCtx: ExecContext, text: string) => Promise<void>;
  emitAsync: (event: string, ...args: unknown[]) => Promise<void>;
  visibleToolsFor: (agent: DshAgent) => string[];
  renderPromptCapsule: (agent: DshAgent) => string;
  runCommand: (commandName: 'berry' | 'ultracode', args: string, execCtx: ExecContext) => Promise<{ readonly ok: boolean; readonly text: string }>;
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
  dispatchAskUserTool: (result: DshToolResult, execCtx: ExecContext) => Promise<DshToolResult>;
}

const tempDirs: string[] = [];
const activeHosts: CordisEnduranceHost[] = [];

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitWorkspace(files: Record<string, string>): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'berry-endurance-zero-leak-'));
  tempDirs.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Endurance Suite']);
  gitSync(repoRoot, ['config', 'user.email', 'endurance@berry.local']);

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: initial endurance fixture']);
  return { root, repoRoot, dshHome };
}

function listTreeFiles(dirRoot: string, excludeNames: ReadonlySet<string> = new Set()): string[] {
  if (!existsSync(dirRoot)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (excludeNames.has(entry)) continue;
      const abs = join(dir, entry);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else out.push(relative(dirRoot, abs).replace(/\\/g, '/'));
    }
  };
  walk(dirRoot);
  return out.sort();
}

function parseToolJson(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(String(res.content)) as Record<string, unknown>;
}

/** Creates a Cordis-faithful plugin host supporting repeated HMR replacement & final removal on one shared event bus. */
function createCordisEnduranceHost(): CordisEnduranceHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, { readonly def: DshToolDefinition; readonly when?: (agent?: DshAgent) => boolean }>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const promptContexts: PromptContextEntry[] = [];
  const registeredProjections = new Map<string, ProjectionEntry>();
  const agentsMap = new Map<string, DshAgent>();
  const providedServices = new Map<string, unknown>();
  const registryCallbacks = new Set<unknown>();

  let activeScope: MountedScope | null = null;
  let tokenSeq = 0;
  let subagentSeq = 0;
  let fiberUidSeq = 500;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };
  const workflowEngine: DshWorkflowEngine = {
    start: (opts) => workflowHandler(opts),
  };

  const goals: DshGoalsService = {
    create: async (opts) => ({ id: `goal-${Date.now()}`, revision: 1, objective: opts.objective, status: 'active' }),
    get: () => undefined,
    update: () => undefined,
  };

  const subagentStartSpy = vi.fn(async (opts: Record<string, unknown>) => {
    const id = `r2-sub-${++subagentSeq}`;
    const sessionId = `sess-r2-sub-${subagentSeq}`;
    const parent = opts.parent as DshAgent | undefined;
    const child: DshAgent = {
      id,
      sessionId,
      parentId: parent?.id ?? null,
      ...(parent?.workspaceRoot ? { workspaceRoot: parent.workspaceRoot } : {}),
      ...(parent?.cwd ? { cwd: parent.cwd } : {}),
    };
    agentsMap.set(id, child);
    return { agentId: id, sessionId, agent: child };
  });
  const subagentCancelSpy = vi.fn(async () => {});
  const subagents: DshSubagentsService = {
    startActivation: subagentStartSpy,
    cancel: subagentCancelSpy,
    list: () => [...agentsMap.values()],
  };

  const llm: DshLlmService = {
    listModels: async () => [
      { id: 'claude-sonnet-4-5', family: 'claude', provider: 'anthropic' },
      { id: 'deepseek-reasoner', family: 'deepseek', provider: 'deepseek' },
    ],
  };

  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
  };

  const emitAsync = async (event: string, ...args: unknown[]): Promise<void> => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      await listener(...args);
    }
  };

  const snapshotListenerCounts = (): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const [ev, list] of [...eventListeners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (list.length > 0) counts[ev] = list.length;
    }
    return counts;
  };

  const totalListenerCount = (): number => {
    let total = 0;
    for (const list of eventListeners.values()) total += list.length;
    return total;
  };

  /** Creates a Cordis-scoped plugin context whose listeners/registrations cleanly unwind when the plugin fork unloads. */
  const createScopedCtx = (): { readonly ctx: DshContext; readonly disposeScope: () => void } => {
    const scopeEffects: Array<() => void> = [];
    const scopeDisposers: Array<() => void> = [];
    const track = (d: (() => void) | void): (() => void) => {
      if (typeof d !== 'function') return () => {};
      let disposed = false;
      const once = (): void => {
        if (disposed) return;
        disposed = true;
        d();
      };
      scopeDisposers.push(once);
      return once;
    };

    const agents = {
      get: (id: string) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      bySession: (sid: string) => [...agentsMap.values()].find((a) => a.sessionId === sid),
    };

    const tools = {
      register: (def: DshToolDefinition, options?: { readonly when?: (agent?: DshAgent) => boolean }) => {
        const entry = { def, ...(options?.when ? { when: options.when } : {}) };
        registeredTools.set(def.name, entry);
        return track(() => {
          if (registeredTools.get(def.name) === entry) registeredTools.delete(def.name);
        });
      },
      guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
        toolGuards.push(fn);
        return track(() => {
          const idx = toolGuards.indexOf(fn);
          if (idx >= 0) toolGuards.splice(idx, 1);
        });
      },
      get: (toolName: string) => registeredTools.get(toolName)?.def,
    };

    const commands: DshCommandsService = {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return track(() => {
          if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
        });
      },
    };

    const systemPrompt: DshSystemPromptService = {
      context: (spec) => {
        promptContexts.push(spec);
        return track(() => {
          const idx = promptContexts.indexOf(spec);
          if (idx >= 0) promptContexts.splice(idx, 1);
        });
      },
    };

    const sessionProjections = {
      register: (spec: ProjectionEntry) => {
        registeredProjections.set(spec.id, spec);
        return track(() => {
          if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
        });
      },
      appendPluginRecord: () => {},
    };

    const services: Record<string, unknown> = {
      agents,
      tools,
      commands,
      systemPrompt,
      sessionProjections,
      goals,
      subagents,
      llm,
      workflowEngine,
    };

    const ctx = {
      ...services,
      registry: {
        has: (cb: unknown) => registryCallbacks.has(cb),
      },
      get: <T = unknown>(svcName: string): T | undefined =>
        (services[svcName] ?? providedServices.get(svcName)) as T | undefined,
      provide: (svcName: string, value?: unknown) => {
        providedServices.set(svcName, value);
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
        return track(() => {
          const cur = eventListeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        });
      },
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') scopeEffects.push(cleanup);
        return () => {
          if (typeof cleanup === 'function') {
            const idx = scopeEffects.indexOf(cleanup);
            if (idx >= 0) scopeEffects.splice(idx, 1);
            cleanup();
          }
        };
      },
      plugin: () => undefined,
    } as unknown as DshContext;

    const disposeScope = (): void => {
      while (scopeEffects.length > 0) scopeEffects.pop()?.();
      while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
    };

    return { ctx, disposeScope };
  };

  const mount = (config: DshPluginConfig = {}): BerrycodeServiceImpl => {
    const { ctx, disposeScope } = createScopedCtx();
    registryCallbacks.add(applyHost);
    const service = applyHost(ctx, config);
    activeScope = {
      ctx,
      service,
      dispose: () => {
        registryCallbacks.delete(applyHost);
        disposeScope();
      },
    };
    return service;
  };

  const hmrReplace = (config: DshPluginConfig = {}) => {
    if (!activeScope) throw new Error('No active plugin mounted for HMR replacement');
    const prev = activeScope;
    emit('internal/plugin', {
      uid: ++fiberUidSeq,
      callback: applyHost,
      runtime: { callback: applyHost },
      reason: 'replacement',
    });
    prev.dispose();
    activeScope = null;

    const unloadedEventListeners = totalListenerCount();
    const unloadedTools = registeredTools.size;
    const unloadedCommands = registeredCommands.size;
    const unloadedGuards = toolGuards.length;
    const unloadedPromptContexts = promptContexts.length;

    const service = mount(config);
    return {
      unloadedEventListeners,
      unloadedTools,
      unloadedCommands,
      unloadedGuards,
      unloadedPromptContexts,
      service,
    };
  };

  const hmrRemove = (): void => {
    if (!activeScope) return;
    const prev = activeScope;
    emit('internal/plugin', {
      uid: null,
      callback: applyHost,
      runtime: { callback: applyHost },
      reason: 'removal',
    });
    prev.dispose();
    activeScope = null;
  };

  const dispatchToolPipeline = async (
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

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[];
    let preIdx = 0;
    const runPre = async (): Promise<DshPreExecuteDecision> => {
      const fn = preListeners[preIdx++];
      if (!fn) return undefined;
      return fn(exec, runPre);
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }),
      };
    }

    const middlewares = [...(eventListeners.get('tools/execute') ?? [])] as ExecuteMiddleware[];
    let mwIdx = 0;
    const runNext = async (): Promise<DshToolResult> => {
      const mw = middlewares[mwIdx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();

    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) {
      await listener(exec, result);
    }
    return result;
  };

  const host: CordisEnduranceHost = {
    eventListeners,
    registeredTools,
    registeredCommands,
    toolGuards,
    promptContexts,
    registeredProjections,
    agentsMap,
    subagentStartSpy,
    subagentCancelSpy,
    registerAgent: (agent) => {
      agentsMap.set(agent.id, agent);
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mount,
    hmrReplace,
    hmrRemove,
    getActiveCtx: () => {
      if (!activeScope) throw new Error('No active plugin scope');
      return activeScope.ctx;
    },
    getActiveService: () => {
      if (!activeScope) throw new Error('No active plugin scope');
      return activeScope.service;
    },
    snapshotListenerCounts,
    totalListenerCount,
    emit,
    emitAsync,
    visibleToolsFor: (agent) =>
      [...registeredTools.values()]
        .filter(({ def, when }) => (when ?? def.when)?.(agent) === true)
        .map(({ def }) => def.name),
    renderPromptCapsule: (agent) => {
      const cap = promptContexts.find((p) => p.name === 'berrycode-capsule');
      if (!cap) throw new Error('berrycode-capsule prompt context not registered');
      return cap.text(agent);
    },
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command /${commandName} is not registered`);
      if (def.handler) {
        const reply = (await def.handler({
          sessionId: execCtx.sessionId,
          cwd: execCtx.workspaceRoot,
          input: args,
          agent: execCtx.agent,
        })) as { readonly ok: boolean; readonly text: string };
        return reply;
      }
      const text = String(
        (await def.execute(
          { sessionId: execCtx.sessionId, workspaceRoot: execCtx.workspaceRoot, agent: execCtx.agent },
          args,
        )) ?? '',
      );
      return { ok: true, text };
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      if (!entry) throw new Error(`Tool ${toolName} is not registered`);
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    dispatchTool: async (toolName, args, execCtx, leaf) => {
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, leaf);
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const abs = join(execCtx.workspaceRoot, relPath);
      return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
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
    dispatchAskUserTool: async (result, execCtx) =>
      host.dispatchTool('ask_user_question', {}, execCtx, async () => result),
  };

  activeHosts.push(host);
  return host;
}

function getTransientMapSizes(state: BerrycodeRuntimeState): Record<string, number> {
  return {
    sessionToRun: state.sessionToRun.size,
    childToRootSession: state.childToRootSession.size,
    childAgentToSession: state.childAgentToSession.size,
    childPolicies: state.childPolicies.size,
    pendingHumanAmendTokens: state.pendingHumanAmendTokens.size,
    pendingHumanDebtTokens: state.pendingHumanDebtTokens.size,
    preflightReceipts: state.preflightReceipts.size,
    activeBackgroundWriters: state.activeBackgroundWriters.size,
    turnStopInterventions: state.turnStopInterventions.size,
    pauseReasons: state.pauseReasons.size,
    reuseCatalogs: state.reuseCatalogs.size,
  };
}

afterEach(() => {
  while (activeHosts.length > 0) {
    activeHosts.pop()?.hmrRemove();
  }
  const map = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = map?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    map?.delete(pluginName);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Long-Session Zero-Leak Endurance Suite (3 Scenarios)
// ============================================================================

describe('Long-Session Zero-Leak Endurance Suite', () => {
  it(
    'Scenario 1 — 20 Consecutive Multi-Tier Runs (completed / cancelled / aborted) With Subagents & Failures on ONE Host Instance',
    async () => {
      const { repoRoot, dshHome } = createTempGitWorkspace({
        'src/endurance.mjs': 'export function computeStep(n) {\n  return n + 1;\n}\nexport const REVISION = 0;\n',
        'src/slice2.mjs': 'export function doubleVal(n) {\n  return n * 2;\n}\n',
        'tests/endurance.test.mjs': [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { resolve } from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          '',
          "test('computeStep returns n + 1 with finite numeric REVISION', async () => {",
          "  const mod = await import(`${pathToFileURL(resolve('src/endurance.mjs')).href}?t=${Date.now()}`);",
          '  assert.equal(mod.computeStep(41), 42);',
          '  assert.equal(typeof mod.REVISION, "number");',
          '});',
          '',
        ].join('\n'),
        'tests/slice2.test.mjs': [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { resolve } from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          '',
          "test('doubleVal doubles input', async () => {",
          "  const mod = await import(`${pathToFileURL(resolve('src/slice2.mjs')).href}?t=${Date.now()}`);",
          '  assert.equal(mod.doubleVal(7), 14);',
          '});',
          '',
        ].join('\n'),
      });

      const host = createCordisEnduranceHost();
      const service = host.mount({ dshHome, runAnalyzers: false });
      const state = acquireRetainedState(pluginName).state;

      const sessionId = 'sess-endurance-lead';
      const leadInjects: string[] = [];
      const leadAgent: DshAgent = {
        id: 'agent-endurance-lead',
        sessionId,
        parentId: null,
        workspaceRoot: repoRoot,
        cwd: repoRoot,
        inject: (msg: string) => {
          leadInjects.push(msg);
        },
      };
      host.registerAgent(leadAgent);
      const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

      const completedRunIds: string[] = [];
      const cancelledRunIds: string[] = [];
      const abortedRunIds: string[] = [];
      const allRunIds: string[] = [];
      const expectedOutcomes = new Map<string, { readonly tier: number; readonly outcome: string }>();

      // Track peak non-zero observations to prove every single one of the 11 transient Maps was genuinely exercised.
      const observedPopulatedMaps = new Set<string>();
      const recordPopulatedMaps = (): void => {
        for (const [k, sz] of Object.entries(getTransientMapSizes(state))) {
          if (sz > 0) observedPopulatedMaps.add(k);
        }
      };

      for (let i = 1; i <= 20; i += 1) {
        const archetype = (i - 1) % 4; // 0: T2 completed, 1: T3 completed (subagents+failures), 2: T2 cancelled, 3: T3 aborted

        if (archetype === 0) {
          // --- Archetype A: T2 completed ---
          const start = await host.runCommand('berry', `"T2 endurance run #${i}"`, execCtx);
          expect(start.ok, start.text).toBe(true);
          expect(start.text).toContain('Started T2 run');
          const store = state.stores.get(repoRoot)!;
          const runId = store.getActiveRun(repoRoot)!.runId;
          allRunIds.push(runId);
          recordPopulatedMaps();

          expect((await host.callBerryTool('berry_plan', {
            action: 'preflight', evidence: ['Fixture specifies the T2 endurance update'], blockingQuestions: [],
          }, execCtx)).isError).toBe(false);
          const lockRes = await host.callBerryTool(
            'berry_plan',
            {
              action: 'lock_plan',
              reqs: [{ reqId: `REQ-T2-${i}`, kind: 'REQ', statement: `Update src/endurance.mjs for T2 run ${i}` }],
              units: [
                {
                  unitId: `u-t2-${i}`,
                  kind: 'task',
                  seq: 1,
                  wave: 1,
                  title: `T2 unit ${i}`,
                  reqIds: [`REQ-T2-${i}`],
                  dependsOn: [],
                  allowedWriteGlobs: ['src/endurance.mjs'],
                },
              ],
              oracles: [
                {
                  oracleId: `orc-t2-${i}`,
                  reqIds: [`REQ-T2-${i}`],
                  kind: 'unit',
                  argv: ['node', '--test', 'tests/endurance.test.mjs'],
                  lockedTestPaths: ['tests/endurance.test.mjs'],
                },
              ],
            },
            execCtx,
          );
          expect(lockRes.isError, String(lockRes.content)).toBe(false);

          expect(
            (await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-t2-${i}` }, execCtx)).isError,
          ).toBe(false);

          // Trigger a turn-stop intervention (populates turnStopInterventions)
          await host.emitAsync('agent/turn-stopping', leadAgent);
          recordPopulatedMaps();

          expect(
            (
              await host.dispatchWriteTool(
                'src/endurance.mjs',
                `export function computeStep(n) {\n  return n + 1;\n}\nexport const REVISION = ${i};\n`,
                execCtx,
              )
            ).isError,
          ).toBe(false);

          const submitRes = await host.callBerryTool(
            'berry_step',
            { action: 'submit_unit', unitId: `u-t2-${i}`, changedPaths: ['src/endurance.mjs'] },
            execCtx,
          );
          expect(submitRes.isError, String(submitRes.content)).toBe(false);
          expect(parseToolJson(submitRes)).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING' });

          const closeRes = await host.callBerryTool(
            'berry_step',
            { action: 'close', finalSummary: `T2 endurance run #${i} completed.` },
            execCtx,
          );
          expect(closeRes.isError, String(closeRes.content)).toBe(false);
          expect(parseToolJson(closeRes)).toMatchObject({ ok: true, runId, state: 'IDLE', outcome: 'completed' });

          completedRunIds.push(runId);
          expectedOutcomes.set(runId, { tier: 2, outcome: 'completed' });
          gitSync(repoRoot, ['add', '-A']);
          gitSync(repoRoot, ['commit', '-m', `chore: complete T2 run #${i}`]);
        } else if (archetype === 1) {
          // --- Archetype B: T3 completed with preflight + 2-hop subagents + failures (R1/R2) + assess + close ---
          const start = await host.runCommand('berry', `ultracode "T3 endurance run #${i}" --budget 25 --hours 2`, execCtx);
          expect(start.ok, start.text).toBe(true);
          expect(start.text).toContain('Started T3 run');
          const store = state.stores.get(repoRoot)!;
          const runId = store.getActiveRun(repoRoot)!.runId;
          allRunIds.push(runId);

          // Stage 0: Preflight workflow (populates preflightReceipts)
          host.setWorkflowHandler(async () => {
            for (let i = 1; i <= 3; i += 1) {
              host.emit('session/event', { type: 'tool/executed', agentId: `pf-memoryandl811-reader-${i}`, toolName: 'read', payload: { callId: `pf-memoryandl811-read-${i}` } });
            }
            return {
              id: `wf-preflight-${i}`,
              agentsStarted: 4,
              result: Promise.resolve({
                codebaseSummary: `Endurance repo at run #${i}`,
                candidateRequirements: [{ id: `REQ-T3-${i}`, kind: 'REQ', statement: `Compute step for T3 #${i}`, source: 'objective' }],
                autoResolvedDecisions: [{ topic: 'Runner', decision: 'node --test', evidence: 'tests/endurance.test.mjs:1' }],
                blockingQuestions: [
                  {
                    id: 'Q1',
                    header: 'Revision',
                    question: `Record REVISION = ${i}?`,
                    multi_select: false,
                    recommendedOptionId: 'A',
                    options: [{ id: 'A', label: 'Use a numeric revision counter', description: 'Write the revision in the module' }, { id: 'B', label: 'Do not record a revision', description: 'Leave the module unversioned' }],
                  },
                ],
              }),
            };
          });
          const preflightRes = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
          expect(preflightRes.isError, String(preflightRes.content)).toBe(false);
          recordPopulatedMaps();

          // Unauthenticated tool output cannot settle a pending round.
          const { clarification: round } = parseToolJson(preflightRes) as { clarification: { status: string; roundId: string } };
          expect(round.status).toBe('awaiting');
          await host.dispatchAskUserTool(
            { isError: false, content: JSON.stringify({ answers: [{ id: 'Q1', selected: ['Use a numeric revision counter'] }] }) },
            execCtx,
          );
          const pending = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
          expect(parseToolJson(pending)).toMatchObject({ clarification: { status: 'awaiting', roundId: round.roundId } });
          expect(state.clarificationAnswers.size).toBe(0);
          await host.submitClarificationText(execCtx, 'berry reply ' + round.roundId + ' Q1=A');
          const clarRes = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
          expect(clarRes.isError, String(clarRes.content)).toBe(false);
          const { clarification: closed } = parseToolJson(clarRes) as { clarification: { status: string; clarityReqIds: string[] } };
          expect(closed.status).toBe('closed');
          expect(closed.clarityReqIds).toHaveLength(1);
          const [revisionRequirement] = closed.clarityReqIds;
          const receipt = store.getClarificationCheckpoint(runId, 1);
          expect(JSON.parse(receipt!.payloadJson)).toMatchObject({ snapshot: { revision: 1, status: 'closed' } });
          expect(store.listEvents(runId).some((event) => {
            const data = JSON.parse(event.payloadJson);
            if (event.kind !== 'assessment' || data.phase !== 'tiered_clarification' || data.objectiveRevision !== 1) return false;
            const { source } = JSON.parse(data.payloadJson);
            return source?.kind === 'user-text' && source.roundId === round.roundId;
          })).toBe(true);
          expect(store.runInShortTx((tx) => tx.listRequirements(runId))).toContainEqual(expect.objectContaining({
            reqId: revisionRequirement, kind: 'CLAR', statement: `Record REVISION = ${i}? — Use a numeric revision counter`,
          }));

          // On the first T3 run (i === 2), also exercise sketch slice -> refine_sketch to populate reuseCatalogs cleanly
          const useTwoSlices = i === 2;
          const lockArgs = useTwoSlices
            ? {
                action: 'lock_plan',
                reqs: [
                  { reqId: `REQ-T3-${i}`, kind: 'REQ', statement: `Update src/endurance.mjs for T3 #${i}` },
                  { reqId: `REQ-T3-S2-${i}`, kind: 'REQ', statement: `Update src/slice2.mjs for T3 #${i}` },
                ],
                units: [
                  {
                    unitId: `s1-${i}`,
                    kind: 'slice',
                    seq: 1,
                    wave: 1,
                    isSketch: false,
                    title: 'Slice 1',
                    reqIds: [`REQ-T3-${i}`, revisionRequirement],
                    dependsOn: [],
                    allowedWriteGlobs: ['src/endurance.mjs'],
                  },
                  {
                    unitId: `u-t3-${i}`,
                    parentId: `s1-${i}`,
                    kind: 'task',
                    seq: 2,
                    wave: 1,
                    title: `T3 unit ${i}`,
                    reqIds: [`REQ-T3-${i}`, revisionRequirement],
                    dependsOn: [],
                    allowedWriteGlobs: ['src/endurance.mjs'],
                  },
                  {
                    unitId: `s2-${i}`,
                    kind: 'slice',
                    seq: 3,
                    wave: 2,
                    isSketch: true,
                    title: 'Sketch Slice 2',
                    reqIds: [`REQ-T3-S2-${i}`],
                    dependsOn: [`s1-${i}`],
                    allowedWriteGlobs: ['src/slice2.mjs'],
                  },
                ],
                oracles: [
                  {
                    oracleId: `orc-t3-${i}`,
                    reqIds: [`REQ-T3-${i}`, revisionRequirement, `REQ-T3-S2-${i}`],
                    kind: 'unit',
                    argv: ['node', '--test', 'tests/endurance.test.mjs'],
                    lockedTestPaths: ['tests/endurance.test.mjs'],
                  },
                ],
              }
            : {
                action: 'lock_plan',
                reqs: [{ reqId: `REQ-T3-${i}`, kind: 'REQ', statement: `Update src/endurance.mjs for T3 #${i}` }],
                units: [
                  {
                    unitId: `u-t3-${i}`,
                    kind: 'task',
                    seq: 1,
                    wave: 1,
                    title: `T3 unit ${i}`,
                    reqIds: [`REQ-T3-${i}`, revisionRequirement],
                    dependsOn: [],
                    allowedWriteGlobs: ['src/endurance.mjs'],
                  },
                ],
                oracles: [
                  {
                    oracleId: `orc-t3-${i}`,
                    reqIds: [`REQ-T3-${i}`, revisionRequirement],
                    kind: 'unit',
                    argv: ['node', '--test', 'tests/endurance.test.mjs'],
                    lockedTestPaths: ['tests/endurance.test.mjs'],
                  },
                ],
              };

          const lockRes = await host.callBerryTool('berry_plan', lockArgs, execCtx);
          expect(lockRes.isError, String(lockRes.content)).toBe(false);
          expect(
            (await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-t3-${i}` }, execCtx)).isError,
          ).toBe(false);

          // Spawn 2-hop subagents: lead -> child -> grandchild (populates childToRootSession, childAgentToSession, childPolicies)
          const childAgent: DshAgent = {
            id: `child-run-${i}`,
            sessionId: `sess-child-run-${i}`,
            parentId: leadAgent.id,
            workspaceRoot: repoRoot,
            cwd: repoRoot,
          };
          host.registerAgent(childAgent);
          host.emit('agent/created', childAgent);

          const grandchildAgent: DshAgent = {
            id: `grandchild-run-${i}`,
            sessionId: `sess-grandchild-run-${i}`,
            parentId: childAgent.id,
            workspaceRoot: repoRoot,
            cwd: repoRoot,
          };
          host.registerAgent(grandchildAgent);
          host.emit('agent/created', grandchildAgent);

          expect(state.resolveRootSession(grandchildAgent.sessionId!)).toBe(sessionId);
          expect(state.childPolicies.get(grandchildAgent.id)).toBe('r1_r4');
          recordPopulatedMaps();

          // Verify 2-hop grandchild is still blocked on out-of-lease write
          const outOfLeaseRes = await host.dispatchWriteTool(
            'README.md',
            '# illegal drift from grandchild\n',
            { sessionId: grandchildAgent.sessionId!, workspaceRoot: repoRoot, agent: grandchildAgent },
          );
          expect(outOfLeaseRes.isError).toBe(true);

          // Failure 1 (R0 -> R1 SAME_AGENT)
          expect(
            (
              await host.dispatchWriteTool(
                'src/endurance.mjs',
                `export function computeStep(n) {\n  return n + 99;\n}\nexport const REVISION = ${i};\n`,
                execCtx,
              )
            ).isError,
          ).toBe(false);
          const fail1 = await host.callBerryTool(
            'berry_step',
            { action: 'submit_unit', unitId: `u-t3-${i}`, changedPaths: ['src/endurance.mjs'] },
            execCtx,
          );
          expect(fail1.isError).toBe(true);
          expect(parseToolJson(fail1)).toMatchObject({ ok: false, decision: 'RETRY_SAME_CONTEXT', state: 'EXECUTING' });

          // Failure 2 (R1 -> R2 FRESH_SUBAGENT, distinct failure output -> dispatches R2 subagent!)
          expect(
            (
              await host.dispatchWriteTool(
                'src/endurance.mjs',
                `export function computeStep(n) {\n  throw new Error('distinct-r2-defect-${i}');\n}\nexport const REVISION = ${i};\n`,
                execCtx,
              )
            ).isError,
          ).toBe(false);
          const fail2 = await host.callBerryTool(
            'berry_step',
            { action: 'submit_unit', unitId: `u-t3-${i}`, changedPaths: ['src/endurance.mjs'] },
            execCtx,
          );
          expect(fail2.isError).toBe(true);
          expect(parseToolJson(fail2)).toMatchObject({
            ok: false,
            decision: 'FRESH_SUBAGENT',
            state: 'EXECUTING',
            r2Dispatch: { dispatched: true },
          });
          recordPopulatedMaps();

          // Fix implementation and pass oracle
          expect(
            (
              await host.dispatchWriteTool(
                'src/endurance.mjs',
                `export function computeStep(n) {\n  return n + 1;\n}\nexport const REVISION = ${i};\n`,
                execCtx,
              )
            ).isError,
          ).toBe(false);
          const passRes = await host.callBerryTool(
            'berry_step',
            { action: 'submit_unit', unitId: `u-t3-${i}`, changedPaths: ['src/endurance.mjs'] },
            execCtx,
          );
          expect(passRes.isError, String(passRes.content)).toBe(false);
          expect(parseToolJson(passRes)).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING' });

          if (useTwoSlices) {
            // Slice 1 closeout -> REFINE_NEXT_SLICE -> refine_sketch (populates reuseCatalogs!) -> complete Slice 2
            host.setWorkflowHandler(async () => {
              host.emit('agent/created', { id: `aud-s1a-${i}`, sessionId: `sess-aud-s1a-${i}`, parentId: leadAgent.id });
              host.emit('agent/created', { id: `aud-s1b-${i}`, sessionId: `sess-aud-s1b-${i}`, parentId: leadAgent.id });
              host.emit('session/event', {
                type: 'tool/completed',
                agentId: `aud-s1a-${i}`,
                toolName: 'read',
                payload: { callId: `s1a-read-${i}` },
              });
              host.emit('session/event', {
                type: 'tool/completed',
                agentId: `aud-s1b-${i}`,
                toolName: 'grep',
                payload: { callId: `s1b-grep-${i}` },
              });
              return {
                id: `wf-slice1-${i}`,
                agentsStarted: 2,
                result: Promise.resolve({
                  verdict: 'REFINE_NEXT_SLICE',
                  requirementAudit: [
                    { reqId: `REQ-T3-${i}`, status: 'VERIFIED_100', evidenceRef: 'src/endurance.mjs:2', evidenceSymbol: 'computeStep', gap: '' },
                    { reqId: revisionRequirement, status: 'VERIFIED_100', evidenceRef: 'src/endurance.mjs:4', evidenceSymbol: 'REVISION', gap: '' },
                    { reqId: `REQ-T3-S2-${i}`, status: 'VERIFIED_100', evidenceRef: 'src/slice2.mjs:2', evidenceSymbol: 'doubleVal', gap: '' },
                  ],
                  evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
                  planMandatedDefects: [],
                  remediationTasks: [],
                }),
              };
            });
            const s1Assess = await host.callBerryTool(
              'berry_step',
              { action: 'assess', checkpoint: 'slice_closeout' },
              execCtx,
            );
            expect(s1Assess.isError, String(s1Assess.content)).toBe(false);
            expect(parseToolJson(s1Assess)).toMatchObject({ ok: true, verdict: 'REFINE_NEXT_SLICE', state: 'SCOPING' });

            const refineRes = await host.callBerryTool(
              'berry_plan',
              {
                action: 'refine_sketch',
                sliceId: `s2-${i}`,
                reqIds: [`REQ-T3-S2-${i}`],
                tasks: [
                  {
                    unitId: `u-t3-s2-${i}`,
                    seq: 4,
                    wave: 2,
                    title: 'Implement Slice 2',
                    reqIds: [`REQ-T3-S2-${i}`],
                    dependsOn: [],
                    allowedWriteGlobs: ['src/slice2.mjs'],
                  },
                ],
                oracles: [],
              },
              execCtx,
            );
            expect(refineRes.isError, String(refineRes.content)).toBe(false);
            recordPopulatedMaps();

            expect((await host.callBerryTool('berry_plan', { action: 'lock_plan' }, execCtx)).isError).toBe(false);
            expect(
              (await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-t3-s2-${i}` }, execCtx)).isError,
            ).toBe(false);
            expect(
              (
                await host.dispatchWriteTool(
                  'src/slice2.mjs',
                  `export function doubleVal(n) {\n  return n * 2;\n}\nexport const SLICE_REV = ${i};\n`,
                  execCtx,
                )
              ).isError,
            ).toBe(false);
            const s2Submit = await host.callBerryTool(
              'berry_step',
              { action: 'submit_unit', unitId: `u-t3-s2-${i}`, changedPaths: ['src/slice2.mjs'] },
              execCtx,
            );
            expect(s2Submit.isError, String(s2Submit.content)).toBe(false);
          }

          // Final 100% host-direct assessment (emits 2 read-only audit subagents + P2 tool evidence + P4 disk refs)
          host.setWorkflowHandler(async () => {
            host.emit('agent/created', { id: `aud-a-${i}`, sessionId: `sess-aud-a-${i}`, parentId: leadAgent.id });
            host.emit('agent/created', { id: `aud-b-${i}`, sessionId: `sess-aud-b-${i}`, parentId: leadAgent.id });
            host.emit('session/event', {
              type: 'tool/completed',
              agentId: `aud-a-${i}`,
              toolName: 'read',
              payload: { callId: `final-read-${i}` },
            });
            host.emit('session/event', {
              type: 'tool/completed',
              agentId: `aud-b-${i}`,
              toolName: 'grep',
              payload: { callId: `final-grep-${i}` },
            });
            return {
              id: `wf-final-${i}`,
              agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'READY_FOR_100PCT_CLOSEOUT',
                requirementAudit: [
                  { reqId: `REQ-T3-${i}`, status: 'VERIFIED_100', evidenceRef: 'src/endurance.mjs:2', evidenceSymbol: 'computeStep', gap: '' },
                  { reqId: revisionRequirement, status: 'VERIFIED_100', evidenceRef: 'src/endurance.mjs:4', evidenceSymbol: 'REVISION', gap: '' },
                  ...(useTwoSlices
                    ? [{ reqId: `REQ-T3-S2-${i}`, status: 'VERIFIED_100', evidenceRef: 'src/slice2.mjs:2', evidenceSymbol: 'doubleVal', gap: '' }]
                    : []),
                ],
                evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
                architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
                planMandatedDefects: [],
                remediationTasks: [],
              }),
            };
          });
          const assessRes = await host.callBerryTool(
            'berry_step',
            { action: 'assess', checkpoint: 'final_100pct' },
            execCtx,
          );
          expect(assessRes.isError, String(assessRes.content)).toBe(false);
          expect(parseToolJson(assessRes)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

          const closeRes = await host.callBerryTool(
            'berry_step',
            { action: 'close', finalSummary: `T3 endurance run #${i} closed cleanly.` },
            execCtx,
          );
          expect(closeRes.isError, String(closeRes.content)).toBe(false);
          expect(parseToolJson(closeRes)).toMatchObject({ ok: true, runId, state: 'IDLE', outcome: 'completed' });

          completedRunIds.push(runId);
          expectedOutcomes.set(runId, { tier: 3, outcome: 'completed' });
          gitSync(repoRoot, ['add', '-A']);
          gitSync(repoRoot, ['commit', '-m', `chore: complete T3 run #${i}`]);
        } else if (archetype === 2) {
          // --- Archetype C: T2 cancelled from SCOPING ---
          const start = await host.runCommand('berry', `"T2 cancel run #${i}"`, execCtx);
          expect(start.ok, start.text).toBe(true);
          const store = state.stores.get(repoRoot)!;
          const runId = store.getActiveRun(repoRoot)!.runId;
          allRunIds.push(runId);

          // Issue an unconsumed human amend token + turnStopIntervention before cancel
          const amendCmd = await host.runCommand('berry', `amend Unconsumed amend before cancel #${i}`, execCtx);
          expect(amendCmd.ok, amendCmd.text).toBe(true);
          await host.emitAsync('agent/turn-stopping', leadAgent);
          recordPopulatedMaps();

          const cancelCmd = await host.runCommand('berry', 'cancel', execCtx);
          expect(cancelCmd.ok, cancelCmd.text).toBe(true);
          expect(cancelCmd.text).toContain('cancelled');

          cancelledRunIds.push(runId);
          expectedOutcomes.set(runId, { tier: 2, outcome: 'cancelled' });
        } else {
          // --- Archetype D: T3 aborted from PAUSED ---
          const start = await host.runCommand('berry', `ultracode "T3 abort run #${i}" --budget 15 --hours 1`, execCtx);
          expect(start.ok, start.text).toBe(true);
          const store = state.stores.get(repoRoot)!;
          const runId = store.getActiveRun(repoRoot)!.runId;
          allRunIds.push(runId);

          host.setWorkflowHandler(async () => {
            for (let i = 1; i <= 3; i += 1) {
              host.emit('session/event', { type: 'tool/executed', agentId: `pf-memoryandl1197-reader-${i}`, toolName: 'read', payload: { callId: `pf-memoryandl1197-read-${i}` } });
            }
            return {
              id: `wf-preflight-abort-${i}`,
              agentsStarted: 4,
              result: Promise.resolve({
                codebaseSummary: 'Abort archetype preflight',
                candidateRequirements: [{ id: `REQ-AB-${i}`, kind: 'REQ', statement: `Abort run #${i}`, source: 'objective' }],
                autoResolvedDecisions: [],
                blockingQuestions: [],
              }),
            };
          });
          expect((await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)).isError).toBe(false);
          expect(
            (await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx)).isError,
          ).toBe(false);

          const lockRes = await host.callBerryTool(
            'berry_plan',
            {
              action: 'lock_plan',
              reqs: [{ reqId: `REQ-AB-${i}`, kind: 'REQ', statement: `Abortable T3 task #${i}` }],
              units: [
                {
                  unitId: `u-ab-${i}`,
                  kind: 'task',
                  seq: 1,
                  wave: 1,
                  title: `Abortable unit ${i}`,
                  reqIds: [`REQ-AB-${i}`],
                  dependsOn: [],
                  allowedWriteGlobs: ['src/endurance.mjs'],
                },
              ],
              oracles: [
                {
                  oracleId: `orc-ab-${i}`,
                  reqIds: [`REQ-AB-${i}`],
                  kind: 'unit',
                  argv: ['node', '--test', 'tests/endurance.test.mjs'],
                  lockedTestPaths: ['tests/endurance.test.mjs'],
                },
              ],
            },
            execCtx,
          );
          expect(lockRes.isError, String(lockRes.content)).toBe(false);
          expect(
            (await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-ab-${i}` }, execCtx)).isError,
          ).toBe(false);

          // Record non-due debt + issue unconsumed retire-debt token (populates pendingHumanDebtTokens)
          const debtRes = await host.callBerryTool(
            'berry_recall',
            {
              action: 'record_debt',
              scopePath: 'src/endurance.mjs',
              title: `Endurance debt #${i}`,
              summary: 'Deferred refactor note for endurance test',
              ceiling: 'track until next sprint',
              upgradePlan: 'refactor helper module',
            },
            execCtx,
          );
          expect(debtRes.isError, String(debtRes.content)).toBe(false);
          const debtNoteId = String(parseToolJson(debtRes).noteId);
          expect((await host.runCommand('berry', `retire-debt ${debtNoteId}`, execCtx)).ok).toBe(true);

          // Dispatch a background bash job (populates activeBackgroundWriters)
          const bgRes = await host.dispatchTool(
            'bash',
            { command: 'echo bg-endurance', run_in_background: true },
            execCtx,
            async () => ({ isError: false, content: 'started background job' }),
          );
          expect(bgRes.isError, String(bgRes.content)).toBe(false);

          // Pause then abort from PAUSED (populates pauseReasons, then clears everything on abort)
          const pauseCmd = await host.runCommand('berry', 'pause', execCtx);
          expect(pauseCmd.ok, pauseCmd.text).toBe(true);
          expect(pauseCmd.text).toContain('PAUSED');
          recordPopulatedMaps();

          const abortCmd = await host.runCommand('berry', 'abort', execCtx);
          expect(abortCmd.ok, abortCmd.text).toBe(true);
          expect(abortCmd.text).toContain('aborted');

          abortedRunIds.push(runId);
          expectedOutcomes.set(runId, { tier: 3, outcome: 'aborted' });
        }

        // Between runs, session must be cleanly IDLE with zero latched tools (berry_plan remains the self-bootstrap entry) & zero capsule
        expect(service.getActiveRunSummary(sessionId)).toBeNull();
        expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);
        expect(capsuleBytes(host.renderPromptCapsule(leadAgent))).toBe(0);
      }

      // Sanity check: confirm all 11 transient Maps were genuinely populated at least once during the 20 runs!
      const allTransientMapNames = [
        'sessionToRun',
        'childToRootSession',
        'childAgentToSession',
        'childPolicies',
        'pendingHumanAmendTokens',
        'pendingHumanDebtTokens',
        'preflightReceipts',
        'activeBackgroundWriters',
        'turnStopInterventions',
        'pauseReasons',
        'reuseCatalogs',
      ] as const;
      for (const mapName of allTransientMapNames) {
        expect(observedPopulatedMaps.has(mapName), `Expected ${mapName} to be populated during the 20 runs`).toBe(true);
      }

      // 1) All 20 historical Runs persist cleanly in SQLite with 20/20 independent verifyEventHashChain === ok: true!
      expect(allRunIds).toHaveLength(20);
      expect(completedRunIds).toHaveLength(10);
      expect(cancelledRunIds).toHaveLength(5);
      expect(abortedRunIds).toHaveLength(5);

      const store = state.stores.get(repoRoot)!;
      expect(store).toBeDefined();
      expect(store.assertIntegritySentinel()).toEqual({ ok: true });
      expect(store.getActiveRun(repoRoot)).toBeNull();

      const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
      try {
        const persistedRows = roDb
          .prepare('SELECT run_id, tier, state, outcome FROM runs ORDER BY started_at ASC')
          .all() as Array<{ readonly run_id: string; readonly tier: number; readonly state: string; readonly outcome: string | null }>;
        expect(persistedRows).toHaveLength(20);
        for (const row of persistedRows) {
          const expected = expectedOutcomes.get(row.run_id);
          expect(expected, `Unexpected run_id ${row.run_id}`).toBeDefined();
          expect(row.tier).toBe(expected!.tier);
          expect(row.state).toBe('IDLE');
          expect(row.outcome).toBe(expected!.outcome);
        }
      } finally {
        roDb.close();
      }

      let validHashChains = 0;
      for (const runId of allRunIds) {
        const events = store.listEvents(runId);
        expect(events.length, `Run ${runId} must have persisted events`).toBeGreaterThan(0);
        const chain = verifyEventHashChain(events, GENESIS_HASH);
        expect(chain.ok, `Hash chain failed for run ${runId}: ${JSON.stringify(chain)}`).toBe(true);
        if (chain.ok) validHashChains += 1;
      }
      expect(validHashChains).toBe(20);

      // 2) ALL 11 transient Maps in BerrycodeRuntimeState MUST have size === 0 after all 20 runs finish!
      const finalSizes = getTransientMapSizes(state);
      expect(finalSizes).toEqual({
        sessionToRun: 0,
        childToRootSession: 0,
        childAgentToSession: 0,
        childPolicies: 0,
        pendingHumanAmendTokens: 0,
        pendingHumanDebtTokens: 0,
        preflightReceipts: 0,
        activeBackgroundWriters: 0,
        turnStopInterventions: 0,
        pauseReasons: 0,
        reuseCatalogs: 0,
      });
  }, Math.round(harnessBudget(60000)));

  it('Scenario 2 — 20 Consecutive Live Cordis HMR replacement Reloads Under Active T3 Run', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/hmr-target.mjs': 'export function hmrPing() {\n  return "ok";\n}\n',
      'tests/hmr-target.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { resolve } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        '',
        "test('hmrPing returns ok', async () => {",
        "  const { hmrPing } = await import(pathToFileURL(resolve('src/hmr-target.mjs')).href);",
        "  assert.equal(hmrPing(), 'ok');",
        '});',
        '',
      ].join('\n'),
    });

    const host = createCordisEnduranceHost();
    const initialService = host.mount({ dshHome, runAnalyzers: false });

    const sessionId = 'sess-hmr-20x';
    const leadAgent: DshAgent = {
      id: 'agent-hmr-20x',
      sessionId,
      parentId: null,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    };
    host.registerAgent(leadAgent);
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

    // Bootstrap an active T3 Run into EXECUTING with claimed unit u-hmr-1
    const startReply = await host.runCommand(
      'berry',
      'ultracode "Survive 20 consecutive live Cordis HMR replacement cycles" --budget 30 --hours 4',
      execCtx,
    );
    expect(startReply.ok, startReply.text).toBe(true);

    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-memoryandl1406-reader-${i}`, toolName: 'read', payload: { callId: `pf-memoryandl1406-read-${i}` } });
      }
      return {
        id: 'wf-hmr20-preflight',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'HMR endurance fixture',
          candidateRequirements: [{ id: 'REQ-HMR', kind: 'REQ', statement: 'Preserve active T3 state across 20 HMR cycles', source: 'objective' }],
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
            reqs: [{ reqId: 'REQ-HMR', kind: 'REQ', statement: 'Maintain hmrPing() across HMR reloads' }],
            units: [
              {
                unitId: 'u-hmr-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Maintain hmrPing',
                reqIds: ['REQ-HMR'],
                dependsOn: [],
                allowedWriteGlobs: ['src/hmr-target.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-hmr',
                reqIds: ['REQ-HMR'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/hmr-target.test.mjs'],
                lockedTestPaths: ['tests/hmr-target.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-hmr-1' }, execCtx)).isError).toBe(false);

    // Capture baseline handles, listener counts, latched tools, and RAM sentinel
    const baselineBucket = acquireRetainedState(pluginName);
    const baselineState = baselineBucket.state;
    const baselineStore = baselineState.stores.get(repoRoot)!;
    const activeRunId = baselineStore.getActiveRun(repoRoot)!.runId;
    const inflightController = new AbortController();
    baselineBucket.abortControllers.set('hmr-20x-inflight', inflightController);

    const baselineListenerCounts = host.snapshotListenerCounts();
    const baselineTotalListeners = host.totalListenerCount();
    expect(baselineTotalListeners).toBeGreaterThan(0);
    expect(host.registeredTools.size).toBe(3);
    expect(host.registeredCommands.size).toBe(2);
    expect(host.toolGuards).toHaveLength(1);
    expect(host.promptContexts).toHaveLength(1);
    expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(baselineStore.assertIntegritySentinel()).toEqual({ ok: true });
    expect(initialService.getActiveRunSummary(sessionId)).toMatchObject({
      runId: activeRunId,
      tier: 3,
      state: 'EXECUTING',
      activeUnitId: 'u-hmr-1',
    });

    // Run 20 consecutive live Cordis HMR `replacement` unload + re-apply() cycles
    let prevService = initialService;
    for (let cycle = 1; cycle <= 20; cycle += 1) {
      const hmr = host.hmrReplace({ dshHome, runAnalyzers: false });

      // Clean unload left zero lingering listeners/tools/commands/guards/promptContexts before re-apply()
      expect(hmr.unloadedEventListeners).toBe(0);
      expect(hmr.unloadedTools).toBe(0);
      expect(hmr.unloadedCommands).toBe(0);
      expect(hmr.unloadedGuards).toBe(0);
      expect(hmr.unloadedPromptContexts).toBe(0);
      expect(hmr.service).not.toBe(prevService);
      prevService = hmr.service;

      // Listener count on the mock event bus stays strictly constant (zero listener accumulation!)
      expect(host.totalListenerCount()).toBe(baselineTotalListeners);
      expect(host.snapshotListenerCounts()).toEqual(baselineListenerCounts);
      expect(host.registeredTools.size).toBe(3);
      expect(host.registeredCommands.size).toBe(2);
      expect(host.toolGuards).toHaveLength(1);
      expect(host.promptContexts).toHaveLength(1);

      // Retained bucket, BerrycodeRuntimeState, open SQLite store, RAM sentinel, active Run & 3 latched tools survive!
      const currentBucket = acquireRetainedState(pluginName);
      expect(currentBucket).toBe(baselineBucket);
      expect(currentBucket.state).toBe(baselineState);
      expect(currentBucket.state.stores.get(repoRoot)).toBe(baselineStore);
      expect(baselineStore.assertIntegritySentinel()).toEqual({ ok: true });
      expect(inflightController.signal.aborted).toBe(false);

      expect(currentBucket.state.getLatchedTools(sessionId)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
      expect(host.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
      expect(hmr.service.getActiveRunSummary(sessionId)).toMatchObject({
        runId: activeRunId,
        tier: 3,
        state: 'EXECUTING',
        activeUnitId: 'u-hmr-1',
        objectiveRevision: 1,
      });

      const capsule = host.renderPromptCapsule(leadAgent);
      expect(capsule).toMatch(/^\[BERRY T3\|EXECUTING\|r1\|/);
      expect(capsuleBytes(capsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);

      if (cycle % 5 === 0) {
        const status = await host.runCommand('berry', 'status', execCtx);
        expect(status.ok, status.text).toBe(true);
        expect(status.text).toContain(`run=${activeRunId}`);
        expect(status.text).toContain('state=EXECUTING');
        expect(status.text).toContain('sentinel=OK');
      }
    }

    // Final `removal` teardown closes SQLite cleanly with stores.size === 0 and zero lingering listeners!
    host.hmrRemove();

    expect(host.totalListenerCount()).toBe(0);
    expect(host.registeredTools.size).toBe(0);
    expect(host.registeredCommands.size).toBe(0);
    expect(host.toolGuards).toHaveLength(0);
    expect(host.promptContexts).toHaveLength(0);
    expect(inflightController.signal.aborted).toBe(true);
    expect(baselineBucket.abortControllers.size).toBe(0);
    expect(baselineState.stores.size).toBe(0);
    expect(() => baselineStore.getActiveRun(repoRoot)).toThrow();

    const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
    expect(retainerMap?.has(pluginName)).toBe(false);
  });

  it('Scenario 3 — 200-Turn High-Frequency Meter & T0/T1 Interleaving Stability', async () => {
    const initialScratch = 'export const counter = 0;\n';
    const { root, repoRoot, dshHome } = createTempGitWorkspace({
      'src/scratch.mjs': initialScratch,
    });
    const expectedRepoFiles = listTreeFiles(repoRoot, new Set(['.git']));

    const host = createCordisEnduranceHost();
    const service = host.mount({ dshHome, runAnalyzers: false });
    const state = acquireRetainedState(pluginName).state;

    // Session 1: T0/T1 unbound session (read/edit hooks + stray T0/T1 usage events)
    const t01SessionId = 'sess-t01-interleaved';
    const t01Agent: DshAgent = {
      id: 'agent-t01',
      sessionId: t01SessionId,
      parentId: null,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    };
    host.registerAgent(t01Agent);
    const t01Exec: ExecContext = { sessionId: t01SessionId, workspaceRoot: repoRoot, agent: t01Agent };

    // Session 2: Metered T2 run (no USD/hour cap so all 200 usage turns persist cleanly)
    const meteredSessionId = 'sess-metered-200';
    const meteredAgent: DshAgent = {
      id: 'agent-metered-200',
      sessionId: meteredSessionId,
      parentId: null,
      workspaceRoot: repoRoot,
      cwd: repoRoot,
    };
    host.registerAgent(meteredAgent);
    const meteredExec: ExecContext = { sessionId: meteredSessionId, workspaceRoot: repoRoot, agent: meteredAgent };

    const startReply = await host.runCommand('berry', '"200-turn metered stability run"', meteredExec);
    expect(startReply.ok, startReply.text).toBe(true);
    const store = state.stores.get(repoRoot)!;
    const meteredRunId = store.getActiveRun(repoRoot)!.runId;
    const expectedDbPath = resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath;
    expect(store.dbPath).toBe(expectedDbPath);

    // Attach a real SessionEventMeter on the same live ctx to assert exact individual 4-bucket totals
    const bucketMeter = attachSessionEventMeter(host.getActiveCtx(), {
      resolveRunId: (sid) => state.sessionToRun.get(state.resolveRootSession(sid))?.runId ?? null,
      resolveCostUsd: (_b, ev) =>
        typeof ev.payload?.costUsd === 'number' && Number.isFinite(ev.payload.costUsd) && ev.payload.costUsd >= 0
          ? ev.payload.costUsd
          : null,
    });

    const heapBefore = process.memoryUsage().heapUsed;
    let expectedUncachedInput = 0;
    let expectedOutput = 0;
    let expectedCacheRead = 0;
    let expectedCacheWrite = 0;
    let expectedCostUsd = 0;

    try {
      for (let turn = 1; turn <= 200; turn += 1) {
        // 1) Alternating T0/T1 read (odd) and edit (even) hooks through full host pipeline
        if (turn % 2 === 1) {
          const readRes = await host.dispatchTool(
            'read',
            { file_path: 'src/scratch.mjs' },
            t01Exec,
            () => ({ isError: false, content: readFileSync(join(repoRoot, 'src/scratch.mjs'), 'utf8') }),
          );
          expect(readRes.isError).toBe(false);
        } else {
          const nextContent = `export const counter = ${turn};\n`;
          const editRes = await host.dispatchTool(
            'edit',
            { file_path: 'src/scratch.mjs', old_string: `counter = ${turn - 2}`, new_string: `counter = ${turn}` },
            t01Exec,
            () => {
              writeFileSync(join(repoRoot, 'src/scratch.mjs'), nextContent, 'utf8');
              return { isError: false, content: `edited turn ${turn}` };
            },
          );
          expect(editRes.isError).toBe(false);
        }

        // Interleaved T0/T1 usage turn (must be ignored by meter and never leak into meteredRunId)
        host.emit('session/event', {
          type: 'assistant/message',
          sessionId: t01SessionId,
          usage: { uncachedInput: 900, output: 300, cacheRead: 1200, cacheWrite: 150, reasoningTokens: 400 },
          payload: { messageId: `t01-msg-${turn}`, costUsd: 0.25 },
        } satisfies DshSessionEvent);

        // 2) Metered usage turn on active run: streaming attempt (ignored) -> completed attempt -> final message (delta upgrade, reasoningTokens excluded) -> duplicate replay (ignored)
        const uIn = 100 + (turn % 17) * 10;
        const uOut = 40 + (turn % 11) * 5;
        const cRead = 250 + (turn % 13) * 20;
        const cWrite = 30 + (turn % 7) * 5;
        const turnCostUsd = Number(((uIn * 3 + uOut * 15 + cRead * 0.3 + cWrite * 3.75) / 1_000_000).toFixed(6));

        expectedUncachedInput += uIn;
        expectedOutput += uOut;
        expectedCacheRead += cRead;
        expectedCacheWrite += cWrite;
        expectedCostUsd += turnCostUsd;

        // Non-final streaming attempt must be ignored
        host.emit('session/event', {
          type: 'assistant/attempt',
          sessionId: meteredSessionId,
          status: 'streaming',
          usage: { uncachedInput: 50, output: 10, cacheRead: 100, cacheWrite: 0, reasoningTokens: 777 },
          payload: { messageId: `turn-${turn}`, isFinal: false, costUsd: 0.0001 },
        } satisfies DshSessionEvent);

        // Completed intermediate attempt (partial usage)
        host.emit('session/event', {
          type: 'assistant/attempt',
          sessionId: meteredSessionId,
          status: 'completed',
          usage: {
            uncachedInput: Math.floor(uIn / 2),
            output: Math.floor(uOut / 2),
            cacheRead: Math.floor(cRead / 2),
            cacheWrite: Math.floor(cWrite / 2),
            reasoningTokens: 500,
          },
          payload: { messageId: `turn-${turn}`, isFinal: true, costUsd: turnCostUsd / 2 },
        } satisfies DshSessionEvent);

        // Final assistant/message upgrades delta cleanly and excludes reasoningTokens
        host.emit('session/event', {
          type: 'assistant/message',
          sessionId: meteredSessionId,
          usage: {
            uncachedInput: uIn,
            output: uOut,
            cacheRead: cRead,
            cacheWrite: cWrite,
            reasoningTokens: 999,
          },
          payload: { messageId: `turn-${turn}`, costUsd: turnCostUsd },
        } satisfies DshSessionEvent);

        // Duplicate replay of finalized messageId must be completely ignored
        host.emit('session/event', {
          type: 'assistant/message',
          sessionId: meteredSessionId,
          usage: { uncachedInput: uIn * 10, output: uOut * 10, cacheRead: cRead * 10, cacheWrite: cWrite * 10 },
          payload: { messageId: `turn-${turn}`, costUsd: 99.99 },
        } satisfies DshSessionEvent);

        if (turn % 50 === 0) {
          expect(host.visibleToolsFor(t01Agent)).toEqual(['berry_plan']);
          expect(capsuleBytes(host.renderPromptCapsule(t01Agent))).toBe(0);
          expect(service.getActiveRunSummary(t01SessionId)).toBeNull();
        }
      }

      const expectedTotalTokens = expectedUncachedInput + expectedOutput + expectedCacheRead + expectedCacheWrite;

      // Exact 4-bucket token totals (reasoningTokens strictly excluded, T0/T1 isolated, duplicates dropped)
      const usageSnap = bucketMeter.getUsage(meteredRunId);
      expect(usageSnap.uncachedInput).toBe(expectedUncachedInput);
      expect(usageSnap.output).toBe(expectedOutput);
      expect(usageSnap.cacheRead).toBe(expectedCacheRead);
      expect(usageSnap.cacheWrite).toBe(expectedCacheWrite);
      expect(usageSnap.totalTokens).toBe(expectedTotalTokens);
      expect(usageSnap.pricingUnavailable).toBe(false);
      expect(usageSnap.costUsd).not.toBeNull();
      expect(usageSnap.costUsd!).toBeCloseTo(expectedCostUsd, 6);

      // SQLite persisted run totals match host meter identically
      const persistedRun = store.runInShortTx((tx) => tx.getRun(meteredRunId));
      expect(persistedRun).not.toBeNull();
      expect(persistedRun!.spentTokens).toBe(expectedTotalTokens);
      expect(persistedRun!.spentUsd).toBeCloseTo(expectedCostUsd, 6);

      // Restore scratch file and cancel metered run cleanly
      writeFileSync(join(repoRoot, 'src/scratch.mjs'), initialScratch, 'utf8');
      const cancelReply = await host.runCommand('berry', 'cancel', meteredExec);
      expect(cancelReply.ok, cancelReply.text).toBe(true);
      bucketMeter.resetRun(meteredRunId);
      expect(bucketMeter.getUsage(meteredRunId).totalTokens).toBe(0);

      // Bounded heap growth across 200 interleaved turns
      const heapAfter = process.memoryUsage().heapUsed;
      const heapDeltaBytes = heapAfter - heapBefore;
      expect(heapDeltaBytes).toBeLessThan(128 * 1024 * 1024);

      // T0/T1 remained zero-footprint (no latched tools; berry_plan is the self-bootstrap entry) & transient state clean
      expect(state.sessionToRun.size).toBe(0);
      expect(host.visibleToolsFor(t01Agent)).toEqual(['berry_plan']);
      expect(capsuleBytes(host.renderPromptCapsule(t01Agent))).toBe(0);

      // Zero stray temp files in repoRoot or dshHome/root
      expect(listTreeFiles(repoRoot, new Set(['.git']))).toEqual(expectedRepoFiles);
      const dshFiles = listTreeFiles(dshHome);
      const relDbPath = relative(dshHome, expectedDbPath).replace(/\\/g, '/');
      // Control-plane sidecars next to state.db: V2-R3 rollback anchor, and R14-B the process-scoped owner credential
      // (`<db>.owner`) that lets a restarted host keep writing the runs it owns.
      const allowedDshFiles = new Set([relDbPath, `${relDbPath}-wal`, `${relDbPath}-shm`, `${relDbPath}.anchor`, `${relDbPath}.owner`]);
      const strayDshFiles = dshFiles.filter((f) => !allowedDshFiles.has(f));
      expect(strayDshFiles).toEqual([]);
      const rootEntries = readdirSync(root).sort();
      expect(rootEntries).toEqual(['dsh-home', 'repo']);
    } finally {
      bucketMeter.dispose();
    }
  });
});
