import { execFileSync } from 'node:child_process';
import { harnessBudget, machineBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPSULE_BYTE_LIMIT,
  CAPSULE_VERBOSE_BYTE_LIMIT,
  capsuleBytes,
  classifyTier,
  compileCapsule,
  type LedgerNote,
  type OracleExecutionReceipt,
  type RunState,
  type RunTier,
} from '../packages/core/src/index.js';
import {
  ContextPrewarmerEngine,
  PREWARM_PACK_MAX_BYTES,
  RECOVERY_BRIEFING_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  RING_LOG_HEAD_BYTES,
  RING_LOG_TAIL_BYTES,
  SqliteStateStore,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  writeRingLog,
} from '../packages/engines/src/index.js';
import {
  HMR_RETAINER_SYMBOL,
  SUBAGENT_PREWARM_MAX_BYTES,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  acquireRetainedState,
  apply as applyHost,
  attachPromptContextBridge,
  attachSessionEventMeter,
  dispatchFreshSubagent,
  name as pluginName,
  registerBerryTools,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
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
  type RunUsageSnapshot,
} from '../packages/dsh-host/src/index.js';
import {
  buildDockViewModel,
  shouldRenderBerryDock,
  type BerryDockProjection,
} from '../packages/client/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type PromptContextSpec = Parameters<DshSystemPromptService['context']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type SubagentStartOpts = Parameters<NonNullable<DshSubagentsService['startActivation']>>[0];
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution, next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface HarnessHost {
  readonly ctx: DshContext;
  readonly service: BerrycodeServiceImpl;
  readonly state: BerrycodeRuntimeState;
  readonly promptRegistrations: PromptContextSpec[];
  readonly subagentPrompts: string[];
  readonly emit: (event: string, ...args: unknown[]) => void;
  readonly runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  readonly getVisibleTools: (agent: DshAgent) => readonly string[];
  readonly renderPromptContext: (agent?: DshAgent) => string;
  readonly projectSession: (sessionId: string) => BerryDockProjection | null;
  readonly callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  readonly runToolGuardChain: (
    toolName: string,
    args: Record<string, unknown>,
    execCtx: ExecContext,
    leaf?: () => Promise<DshToolResult> | DshToolResult,
  ) => Promise<{ readonly guardDecision: DshToolGuardDecision; readonly preExecuteDecision: DshPreExecuteDecision; readonly result?: DshToolResult }>;
  readonly setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  readonly dispose: () => void;
}

const tempRoots: string[] = [];
const activeHosts: HarnessHost[] = [];
const openStores: SqliteStateStore[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function createTempGitWorkspace(
  prefix: string,
  initialFiles: Record<string, string>,
): { readonly root: string; readonly repoRoot: string; readonly dshHome: string; readonly headSha: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Context Economics Eval']);
  git(['config', 'user.email', 'economics@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    writeRepoFile(repoRoot, rel, content);
  }
  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial fixture']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function findFilesByName(dir: string, targetName: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findFilesByName(full, targetName));
    else if (entry.isFile() && entry.name === targetName) found.push(full);
  }
  return found;
}

function createHarnessHost(config: DshPluginConfig = {}): HarnessHost {
  resetRetainedPluginBucket();

  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const guards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const registeredTools = new Map<string, { readonly def: DshToolDefinition; readonly when?: (agent?: DshAgent) => boolean }>();
  const commands = new Map<string, CommandDef>();
  const promptRegistrations: PromptContextSpec[] = [];
  const effectCleanups: Array<() => void> = [];
  const subagentPrompts: string[] = [];
  let projectionFn: ((session: unknown) => unknown) | null = null;
  let seq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    for (let i = 1; i <= 3; i += 1) {
      emit('session/event', { type: 'tool/executed', agentId: `pf-contexteco178-reader-${i}`, toolName: 'read', payload: { callId: `pf-contexteco178-read-${i}` } });
    }
    return {
      id: `wf-default-${++seq}`,
      agentsStarted: 4,
      result: Promise.resolve({ codebaseSummary: 'ok', blockingQuestions: [], autoResolvedDecisions: [] }),
    };
  };

  const emit = (event: string, ...args: unknown[]): void => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(...args);
    }
  };

  const toolsService = {
    register: (def: DshToolDefinition, options?: { readonly when?: (agent?: DshAgent) => boolean }) => {
      const when = options?.when ?? def.when;
      registeredTools.set(def.name, when ? { def, when } : { def });
      return () => {
        registeredTools.delete(def.name);
      };
    },
    get: (toolName: string) => registeredTools.get(toolName)?.def,
    guard: (fn: (exec: DshToolExecution) => DshToolGuardDecision) => {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx >= 0) guards.splice(idx, 1);
      };
    },
  };

  const agentsService = {
    get: () => undefined,
    list: () => [],
    bySession: () => undefined,
  };

  const commandsService: DshCommandsService = {
    register: (def) => {
      commands.set(def.name, def);
      return () => {
        commands.delete(def.name);
      };
    },
  };

  const systemPromptService: DshSystemPromptService = {
    context: (spec) => {
      promptRegistrations.push(spec);
      return () => {
        const idx = promptRegistrations.indexOf(spec);
        if (idx >= 0) promptRegistrations.splice(idx, 1);
      };
    },
  };

  const sessionProjectionsService = {
    register: (spec: { readonly name: string; readonly project?: (session: unknown) => Promise<unknown> | unknown }) => {
      if (spec.project) projectionFn = spec.project;
      return () => {
        projectionFn = null;
      };
    },
    appendPluginRecord: vi.fn(),
  };

  const subagentsService: DshSubagentsService = {
    startActivation: vi.fn(async (opts: SubagentStartOpts) => {
      const idx = ++seq;
      if (typeof opts.prompt === 'string') subagentPrompts.push(opts.prompt);
      return { id: `sub-agent-${idx}`, sessionId: `sub-session-${idx}` };
    }),
    cancel: vi.fn(async () => undefined),
    list: () => [],
  };

  const goalsService = {
    create: vi.fn(async (opts: { readonly objective: string }) => ({ id: `goal-${++seq}`, revision: 1, objective: opts.objective })),
    update: vi.fn(async () => ({ ok: true })),
    get: vi.fn(async () => null),
  };

  const workflowEngine: DshWorkflowEngine = {
    start: (opts) => workflowHandler(opts),
  };

  const llmService = {
    listModels: vi.fn(async () => [{ id: 'claude-3.7-sonnet', family: 'claude' }, { id: 'gpt-5', family: 'openai' }]),
  };

  const services = new Map<string, unknown>([
    ['tools', toolsService],
    ['agents', agentsService],
    ['commands', commandsService],
    ['systemPrompt', systemPromptService],
    ['sessionProjections', sessionProjectionsService],
    ['subagents', subagentsService],
    ['goals', goalsService],
    ['workflowEngine', workflowEngine],
    ['llm', llmService],
  ]);

  const ctx: DshContext = {
    tools: toolsService,
    agents: agentsService,
    commands: commandsService,
    systemPrompt: systemPromptService,
    sessionProjections: sessionProjectionsService,
    subagents: subagentsService,
    goals: goalsService,
    workflowEngine,
    llm: llmService,
    get: (<T = unknown>(serviceName: string): T | undefined => services.get(serviceName) as T | undefined) as DshContext['get'],
    inject: (deps, callback) => {
      if (deps.every((d) => services.has(d))) {
        void callback(ctx);
      }
      return undefined;
    },
    on: ((event: string, listener: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(listener);
      else list.push(listener);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    }) as DshContext['on'],
    plugin: () => undefined,
    provide: (serviceName: string, value?: unknown) => {
      services.set(serviceName, value);
    },
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      return cleanup;
    },
  };

  const service = applyHost(ctx, config);
  const state = acquireRetainedState(pluginName).state;

  const host: HarnessHost = {
    ctx,
    service,
    state,
    promptRegistrations,
    subagentPrompts,
    emit,
    runCommand: async (commandName, args, execCtx) => {
      const def = commands.get(commandName);
      if (!def) throw new Error(`Command /${commandName} not registered`);
      const out = await def.execute(
        {
          sessionId: execCtx.sessionId,
          workspaceRoot: execCtx.workspaceRoot,
          args,
          ...(execCtx.agent ? { agent: execCtx.agent } : {}),
        },
        args,
      );
      return typeof out === 'string' ? out : '';
    },
    getVisibleTools: (agent) => {
      const visible: string[] = [];
      for (const [toolName, entry] of registeredTools) {
        if (!entry.when || entry.when(agent)) visible.push(toolName);
      }
      return visible;
    },
    renderPromptContext: (agent) => promptRegistrations.map((reg) => reg.text(agent)).join(''),
    projectSession: (sessionId) => {
      const projected = projectionFn?.({ id: sessionId });
      return (projected ?? null) as BerryDockProjection | null;
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      if (!entry) throw new Error(`Tool ${toolName} not registered`);
      return entry.def.execute(args, {
        token: `tok-${++seq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      });
    },
    runToolGuardChain: async (toolName, args, execCtx, leaf) => {
      const exec: DshToolExecution = {
        token: `tok-${++seq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      let guardDecision: DshToolGuardDecision;
      for (const g of guards) {
        guardDecision = g(exec);
        if (guardDecision) break;
      }
      let preExecuteDecision: DshPreExecuteDecision;
      for (const fn of (listeners.get('tools/pre-execute') ?? []) as PreExecuteListener[]) {
        preExecuteDecision = await fn(exec);
        if (preExecuteDecision) break;
      }
      if (guardDecision || preExecuteDecision) {
        return { guardDecision, preExecuteDecision };
      }
      const middlewares = (listeners.get('tools/execute') ?? []) as ExecuteMiddleware[];
      let idx = 0;
      const runNext = async (): Promise<DshToolResult> => {
        const mw = middlewares[idx++];
        if (!mw) return leaf ? await leaf() : { isError: false, content: 'ok' };
        return mw(exec, runNext);
      };
      const result = await runNext();
      return { guardDecision, preExecuteDecision, result };
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    dispose: () => {
      while (effectCleanups.length > 0) effectCleanups.pop()?.();
      state.disposeAllStores();
      resetRetainedPluginBucket();
    },
  };

  activeHosts.push(host);
  return host;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') throw new Error(`Expected JSON string, got ${typeof raw}`);
  return JSON.parse(raw) as Record<string, unknown>;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makePassingVerifier(coveredPaths: readonly string[]) {
  return {
    id: 'test-pass-verifier',
    verify: async (input: { readonly oracleId: string }): Promise<OracleExecutionReceipt> => ({
      ok: true,
      oracleId: input.oracleId,
      exitCode: 0,
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 1,
      coveredPaths,
      v8DiffCoverage: 1.0,
      summary: 'ok',
    }),
  };
}

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// =============================================================================
// Suite 1: T0/T1 Strict Zero-Tax Invariant (100 simulated turns)
// =============================================================================

describe('Suite 1: T0/T1 Strict Zero-Tax Invariant (100 simulated turns)', () => {
  it('enforces 0 B prompt context, [] latched tools, null Dock ViewModel, zero external state.db, and P99 < 1.0ms across 100 T0/T1 turns', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-s1-zerotax-', {
      'src/app.ts': 'export const add = (a: number, b: number) => a + b;\n',
      'src/util.ts': 'export const greet = (name: string) => `hi ${name}`;\n',
      'README.md': '# Zero Tax Demo\n',
    });

    const host = createHarnessHost({ dshHome });
    const expectedDbPath = resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath;

    // Warm up V8 JIT paths with a few T0/T1 invocations before timing 100 measured turns
    for (let w = 0; w < 5; w += 1) {
      const warmAgent: DshAgent = { id: `warm-${w}`, sessionId: `warm-sess-${w}`, workspaceRoot: repoRoot, cwd: repoRoot };
      host.renderPromptContext(warmAgent);
      host.getVisibleTools(warmAgent);
      buildDockViewModel(host.projectSession(warmAgent.sessionId!));
      await host.runToolGuardChain(
        w % 2 === 0 ? 'read' : 'edit',
        { file_path: w % 2 === 0 ? 'README.md' : 'src/app.ts' },
        { sessionId: warmAgent.sessionId!, workspaceRoot: repoRoot, agent: warmAgent },
      );
    }

    const latenciesMs: number[] = [];

    for (let turn = 0; turn < 300; turn += 1) {
      const isT0 = turn % 2 === 0;
      const tier: RunTier = classifyTier({
        intent: isT0 ? 'question' : 'local_edit',
        hasActiveRun: false,
        touchedFiles: isT0 ? 0 : (turn % 3) + 1,
        crossModule: false,
      });
      expect(tier).toBe(isT0 ? 0 : 1);

      const sessionId = `sess-${isT0 ? 't0' : 't1'}-${turn}`;
      const agent: DshAgent = {
        id: `agent-${turn}`,
        sessionId,
        parentId: null,
        workspaceRoot: repoRoot,
        cwd: repoRoot,
      };

      const t0 = performance.now();

      // 1) Prompt context must be strictly "" (0 bytes)
      const promptText = host.renderPromptContext(agent);
      const directCapsule = compileCapsule(
        {
          tier,
          state: 'IDLE',
          objectiveRevision: 1,
          workspaceTreeEpoch: 0,
          activeUnitId: null,
          provenReqs: 0,
          totalReqs: 0,
          staleOracles: 0,
          assessDue: false,
          actionHint: 'ignored on T0/T1',
        },
        { verbose: turn % 4 === 0 },
      );

      // 2) Latched & visible tools must be strictly []
      const latchedTools = host.state.getLatchedTools(sessionId);
      const visibleTools = host.getVisibleTools(agent);

      // 3) Session projection & client Dock ViewModel must be strictly null
      const projected = host.projectSession(sessionId);
      const dockVmFromProjection = buildDockViewModel(projected);
      const syntheticLowTierProjection: BerryDockProjection = {
        runId: `idle-${turn}`,
        tier,
        state: 'IDLE',
        objectiveRevision: 1,
        workspaceTreeEpoch: 0,
        activeUnitId: null,
        provenReqs: 0,
        totalReqs: 0,
        staleOracles: 0,
      };
      const dockVmSynthetic = buildDockViewModel(syntheticLowTierProjection);

      // 4) Firewall guard / pre-execute / execute hook pass-through for T0 read & T1 local edit
      const toolName = isT0 ? 'read' : 'edit';
      const toolArgs = isT0 ? { file_path: 'README.md' } : { file_path: turn % 4 === 1 ? 'src/app.ts' : 'src/util.ts' };
      const hookOutcome = await host.runToolGuardChain(toolName, toolArgs, { sessionId, workspaceRoot: repoRoot, agent });

      const elapsedMs = performance.now() - t0;
      latenciesMs.push(elapsedMs);

      expect(promptText).toBe('');
      expect(Buffer.byteLength(promptText, 'utf8')).toBe(0);
      expect(directCapsule).toBe('');
      expect(latchedTools).toEqual([]);
      expect(visibleTools).toEqual(['berry_plan']); // 无 run 时仅露出自举入口（5628c44）
      expect(projected).toBeNull();
      expect(dockVmFromProjection).toBeNull();
      expect(dockVmSynthetic).toBeNull();
      expect(shouldRenderBerryDock(syntheticLowTierProjection)).toBe(false);
      expect(hookOutcome.guardDecision).toBeUndefined();
      expect(hookOutcome.preExecuteDecision).toBeUndefined();
      expect(hookOutcome.result?.isError).toBe(false);
    }

    // Verify /berry status in T0/T1 also never lazily creates state.db
    const statusText = await host.runCommand('berry', 'status', { sessionId: 'sess-t0-0', workspaceRoot: repoRoot });
    expect(statusText).toContain('IDLE');

    // Verify zero external state.db files exist anywhere under dshHome
    expect(existsSync(expectedDbPath)).toBe(false);
    expect(findFilesByName(dshHome, 'state.db')).toEqual([]);
    expect(host.state.stores.size).toBe(0);

    // Compute P50 & P99 hook latency across all 300 measured turns (under 58-worker CI load, P50 < 1.0ms and P99 < 5.0ms; isolated P99 < 1.0ms is gated by test:ablation)
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50Ms = sorted[Math.floor(sorted.length * 0.5)]!;
    const p99Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1);
    const p99Ms = sorted[p99Idx]!;
    expect(p50Ms).toBeLessThan(machineBudget(1.0));
    expect(p99Ms).toBeLessThan(machineBudget(5.0));
  });
});

// =============================================================================
// Suite 2: KV-Cache Prefix Stability Invariant
// =============================================================================

describe('Suite 2: KV-Cache Prefix Stability Invariant', () => {
  async function driveMultiStateRun(tier: 2 | 3): Promise<{
    readonly observedStates: readonly RunState[];
    readonly observedLatchedPerState: readonly (readonly string[])[];
    readonly observedVisiblePerState: readonly (readonly string[])[];
  }> {
    const { repoRoot, dshHome } = createTempGitWorkspace(`berry-s2-t${tier}-`, {
      'src/feature.ts': 'export const compute = (x: number) => x * 2;\n',
      'tests/feature.test.mjs': 'console.log("ok");\n',
    });
    const host = createHarnessHost({ dshHome, runAnalyzers: false });
    host.service.registerVerifier(makePassingVerifier(['src/feature.ts', 'tests/feature.test.mjs']));

    const sessionId = `kv-session-t${tier}`;
    const rootAgent: DshAgent = { id: `root-agent-t${tier}`, sessionId, parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent: rootAgent };

    if (tier === 3) {
      host.setWorkflowHandler((opts) => {
        if (opts.meta.name.includes('preflight')) {
          for (let i = 1; i <= 3; i += 1) {
            host.emit('session/event', { type: 'tool/executed', agentId: `pf-contexteco620-reader-${i}`, toolName: 'read', payload: { callId: `pf-contexteco620-read-${i}` } });
          }
          return {
            id: 'wf-preflight-kv',
            agentsStarted: 4,
            result: Promise.resolve({
              codebaseSummary: 'Clean workspace for KV test',
              candidateRequirements: [],
              autoResolvedDecisions: [],
              blockingQuestions: [],
            }),
          };
        }
        return {
          id: 'wf-assess-kv',
          agentsStarted: 2,
          result: Promise.resolve({ verdict: 'CONTINUE', requirementAudit: [] }),
        };
      });
    }

    const expectedTools = tier === 2 ? ['berry_plan', 'berry_step'] : ['berry_plan', 'berry_step', 'berry_recall'];
    const observedStates: RunState[] = [];
    const observedLatchedPerState: (readonly string[])[] = [];
    const observedVisiblePerState: (readonly string[])[] = [];

    const recordStateCheckpoint = (expectedState: RunState): void => {
      const summary = host.service.getActiveRunSummary(sessionId);
      expect(summary).not.toBeNull();
      expect(summary!.state).toBe(expectedState);

      const latched = [...host.state.getLatchedTools(sessionId)];
      const visible = [...host.getVisibleTools(rootAgent)];
      expect(latched).toEqual(expectedTools);
      expect(visible).toEqual(expectedTools);

      // Attempt adversarial mid-run tier re-latching: unidirectional latch must reject changes
      const oppositeTier: RunTier = tier === 2 ? 3 : 2;
      const reLatched = host.state.latchSessionRun(sessionId, summary!.runId, repoRoot, oppositeTier);
      expect([...reLatched.latchedTools]).toEqual(expectedTools);
      expect([...host.getVisibleTools(rootAgent)]).toEqual(expectedTools);

      observedStates.push(summary!.state);
      observedLatchedPerState.push(latched);
      observedVisiblePerState.push(visible);
    };

    // 1. IDLE -> SCOPING
    const startText = await host.runCommand('berry', tier === 3 ? 'ultracode KV prefix stability T3' : 'KV prefix stability T2', execCtx);
    expect(startText).toContain(`Started T${tier} run`);
    recordStateCheckpoint('SCOPING');

    if (tier === 3) {
      const preRes = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
      expect(preRes.isError).toBe(false);
      const clarRes = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
      expect(clarRes.isError).toBe(false);
    } else {
      const preRes = await host.callBerryTool('berry_plan', {
        action: 'preflight', evidence: ['The fixture defines double(value) and its expected result'], blockingQuestions: [],
      }, execCtx);
      expect(preRes.isError, String(preRes.content)).toBe(false);
      expect(parseJsonObject(preRes.content)).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    }

    // 2. SCOPING -> EXECUTING
    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Compute double value accurately' }],
        units: [
          {
            unitId: 'U1',
            kind: 'task',
            seq: 1,
            wave: 1,
            isSketch: false,
            title: 'Implement compute',
            reqIds: ['REQ-1'],
            allowedWriteGlobs: ['src/feature.ts'],
          },
        ],
        oracles: [
          {
            oracleId: 'ORC-1',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: [process.execPath, 'tests/feature.test.mjs'],
            lockedTestPaths: ['tests/feature.test.mjs'],
          },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    recordStateCheckpoint('EXECUTING');

    // 3. EXECUTING -> VERIFYING (claim + submit single unit, remains in VERIFYING)
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U1' }, execCtx)).isError).toBe(false);
    const sub1 = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U1', changedPaths: ['src/feature.ts'] }, execCtx);
    expect(sub1.isError).toBe(false);
    recordStateCheckpoint('VERIFYING');

    // 4. VERIFYING -> PAUSED
    const pauseOut = await host.runCommand('berry', 'pause', execCtx);
    expect(pauseOut).toContain('VERIFYING -> PAUSED');
    recordStateCheckpoint('PAUSED');

    // 5. PAUSED -> EXECUTING
    const resumeOut = await host.runCommand('berry', 'resume', execCtx);
    expect(resumeOut).toContain('PAUSED -> EXECUTING');
    recordStateCheckpoint('EXECUTING');
    const liveStore = host.state.stores.get(repoRoot)!;
    liveStore.upsertUnits(liveStore.getActiveRun(repoRoot)!.runId, [{ unitId: 'U2', parentId: null, kind: 'task', seq: 2, wave: 1, isSketch: false, title: 'Second cycle', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/feature.ts'], retryRung: 0, status: 'pending', commitSha: null }]);

    // 6. EXECUTING -> VERIFYING (second cycle)
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U2' }, execCtx)).isError).toBe(false);
    writeFileSync(join(repoRoot, 'src/feature.ts'), 'export const feature = () => "v2";\n', 'utf8');
    const sub2 = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U2', changedPaths: ['src/feature.ts'] }, execCtx);
    expect(sub2.isError).toBe(false);
    recordStateCheckpoint('VERIFYING');

    return { observedStates, observedLatchedPerState, observedVisiblePerState };
  }

  it('keeps latched visible tools completely invariant across SCOPING -> EXECUTING -> VERIFYING -> PAUSED -> EXECUTING -> VERIFYING for both T2 and T3', async () => {
    const expectedSequence: readonly RunState[] = ['SCOPING', 'EXECUTING', 'VERIFYING', 'PAUSED', 'EXECUTING', 'VERIFYING'];

    const t2 = await driveMultiStateRun(2);
    expect(t2.observedStates).toEqual(expectedSequence);
    for (let i = 0; i < expectedSequence.length; i += 1) {
      expect(t2.observedLatchedPerState[i]).toEqual(['berry_plan', 'berry_step']);
      expect(t2.observedVisiblePerState[i]).toEqual(['berry_plan', 'berry_step']);
    }

    const t3 = await driveMultiStateRun(3);
    expect(t3.observedStates).toEqual(expectedSequence);
    for (let i = 0; i < expectedSequence.length; i += 1) {
      expect(t3.observedLatchedPerState[i]).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
      expect(t3.observedVisiblePerState[i]).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    }
  });

  it('produces byte-for-byte identical ContextPrewarmerEngine.compileSliceReuseCatalog(runId) across 5 consecutive fresh subagent dispatches within the same Slice (<= 1,200 B)', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-s2-catalog-', {
      'src/shared/hash.ts': 'export function stableHash(input: string): string { return input; }\nexport interface HashOpts { salt: string }\n',
      'src/shared/date.ts': 'export function formatIso(ms: number): string { return new Date(ms).toISOString(); }\n',
      'src/slice1/task0.ts': 'export const t0 = 0;\n',
      'src/slice1/task1.ts': 'export const t1 = 1;\n',
      'src/slice1/task2.ts': 'export const t2 = 2;\n',
      'src/slice1/task3.ts': 'export const t3 = 3;\n',
      'src/slice1/task4.ts': 'export const t4 = 4;\n',
    });

    const host = createHarnessHost({ dshHome });
    const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
    openStores.push(store);
    host.state.stores.set(repoRoot, store);

    const runId = 'run-kv-slice-1';
    const rootSessionId = 'root-kv-slice';
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: rootSessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: 'Build slice 1 with shared L1 catalog',
      baseCommitSha: 'a'.repeat(40),
    });
    host.state.latchSessionRun(rootSessionId, runId, repoRoot, 3);

    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
    const recorded = prewarmer.recordGreenExports(repoRoot, ['src/shared/hash.ts', 'src/shared/date.ts']);
    expect(recorded.length).toBeGreaterThanOrEqual(3);

    const rootAgent: DshAgent = { id: 'root-orchestrator', sessionId: rootSessionId, parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
    const rootPromptBefore = host.renderPromptContext(rootAgent);

    const catalogs: string[] = [];
    const catalogBuffers: Buffer[] = [];
    const embeddedCatalogBlocks: string[] = [];

    for (let i = 0; i < 5; i += 1) {
      // Interleave non-primitive ledger noise between subagent dispatches; L1 reuse catalog must stay frozen byte-for-byte
      store.upsertLedgerNote(repoRoot, {
        noteId: `decision-noise-${i}`,
        kind: 'decision',
        scopePath: `src/slice1/task${i}.ts`,
        title: `Decision ${i}`,
        summary: `Non-primitive decision note #${i} should never alter L1 shared_primitive reuse catalog`,
        status: 'active',
      });

      const catalog = prewarmer.compileSliceReuseCatalog(runId);
      const catalogBuf = Buffer.from(catalog, 'utf8');
      expect(catalogBuf.length).toBeGreaterThan(0);
      expect(catalogBuf.length).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
      catalogs.push(catalog);
      catalogBuffers.push(catalogBuf);

      const dispatch = await dispatchFreshSubagent(
        host.ctx,
        { state: host.state, prewarmer },
        {
          runId,
          unitId: `S1-T${i}`,
          phase: 'execution',
          touchedPaths: [`src/slice1/task${i}.ts`],
          mechanical: false,
          prompt: `Execute Slice 1 task #${i}`,
          parentAgent: rootAgent,
          repoRoot,
        },
      );
      expect(dispatch.prewarmBytes).toBeLessThanOrEqual(SUBAGENT_PREWARM_MAX_BYTES);

      const sentPrompt = host.subagentPrompts[host.subagentPrompts.length - 1]!;
      const catalogMatch = /^\[L1 Reuse Catalog\]\n([\s\S]*?)(?:\n\n\[Prewarm Context\]|\n\nExecute Slice 1)/m.exec(sentPrompt);
      expect(catalogMatch?.[1]).toBe(catalog);
      embeddedCatalogBlocks.push(catalogMatch![1]!);
    }

    expect(catalogs).toHaveLength(5);
    const baselineCatalog = catalogs[0]!;
    const baselineBuf = catalogBuffers[0]!;
    for (let i = 1; i < 5; i += 1) {
      expect(catalogs[i]).toBe(baselineCatalog);
      expect(Buffer.compare(catalogBuffers[i]!, baselineBuf)).toBe(0);
      expect(embeddedCatalogBlocks[i]).toBe(baselineCatalog);
    }

    // Root agent prompt context remains completely unpolluted by subagent prewarm packs
    expect(host.renderPromptContext(rootAgent)).toBe(rootPromptBefore);
  });

  it('enforces interpolate: false on systemPrompt.context, default capsule <= 260 B, verbose <= 420 B, and subagents strictly 0 B', () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-s2-prompt-', {
      'src/index.ts': 'export const v = 1;\n',
    });

    const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
    openStores.push(store);
    const state = new BerrycodeRuntimeState();
    state.stores.set(repoRoot, store);
    const service = new BerrycodeServiceImpl(state);

    const runId = 'run-prompt-cap';
    const rootSessionId = 'root-prompt-session';
    const childSessionId = 'child-prompt-session';
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: rootSessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: 'Prompt cap and interpolate check',
      baseCommitSha: 'b'.repeat(40),
    });
    // Set an adversarial unitId with template-interpolation syntax and long multi-byte suffix
    const longUnitId = `U-\${process.env.SECRET}-{{template_var}}-${'单元🚀'.repeat(40)}`;
    store.updateRunFields(runId, { activeUnitId: longUnitId, unitsDoneSinceAssess: 5 });
    state.latchSessionRun(rootSessionId, runId, repoRoot, 3);
    state.childToRootSession.set(childSessionId, rootSessionId);

    const capturedDefault: PromptContextSpec[] = [];
    const capturedVerbose: PromptContextSpec[] = [];

    const makePromptCtx = (sink: PromptContextSpec[]): DshContext => {
      const sp: DshSystemPromptService = {
        context: (opts) => {
          sink.push(opts);
        },
      };
      const c: DshContext = {
        systemPrompt: sp,
        get: (<T = unknown>(k: string) => (k === 'systemPrompt' ? sp : undefined) as T | undefined) as DshContext['get'],
        inject: (deps, cb) => {
          if (deps.includes('systemPrompt')) void cb(c);
        },
        on: (() => undefined) as DshContext['on'],
        plugin: () => undefined,
      };
      return c;
    };

    attachPromptContextBridge(makePromptCtx(capturedDefault), service, state, { verboseCapsule: false });
    attachPromptContextBridge(makePromptCtx(capturedVerbose), service, state, { verboseCapsule: true });

    expect(capturedDefault).toHaveLength(1);
    expect(capturedVerbose).toHaveLength(1);

    const defaultSpec = capturedDefault[0]!;
    const verboseSpec = capturedVerbose[0]!;
    expect(defaultSpec.name).toBe('berrycode-capsule');
    expect(defaultSpec.interpolate).toBe(false);
    expect(verboseSpec.name).toBe('berrycode-capsule');
    expect(verboseSpec.interpolate).toBe(false);

    const rootAgent: DshAgent = { id: 'root-1', sessionId: rootSessionId, parentId: null };
    const defaultText = defaultSpec.text(rootAgent);
    const verboseText = verboseSpec.text(rootAgent);

    expect(defaultText.length).toBeGreaterThan(0);
    expect(defaultText).toContain('${process.env.SECRET}');
    expect(defaultText).toContain('{{template_var}}');
    expect(Buffer.byteLength(defaultText, 'utf8')).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
    expect(capsuleBytes(defaultText)).toBeLessThanOrEqual(260);
    expect(hasLoneSurrogate(defaultText)).toBe(false);

    expect(verboseText.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(verboseText, 'utf8')).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);
    expect(capsuleBytes(verboseText)).toBeLessThanOrEqual(420);
    expect(hasLoneSurrogate(verboseText)).toBe(false);

    // Also verify a normal-length unitId produces verbose hint and stays strictly within 420 B
    store.updateRunFields(runId, { activeUnitId: 'U-normal-1' });
    const normalDefault = defaultSpec.text(rootAgent);
    const normalVerbose = verboseSpec.text(rootAgent);
    expect(normalDefault).not.toContain('|hint=');
    expect(normalVerbose).toContain('|hint=');
    expect(Buffer.byteLength(normalDefault, 'utf8')).toBeLessThanOrEqual(260);
    expect(Buffer.byteLength(normalVerbose, 'utf8')).toBeLessThanOrEqual(420);

    // Subagents (parentId != null) must strictly receive 0 B regardless of session sharing or verbose flag
    const subagents: readonly DshAgent[] = [
      { id: 'sub-1', sessionId: rootSessionId, parentId: 'root-1' },
      { id: 'sub-2', sessionId: childSessionId, parentId: 'root-1' },
      { id: 'sub-nested', sessionId: childSessionId, parentId: 'sub-2' },
    ];
    for (const sub of subagents) {
      const defOut = defaultSpec.text(sub);
      const verbOut = verboseSpec.text(sub);
      expect(defOut).toBe('');
      expect(Buffer.byteLength(defOut, 'utf8')).toBe(0);
      expect(verbOut).toBe('');
      expect(Buffer.byteLength(verbOut, 'utf8')).toBe(0);
    }
  });
});

// =============================================================================
// Suite 3: All-Artifact Hard Byte-Cap Enforcement Matrix
// =============================================================================

describe('Suite 3: All-Artifact Hard Byte-Cap Enforcement Matrix', () => {
  it('strictly enforces every artifact byte cap and SQLite CHECK constraint under heavy adversarial payloads', async () => {
    // Prepare temp git repo with target file + 50 co-changed files + Curia docs + neighbor files
    const initialFiles: Record<string, string> = {
      'src/target/auth-core.ts': [
        'export function authenticateAdversarialSession(token: string, scope: string): boolean { return Boolean(token && scope); }',
        'export function verifyAdversarialSignature(payload: string, sig: string): boolean { return payload.length > 0 && sig.length > 0; }',
        'export interface AdversarialAuthPolicy { readonly maxAgeMs: number; readonly strictMode: boolean; }',
      ].join('\n') + '\n',
      'src/target/auth-neighbors.ts': Array.from(
        { length: 20 },
        (_, i) => `export function neighborHelper${i}(argA: string, argB: number): Promise<Record<string, unknown>> { return Promise.resolve({ argA, argB }); }`,
      ).join('\n') + '\n',
      'docs/ARCHITECTURE.md': '# Architecture Standard\nType: standard\nVersion: 1.2.0\nStatus: active\n\nBody.\n',
      '.agents/plans/auth/design.md': '# Auth Design\nType: spec\nVersion: 1.0.0\nStatus: active\n\nDesign.\n',
    };

    for (let i = 0; i < 50; i += 1) {
      const pad = String(i).padStart(2, '0');
      initialFiles[`src/cochange/module-${pad}.ts`] = `export const coChangedModule${pad} = ${i};\n`;
    }

    const { root, repoRoot, dshHome, headSha } = createTempGitWorkspace('berry-s3-caps-', initialFiles);

    // Commit a second revision touching target + all 50 co-changed files so `git log` returns 50 co-changed files
    writeRepoFile(
      repoRoot,
      'src/target/auth-core.ts',
      initialFiles['src/target/auth-core.ts']! + 'export const COCHANGE_REV = 2;\n',
    );
    for (let i = 0; i < 50; i += 1) {
      const pad = String(i).padStart(2, '0');
      writeRepoFile(repoRoot, `src/cochange/module-${pad}.ts`, `export const coChangedModule${pad} = ${i + 100};\n`);
    }
    execFileSync('git', ['add', '-A'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: co-change 50 modules with auth-core'], { cwd: repoRoot, stdio: 'ignore' });

    const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
    openStores.push(store);

    const runId = 'run-adversarial-caps';
    const sessionId = 'sess-adversarial-caps';
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: sessionId,
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 3,
      state: 'EXECUTING',
      originalObjective: 'Adversarial byte cap stress verification',
      baseCommitSha: headSha,
    });

    // Seed 100 large shared_primitive notes (each near 400-char ceiling with multi-byte UTF-8)
    for (let i = 0; i < 100; i += 1) {
      const pad = String(i).padStart(3, '0');
      const summary = `export async function sharedPrimitive_${pad}(ctx: AdversarialContext_${pad}): Promise<Result_${pad}> // ${'中文原语🔐'.repeat(45)}`.slice(0, 395);
      store.upsertLedgerNote(repoRoot, {
        noteId: `prim-${pad}`,
        kind: 'shared_primitive',
        scopePath: `packages/adversarial/deeply/nested/module-${pad}/primitive-${pad}.ts`,
        title: `sharedPrimitive_${pad}_with_very_long_identifier_name`,
        summary,
        status: 'active',
      });
    }

    // Seed 50 large FTS5 notes (decision / debt / ruling_precedent) all matching "adversarial" and "auth"
    const noteKinds: readonly LedgerNote['kind'][] = ['decision', 'debt', 'ruling_precedent'];
    for (let i = 0; i < 50; i += 1) {
      const pad = String(i).padStart(2, '0');
      const kind = noteKinds[i % noteKinds.length]!;
      const summary = `adversarial auth ledger note #${pad}: ${'边界安全约束与历史裁决说明🛡️'.repeat(24)}`.slice(0, 390);
      store.upsertLedgerNote(repoRoot, {
        noteId: `fts-note-${pad}`,
        kind,
        scopePath: `src/target/auth-note-${pad}.ts`,
        title: `Adversarial Auth Note ${pad}`,
        summary,
        ...(kind === 'debt' ? { ceiling: 'max 100 LOC', upgradePlan: 'Refactor module cleanly' } : {}),
        status: 'active',
      });
    }

    // -------------------------------------------------------------------------
    // Cap 1: compileCapsule default <= 260 B, verbose <= 420 B
    // -------------------------------------------------------------------------
    const adversarialCapsuleInput = {
      tier: 3 as const,
      state: 'VERIFYING' as const,
      objectiveRevision: 999_999,
      workspaceTreeEpoch: 888_888,
      activeUnitId: `U-adversarial-${'超长单元标识🔥'.repeat(120)}`,
      provenReqs: 1234,
      totalReqs: 5678,
      staleOracles: 42,
      assessDue: true,
      actionHint: `立即执行复验与评估🚀:${'这是一段故意制造的超长中文与多字节动作提示'.repeat(80)}`,
    };
    const defaultCapsule = compileCapsule(adversarialCapsuleInput, { verbose: false });
    const verboseCapsule = compileCapsule(adversarialCapsuleInput, { verbose: true });

    expect(Buffer.byteLength(defaultCapsule, 'utf8')).toBeLessThanOrEqual(260);
    expect(capsuleBytes(defaultCapsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
    expect(defaultCapsule.endsWith(']')).toBe(true);
    expect(hasLoneSurrogate(defaultCapsule)).toBe(false);

    expect(Buffer.byteLength(verboseCapsule, 'utf8')).toBeLessThanOrEqual(420);
    expect(capsuleBytes(verboseCapsule)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);
    expect(verboseCapsule.endsWith(']')).toBe(true);
    expect(hasLoneSurrogate(verboseCapsule)).toBe(false);

    // -------------------------------------------------------------------------
    // Cap 2: compileSliceReuseCatalog <= 1,200 B (under 100 large primitives)
    // -------------------------------------------------------------------------
    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
    const catalog = prewarmer.compileSliceReuseCatalog(runId);
    expect(catalog.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(catalog, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(capsuleBytes(catalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(hasLoneSurrogate(catalog)).toBe(false);

    // -------------------------------------------------------------------------
    // Cap 3: buildSubagentPack <= 2,200 B (with maxBytes: 999999!)
    // -------------------------------------------------------------------------
    const pack = await prewarmer.buildSubagentPack({
      repoRoot,
      runId,
      unitId: 'U-adversarial-auth-target',
      targetPaths: ['src/target/auth-core.ts'],
      maxBytes: 999_999,
    });
    const serializedPackBytes = Buffer.byteLength(JSON.stringify(pack), 'utf8');
    expect(pack.totalBytes).toBeLessThanOrEqual(2200);
    expect(serializedPackBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(pack.totalBytes).toBe(serializedPackBytes);
    expect(Buffer.byteLength(pack.reuseCatalog, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);

    // -------------------------------------------------------------------------
    // Cap 4: berry_recall(search) clamped to <= 1,536 B (with maxBytes: 999999!)
    // -------------------------------------------------------------------------
    const state = new BerrycodeRuntimeState();
    state.stores.set(repoRoot, store);
    state.latchSessionRun(sessionId, runId, repoRoot, 3);
    const service = new BerrycodeServiceImpl(state);
    const toolDefs = new Map<string, DshToolDefinition>();
    const toolCtx: DshContext = {
      tools: {
        register: (def) => {
          toolDefs.set(def.name, def);
        },
      },
      get: (() => undefined) as DshContext['get'],
      inject: () => undefined,
      on: (() => undefined) as DshContext['on'],
      plugin: () => undefined,
    };
    registerBerryTools(toolCtx, service, state);

    const recallTool = toolDefs.get('berry_recall')!;
    expect(recallTool).toBeDefined();

    const recallRes = await recallTool.execute(
      { action: 'search', query: 'adversarial', maxBytes: 999_999 },
      { token: 'tok-recall-adv', name: 'berry_recall', arguments: { action: 'search', query: 'adversarial', maxBytes: 999_999 }, sessionId, cwd: repoRoot },
    );
    expect(recallRes.isError).toBe(false);
    const recallPayload = parseJsonObject(recallRes.content);
    expect(recallPayload.ok).toBe(true);
    expect(recallPayload.limitBytes).toBe(1536);

    const returnedNotes = recallPayload.notes as readonly LedgerNote[];
    expect(returnedNotes.length).toBeGreaterThan(0);
    expect(returnedNotes.length).toBeLessThan(50);
    const summedNoteBytes = returnedNotes.reduce((acc, n) => acc + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0);
    expect(summedNoteBytes).toBeLessThanOrEqual(1536);

    // Also verify smaller caller cap is honored without exceeding 1,536 B
    const smallRecallRes = await recallTool.execute(
      { action: 'search', query: 'adversarial', maxBytes: 700 },
      { token: 'tok-recall-small', name: 'berry_recall', arguments: { action: 'search', query: 'adversarial', maxBytes: 700 }, sessionId, cwd: repoRoot },
    );
    expect(smallRecallRes.isError).toBe(false);
    const smallPayload = parseJsonObject(smallRecallRes.content);
    expect(smallPayload.limitBytes).toBe(700);
    const smallNoteBytes = (smallPayload.notes as readonly LedgerNote[]).reduce((acc, n) => acc + Buffer.byteLength(JSON.stringify(n), 'utf8'), 0);
    expect(smallNoteBytes).toBeLessThanOrEqual(700);

    // -------------------------------------------------------------------------
    // Cap 5: RecoveryBriefing JSON <= 1,536 B (with 200KB crash log + 100 dirty paths)
    // -------------------------------------------------------------------------
    const rawCrashLogPath = join(root, 'crash-200kb.log');
    const ringCrashLogPath = join(root, 'ring-logs', 'crash-ring.log');
    const secretChunk = [
      'ERROR crash-trace API_KEY="super-secret-value-123456" Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890',
      'sk-adversarialSecretKey9876543210 ghp_abcdefghijklmnopqrstuvwxyz123456',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
      `多字节崩溃日志行🚨 ${'X'.repeat(180)}`,
    ].join('\n') + '\n';
    const repeats = Math.ceil((210 * 1024) / Buffer.byteLength(secretChunk, 'utf8'));
    const crashLog200Kb = secretChunk.repeat(repeats);
    expect(Buffer.byteLength(crashLog200Kb, 'utf8')).toBeGreaterThanOrEqual(200 * 1024);

    writeFileSync(rawCrashLogPath, crashLog200Kb, 'utf8');
    writeRingLog(ringCrashLogPath, crashLog200Kb);
    const ringStat = statSync(ringCrashLogPath);
    expect(ringStat.size).toBeLessThanOrEqual(RING_LOG_HEAD_BYTES + RING_LOG_TAIL_BYTES + 64);

    // Create 100 dirty paths in repo (50 managed dirty files + 50 unmanaged WIP dirty files)
    const managedPaths: string[] = [];
    const preRunWipPaths: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const pad = String(i).padStart(2, '0');
      const managed = `src/managed/adversarial-dirty-managed-file-${pad}.ts`;
      const wip = `wip/unmanaged-adversarial-dirty-wip-file-${pad}.ts`;
      managedPaths.push(managed);
      preRunWipPaths.push(wip);
      writeRepoFile(repoRoot, managed, `export const managedCommitted${pad} = ${i};\n`);
      writeRepoFile(repoRoot, wip, `export const wipDirty${pad} = ${i};\n`);
    }
    // W97-F09 contract: only *tracked* managed dirty paths are restored to the restore
    // target; untracked managed artifacts are removed and reported via deletedPaths.
    // Track the 50 managed fixtures (WIP stays untracked), then dirty them so
    // `restoredPaths.length === 50` remains a meaningful managed-restore assertion.
    execFileSync('git', ['add', '--', ...managedPaths], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: track managed crash fixtures'], { cwd: repoRoot, stdio: 'ignore' });
    for (let i = 0; i < 50; i += 1) {
      const pad = String(i).padStart(2, '0');
      writeRepoFile(repoRoot, managedPaths[i]!, `export const managedDirty${pad} = ${i};\n`);
    }

    const lastEventsSummary = Array.from(
      { length: 30 },
      (_, i) => `event-${i}: crash with TOKEN=secret_tok_${i} and ${'长摘要'.repeat(30)}`,
    );

    const recoveryPlan = await recoverCrashNonDestructively({
      repoRoot,
      runId,
      state: 'EXECUTING',
      activeUnitId: 'U-crash-100-dirty',
      managedPaths,
      preRunWipPaths,
      logPath: rawCrashLogPath,
      lastEventsSummary,
    });

    const briefingJson = JSON.stringify(recoveryPlan.briefing);
    const briefingBytes = Buffer.byteLength(briefingJson, 'utf8');
    expect(recoveryPlan.crashRef).toBeTruthy();
    // W97-F09 语义 + W99 夹具修正：本用例的 50 个受管路径已纳入版本库（tracked）后弄脏，
    // 属"崩溃单元自己的半成品" → 恰好 50 条恢复到 HEAD；删除台账为 0（恢复与删除互斥）。
    expect(recoveryPlan.restoredPaths.length).toBe(50);
    expect(recoveryPlan.deletedPaths?.length ?? 0).toBe(0);
    expect(recoveryPlan.preservedWipPaths.length).toBe(50);
    expect(briefingBytes).toBeLessThanOrEqual(1536);
    expect(briefingBytes).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(briefingJson).not.toContain('super-secret-value-123456');
    expect(briefingJson).not.toContain('sk-adversarialSecretKey9876543210');
    expect(briefingJson).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(briefingJson).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(hasLoneSurrogate(briefingJson)).toBe(false);

    // -------------------------------------------------------------------------
    // Cap 6: SQLite ledger_notes CHECK rejects summary.length > 400
    // -------------------------------------------------------------------------
    // Boundary: exactly 400 chars succeeds (ASCII & CJK)
    expect(() =>
      store.upsertLedgerNote(repoRoot, {
        noteId: 'check-400-ascii-ok',
        kind: 'decision',
        scopePath: 'src/check.ts',
        title: 'Boundary 400 ASCII',
        summary: 'a'.repeat(400),
        status: 'active',
      }),
    ).not.toThrow();

    expect(() =>
      store.upsertLedgerNote(repoRoot, {
        noteId: 'check-400-cjk-ok',
        kind: 'decision',
        scopePath: 'src/check.ts',
        title: 'Boundary 400 CJK',
        summary: '中'.repeat(400),
        status: 'active',
      }),
    ).not.toThrow();

    // Adversarial: 401 chars (ASCII and CJK) must be rejected by SQLite CHECK (length(summary) <= 400)
    expect(() =>
      store.upsertLedgerNote(repoRoot, {
        noteId: 'check-401-ascii-fail',
        kind: 'decision',
        scopePath: 'src/check.ts',
        title: 'Overflow 401 ASCII',
        summary: 'a'.repeat(401),
        status: 'active',
      }),
    ).toThrow(/CHECK constraint failed/i);

    expect(() =>
      store.upsertLedgerNote(repoRoot, {
        noteId: 'check-401-cjk-fail',
        kind: 'decision',
        scopePath: 'src/check.ts',
        title: 'Overflow 401 CJK',
        summary: '中'.repeat(401),
        status: 'active',
      }),
    ).toThrow(/CHECK constraint failed/i);

    // Confirm rejected rows were never persisted, and also verify raw SQL UPDATE cannot bypass CHECK
    const persistedIds = new Set(store.listLedgerNotes(repoRoot).map((n) => n.noteId));
    expect(persistedIds.has('check-400-ascii-ok')).toBe(true);
    expect(persistedIds.has('check-400-cjk-ok')).toBe(true);
    expect(persistedIds.has('check-401-ascii-fail')).toBe(false);
    expect(persistedIds.has('check-401-cjk-fail')).toBe(false);

    // Raw SQL check on a separate standalone DB confirms CHECK on both INSERT and UPDATE
    const rawDbPath = join(root, 'raw-check-verify.db');
    const rawStore = SqliteStateStore.open({ dbPath: rawDbPath });
    rawStore.close();
    const rawDb = new DatabaseSync(rawDbPath);
    try {
      expect(() =>
        rawDb
          .prepare(
            "INSERT INTO ledger_notes (note_id,workspace_root,kind,scope_path,title,summary,status,updated_at) VALUES ('raw-fail','/ws','decision','src/a.ts','t',?,'active',1)",
          )
          .run('z'.repeat(401)),
      ).toThrow(/CHECK constraint failed/i);

      rawDb
        .prepare(
          "INSERT INTO ledger_notes (note_id,workspace_root,kind,scope_path,title,summary,status,updated_at) VALUES ('raw-ok','/ws','decision','src/a.ts','t',?,'active',1)",
        )
        .run('z'.repeat(400));

      expect(() =>
        rawDb.prepare("UPDATE ledger_notes SET summary=? WHERE note_id='raw-ok'").run('z'.repeat(401)),
      ).toThrow(/CHECK constraint failed/i);
    } finally {
      rawDb.close();
    }
  }, Math.round(harnessBudget(20000)));
});

// =============================================================================
// Suite 4: 50-Turn 4-Bucket Mutually Exclusive Token Metering Stress
// =============================================================================

describe('Suite 4: 50-Turn 4-Bucket Mutually Exclusive Token Metering Stress', () => {
  function createEventBusContext() {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const emit = (event: string, ...args: unknown[]): void => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    };
    const ctx: DshContext = {
      get: (() => undefined) as DshContext['get'],
      inject: () => undefined,
      on: ((event: string, listener: (...args: unknown[]) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {
          const cur = listeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        };
      }) as DshContext['on'],
      plugin: () => undefined,
    };
    return { ctx, emit };
  }

  it('maintains exact 4-bucket sum, zero reasoningTokens inflation, zero double-counting, and exact costUsd preservation across 50 adversarial turns', () => {
    const { ctx, emit } = createEventBusContext();
    const state = new BerrycodeRuntimeState();

    const runId = 'run-meter-50-turns';
    const rootSession = 'root-meter-session';
    const childSessions = ['child-sub-1', 'child-sub-2', 'child-sub-3'] as const;

    state.latchSessionRun(rootSession, runId, '/virtual/ws', 3);
    for (const childSid of childSessions) {
      state.childToRootSession.set(childSid, rootSession);
    }

    let accumulatedDeltas = 0;
    const snapshots: RunUsageSnapshot[] = [];

    const meter = attachSessionEventMeter(ctx, {
      resolveRunId: (sid) => state.sessionToRun.get(state.resolveRootSession(sid))?.runId ?? null,
      resolveCostUsd: (_buckets, ev) => {
        const c = ev.payload?.costUsd;
        return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : null;
      },
      onUsageUpdated: (rid, deltaTokens, snapshot) => {
        expect(rid).toBe(runId);
        accumulatedDeltas += deltaTokens;
        snapshots.push(snapshot);
      },
    });

    let expectedUncachedInput = 0;
    let expectedOutput = 0;
    let expectedCacheRead = 0;
    let expectedCacheWrite = 0;
    let expectedCostUsd = 0;

    for (let turn = 1; turn <= 50; turn += 1) {
      // Mix root turns (60%) and child subagent turns (40%); deliberately reuse `msg-${turn}` pattern across child & root tests
      const isChildTurn = turn % 5 === 0 || turn % 5 === 3;
      const sessionId = isChildTurn ? childSessions[turn % childSessions.length]! : rootSession;
      // Intentionally collide dedupId on turn 3 (child vs root turn 1) and turn 25 (child vs child turn 5)
      // to verify session-scoped dedup namespace isolation
      const dedupId = turn === 3 ? 'msg-1' : turn === 25 ? 'msg-5' : `msg-${turn}`;

      const finalUncached = 100 + turn * 7;
      const finalOutput = 40 + turn * 3;
      const finalCacheRead = 500 + turn * 11;
      const finalCacheWrite = 25 + turn * 2;
      const finalUsage = {
        uncachedInput: finalUncached,
        output: finalOutput,
        cacheRead: finalCacheRead,
        cacheWrite: finalCacheWrite,
        reasoningTokens: 100_000,
      };

      // Always inject streaming partial attempts (`final: false` / `status: 'streaming'`) with huge bogus numbers & 100k reasoningTokens
      emit('session/event', {
        type: 'assistant/attempt',
        sessionId,
        status: 'streaming',
        usage: { uncachedInput: 99_999, output: 88_888, cacheRead: 77_777, cacheWrite: 66_666, reasoningTokens: 100_000 },
        payload: { messageId: dedupId, final: false, costUsd: 99.99 },
      } satisfies DshSessionEvent);

      emit('session/event', {
        type: 'assistant/attempt',
        sessionId,
        usage: { uncachedInput: 55_555, output: 44_444, cacheRead: 33_333, cacheWrite: 22_222, reasoningTokens: 100_000 },
        payload: { messageId: dedupId, isFinal: false, costUsd: 55.55 },
      } satisfies DshSessionEvent);

      // Interleave unrelated session noise (must be ignored)
      if (turn % 10 === 0) {
        emit('session/event', {
          type: 'assistant/message',
          sessionId: 'unbound-session-noise',
          usage: { uncachedInput: 10_000, output: 10_000, cacheRead: 10_000, cacheWrite: 10_000, reasoningTokens: 100_000 },
          payload: { messageId: `noise-${turn}`, costUsd: 12.34 },
        } satisfies DshSessionEvent);
      }

      const mode = turn % 5;

      if (mode === 1) {
        // Pattern A: Retried finalized attempts (attempt 1 -> attempt 2) -> priced finalized assistant/message -> duplicate replay
        const cost1 = Number((turn * 0.001).toFixed(6));
        const cost2 = Number((turn * 0.0015).toFixed(6));
        const finalCost = Number((turn * 0.002).toFixed(6));

        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: 50, output: 10, cacheRead: 200, cacheWrite: 5, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, final: true, costUsd: cost1 },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: 80, output: 20, cacheRead: 350, cacheWrite: 15, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, final: true, costUsd: cost2 },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { messageId: dedupId, costUsd: finalCost },
        } satisfies DshSessionEvent);

        // Duplicate finalized replay with inflated numbers must be completely ignored
        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: { uncachedInput: 9999, output: 9999, cacheRead: 9999, cacheWrite: 9999, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, costUsd: 999.99 },
        } satisfies DshSessionEvent);

        expectedCostUsd += finalCost;
      } else if (mode === 2) {
        // Pattern B: Priced attempt -> UNPRICED finalized assistant/message -> must PRESERVE attempt's costUsd!
        const preservedCost = Number((turn * 0.003).toFixed(6));

        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: finalUncached - 10, output: finalOutput - 5, cacheRead: finalCacheRead, cacheWrite: finalCacheWrite, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, final: true, costUsd: preservedCost },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { messageId: dedupId }, // unpriced!
        } satisfies DshSessionEvent);

        // Late attempt after finalized message must also be ignored
        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: 7777, output: 7777, cacheRead: 7777, cacheWrite: 7777, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, final: true, costUsd: 777.77 },
        } satisfies DshSessionEvent);

        expectedCostUsd += preservedCost;
      } else if (mode === 3) {
        // Pattern C: Unpriced attempt -> Priced finalized assistant/message (on child subagent!) -> duplicate replay
        const msgCost = Number((turn * 0.0025).toFixed(6));

        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: 10, output: 10, cacheRead: 10, cacheWrite: 10, reasoningTokens: 100_000 },
          payload: { turnId: dedupId, final: true }, // unpriced attempt
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { turnId: dedupId, costUsd: msgCost },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { turnId: dedupId, costUsd: msgCost },
        } satisfies DshSessionEvent);

        expectedCostUsd += msgCost;
      } else if (mode === 4) {
        // Pattern D: Anonymous finalized attempt (no dedupId) replaced by anonymous assistant/message
        const anonAttemptCost = Number((turn * 0.0005).toFixed(6));
        const anonFinalCost = Number((turn * 0.0012).toFixed(6));

        emit('session/event', {
          type: 'assistant/attempt',
          sessionId,
          usage: { uncachedInput: 30, output: 15, cacheRead: 100, cacheWrite: 5, reasoningTokens: 100_000 },
          payload: { final: true, costUsd: anonAttemptCost },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { costUsd: anonFinalCost },
        } satisfies DshSessionEvent);

        expectedCostUsd += anonFinalCost;
      } else {
        // Pattern E (mode === 0): Completely unpriced finalized message (child subagent) + duplicate replay
        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: finalUsage,
          payload: { messageId: dedupId },
        } satisfies DshSessionEvent);

        emit('session/event', {
          type: 'assistant/message',
          sessionId,
          usage: { uncachedInput: 4444, output: 4444, cacheRead: 4444, cacheWrite: 4444, reasoningTokens: 100_000 },
          payload: { messageId: dedupId, costUsd: 444.44 },
        } satisfies DshSessionEvent);
      }

      expectedUncachedInput += finalUncached;
      expectedOutput += finalOutput;
      expectedCacheRead += finalCacheRead;
      expectedCacheWrite += finalCacheWrite;
    }

    const expectedTotal = expectedUncachedInput + expectedOutput + expectedCacheRead + expectedCacheWrite;
    const finalSnap = meter.getUsage(runId);

    // Exact 4-bucket mutually exclusive sums
    expect(finalSnap.uncachedInput).toBe(expectedUncachedInput);
    expect(finalSnap.output).toBe(expectedOutput);
    expect(finalSnap.cacheRead).toBe(expectedCacheRead);
    expect(finalSnap.cacheWrite).toBe(expectedCacheWrite);
    expect(finalSnap.totalTokens).toBe(expectedTotal);
    expect(finalSnap.totalTokens).toBe(
      finalSnap.uncachedInput + finalSnap.output + finalSnap.cacheRead + finalSnap.cacheWrite,
    );

    // Zero reasoningTokens inflation (50+ turns * 100,000 = 5,000,000+ reasoningTokens must contribute 0)
    expect(finalSnap.totalTokens).toBeLessThan(100_000);
    expect(accumulatedDeltas).toBe(expectedTotal);
    expect(snapshots.length).toBeGreaterThanOrEqual(50);

    // Exact costUsd preservation across mixed priced/unpriced/retried/replayed turns
    expect(finalSnap.pricingUnavailable).toBe(false);
    expect(finalSnap.costUsd).not.toBeNull();
    expect(finalSnap.costUsd!).toBeCloseTo(expectedCostUsd, 10);

    // Resetting run zeroes all 4 buckets and dedup caches cleanly
    meter.resetRun(runId);
    const afterReset = meter.getUsage(runId);
    expect(afterReset).toEqual({
      uncachedInput: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costUsd: 0,
      pricingUnavailable: false,
    });

    meter.dispose();
  });

  it('marks pricingUnavailable=true and costUsd=null when host lacks resolveCostUsd while preserving exact 4-bucket token metering', () => {
    const { ctx, emit } = createEventBusContext();
    const runId = 'run-unpriced-meter';

    const meter = attachSessionEventMeter(ctx, {
      resolveRunId: (sid) => (sid === 'sess-unpriced' ? runId : null),
    });

    for (let i = 1; i <= 10; i += 1) {
      emit('session/event', {
        type: 'assistant/attempt',
        sessionId: 'sess-unpriced',
        status: 'pending',
        usage: { uncachedInput: 500, output: 500, cacheRead: 500, cacheWrite: 500, reasoningTokens: 100_000 },
        payload: { messageId: `u-${i}`, final: false },
      } satisfies DshSessionEvent);

      emit('session/event', {
        type: 'assistant/message',
        sessionId: 'sess-unpriced',
        usage: { uncachedInput: 10, output: 20, cacheRead: 30, cacheWrite: 40, reasoningTokens: 100_000 },
        payload: { messageId: `u-${i}` },
      } satisfies DshSessionEvent);

      // Duplicate replay
      emit('session/event', {
        type: 'assistant/message',
        sessionId: 'sess-unpriced',
        usage: { uncachedInput: 999, output: 999, cacheRead: 999, cacheWrite: 999, reasoningTokens: 100_000 },
        payload: { messageId: `u-${i}` },
      } satisfies DshSessionEvent);
    }

    const snap = meter.getUsage(runId);
    expect(snap).toEqual({
      uncachedInput: 100,
      output: 200,
      cacheRead: 300,
      cacheWrite: 400,
      totalTokens: 1000,
      costUsd: null,
      pricingUnavailable: true,
    });

    meter.dispose();
  });
});
