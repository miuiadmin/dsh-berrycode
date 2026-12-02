import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CAPSULE_BYTE_LIMIT,
  CAPSULE_VERBOSE_BYTE_LIMIT,
  capsuleBytes,
  compileCapsule,
  type RunProjectionSummary,
  type RunState,
  type RunTier,
} from '../packages/core/src/index.js';
import type {
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  DshAgent,
  DshCommandsService,
  DshContext,
  DshEventOptions,
  DshPluginConfig,
  DshPreExecuteDecision,
  DshSessionEvent,
  DshSystemPromptService,
  DshToolDefinition,
  DshToolExecution,
  DshToolGuardDecision,
  DshToolResult,
  DshWorkflowEngine,
  DshWorkflowRun,
  HmrRetainedBucket,
} from '../packages/dsh-host/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');

interface BundledHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly apply: (ctx: DshContext, config?: DshPluginConfig) => BerrycodeServiceImpl;
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly acquireRetainedState: (pluginKey?: string) => HmrRetainedBucket;
  readonly MAX_STOP_INTERVENTIONS: number;
  readonly BERRYCODE_PROJECTION_ID: 'dsh-berrycode';
  readonly attachPromptContextBridge: (
    ctx: DshContext,
    service: BerrycodeServiceImpl,
    state: BerrycodeRuntimeState,
    config: DshPluginConfig,
  ) => (() => void) | void;
}

interface DockAction {
  readonly id: 'pause' | 'resume' | 'status' | 'assess';
  readonly label: string;
  readonly command: string;
}

interface DockDescriptor {
  readonly kind: 'berrycode-dock';
  readonly slot: 'conversation.input.dock';
  readonly runId: string;
  readonly singleLine: true;
  readonly viewModel: {
    readonly visible: true;
    readonly tone: 'running' | 'verifying' | 'paused' | 'scoping';
    readonly badge: string;
    readonly text: string;
    readonly actions: readonly DockAction[];
  };
  readonly onAction: (actionId: DockAction['id']) => void;
}

interface DockSlotReg {
  readonly id: string;
  readonly slot: 'conversation.input.dock';
  readonly render: (props?: { readonly sessionId?: string }) => DockDescriptor | null;
}

interface ClientPluginContext {
  readonly connection: {
    readonly getSessionProjection: (sessionId: string | undefined, key: string) => unknown;
    readonly sendCommand: (sessionId: string | undefined, command: string) => void;
  };
  readonly conversation: {
    readonly registerInputDock: (reg: DockSlotReg) => () => void;
    readonly submitCommand: (command: string) => void;
  };
  readonly get: <T = unknown>(serviceName: string) => T | undefined;
}

interface BundledClientModule {
  readonly name: string;
  readonly DOCK_SLOT_NAME: 'conversation.input.dock';
  readonly PROJECTION_KEY: 'dsh-berrycode';
  readonly inject: readonly string[];
  readonly apply: (ctx: ClientPluginContext) => void;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly buildDockViewModel: (projection: unknown) => unknown;
  readonly formatDockStatusText: (projection: unknown) => string;
}

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type PreExecuteListener = (
  exec: DshToolExecution,
  next?: () => DshPreExecuteDecision | Promise<DshPreExecuteDecision>,
) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;

interface CapturedPromptContext {
  readonly name: string;
  readonly order?: number;
  readonly interpolate?: boolean;
  readonly text: (agent?: DshAgent) => string;
}

interface RegisteredProjectionSpec {
  readonly id: string;
  readonly name?: string;
  readonly project: (session: unknown) => Readonly<RunProjectionSummary> | null;
}

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface ParsedDisplayState {
  readonly tier: number;
  readonly state: RunState;
  readonly objectiveRevision: number;
  readonly workspaceTreeEpoch: number;
  readonly activeUnitId: string | null;
  readonly provenReqs: number;
  readonly totalReqs: number;
  readonly staleOracles: number;
  readonly assessDue: boolean;
}

interface IntegratedHarness {
  readonly ctx: DshContext;
  readonly service: BerrycodeServiceImpl;
  readonly state: BerrycodeRuntimeState;
  readonly submittedDockCommands: string[];
  readonly pushedProjections: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Readonly<RunProjectionSummary> | null }>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  firePreExecute: (exec: DshToolExecution) => Promise<DshPreExecuteDecision>;
  fireTurnStopping: (agent: DshAgent) => Promise<void>;
  readCapsule: (agent?: DshAgent) => string;
  readProjection: (session: unknown) => Readonly<RunProjectionSummary> | null;
  renderDock: (sessionId: string) => DockDescriptor | null;
  dispose: () => void;
}

let bundledHost!: BundledHostModule;
let bundledClient!: BundledClientModule;

const tempRoots: string[] = [];
const activeHarnesses: IntegratedHarness[] = [];

function resetRetainedBucket(): void {
  if (!bundledHost) return;
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[
    bundledHost.HMR_RETAINER_SYMBOL
  ];
  const bucket = retainerMap?.get(bundledHost.name);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(bundledHost.name);
  }
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function gitRun(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Stress Eval',
      GIT_AUTHOR_EMAIL: 'stress-eval@berry.local',
      GIT_COMMITTER_NAME: 'Berry Stress Eval',
      GIT_COMMITTER_EMAIL: 'stress-eval@berry.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitWorkspace(
  prefix: string,
  initialFiles: Record<string, string>,
): { readonly root: string; readonly repoRoot: string; readonly dshHome: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  gitRun(repoRoot, ['init', '-b', 'main']);
  gitRun(repoRoot, ['config', 'user.name', 'Berry Stress Eval']);
  gitRun(repoRoot, ['config', 'user.email', 'stress-eval@berry.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    writeRepoFile(repoRoot, rel, content);
  }
  gitRun(repoRoot, ['add', '-A']);
  gitRun(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  return { root, repoRoot, dshHome };
}

function parseJsonBody(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

function parseCapsuleText(capsule: string): ParsedDisplayState {
  const m =
    /^\[BERRY T(\d)\|(IDLE|SCOPING|EXECUTING|VERIFYING|PAUSED)\|r(\d+)\|e(\d+)\|u=([^|]+)\|req=(\d+)\/(\d+)\|stale=(\d+)\|assess=(due|ok)(?:\|hint=.*)?\]$/.exec(
      capsule,
    );
  expect(m, `Unexpected capsule format: ${capsule}`).not.toBeNull();
  return {
    tier: Number(m![1]),
    state: m![2] as RunState,
    objectiveRevision: Number(m![3]),
    workspaceTreeEpoch: Number(m![4]),
    activeUnitId: m![5] === '-' ? null : m![5]!,
    provenReqs: Number(m![6]),
    totalReqs: Number(m![7]),
    staleOracles: Number(m![8]),
    assessDue: m![9] === 'due',
  };
}

function parseDockText(text: string): ParsedDisplayState & { readonly pauseReason: string | null } {
  const segments = text.split(' · ');
  expect(segments.length, `Unexpected dock text: ${text}`).toBeGreaterThanOrEqual(5);
  const tierMatch = /^T(\d)$/.exec(segments[0]!);
  const state = segments[1] as RunState;
  const revEpochMatch = /^r(\d+)\/e(\d+)$/.exec(segments[2]!);
  const reqMatch = /^req (\d+)\/(\d+)$/.exec(segments[3]!);
  const unitMatch = /^unit (.+)$/.exec(segments[4]!);

  expect(tierMatch, `Bad tier segment in dock: ${text}`).not.toBeNull();
  expect(revEpochMatch, `Bad r/e segment in dock: ${text}`).not.toBeNull();
  expect(reqMatch, `Bad req segment in dock: ${text}`).not.toBeNull();
  expect(unitMatch, `Bad unit segment in dock: ${text}`).not.toBeNull();

  let staleOracles = 0;
  let pauseReason: string | null = null;
  let assessDue = false;
  for (const extra of segments.slice(5)) {
    const staleMatch = /^stale (\d+)$/.exec(extra);
    if (staleMatch) {
      staleOracles = Number(staleMatch[1]);
      continue;
    }
    const pauseMatch = /^paused: (.+)$/.exec(extra);
    if (pauseMatch) {
      pauseReason = pauseMatch[1]!;
      continue;
    }
    if (extra === 'assess due') {
      assessDue = true;
      continue;
    }
    throw new Error(`Unexpected extra dock segment "${extra}" in "${text}"`);
  }

  return {
    tier: Number(tierMatch![1]),
    state,
    objectiveRevision: Number(revEpochMatch![1]),
    workspaceTreeEpoch: Number(revEpochMatch![2]),
    activeUnitId: unitMatch![1] === '-' ? null : unitMatch![1]!,
    provenReqs: Number(reqMatch![1]),
    totalReqs: Number(reqMatch![2]),
    staleOracles,
    assessDue,
    pauseReason,
  };
}

async function createIntegratedHarness(config: DshPluginConfig = {}): Promise<IntegratedHarness> {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const promptContexts: CapturedPromptContext[] = [];
  const effectCleanups: Array<() => void> = [];
  const pushedProjections: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Readonly<RunProjectionSummary> | null }> = [];
  let registeredProjection: RegisteredProjectionSpec | undefined;
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };
  const workflowEngine: DshWorkflowEngine = {
    start: vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts)),
  };

  const goals = {
    create: vi.fn(async (opts: { readonly objective: string }) => ({ id: 'goal-1', revision: 1, objective: opts.objective })),
    get: vi.fn(() => undefined),
    update: vi.fn(() => undefined),
  };

  const systemPrompt: DshSystemPromptService = {
    context: (spec) => {
      promptContexts.push(spec);
      return () => {
        const idx = promptContexts.indexOf(spec);
        if (idx >= 0) promptContexts.splice(idx, 1);
      };
    },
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

  const agents = { get: () => undefined, list: () => [], bySession: () => undefined };

  const sessionProjections = {
    register: async (spec: RegisteredProjectionSpec) => {
      registeredProjection = spec;
      return () => {
        if (registeredProjection === spec) registeredProjection = undefined;
      };
    },
    appendPluginRecord: async (session: unknown, kind: string, payload: Readonly<RunProjectionSummary> | null) => {
      pushedProjections.push({ session, kind, payload });
    },
  };

  const services: Record<string, unknown> = {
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
      if (deps.every((d) => d in services)) void callback(ctx);
      return () => {};
    },
    on: (event: string, listener: (...args: unknown[]) => unknown, opts?: DshEventOptions) => {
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

  const service = bundledHost.apply(ctx, config);
  const state = bundledHost.acquireRetainedState(bundledHost.name).state;
  // Flush async sessionProjections.register microtask
  await Promise.resolve();
  await Promise.resolve();

  expect(registeredProjection?.id).toBe(bundledHost.BERRYCODE_PROJECTION_ID);
  expect(promptContexts).toHaveLength(1);
  expect(promptContexts[0]!.name).toBe('berrycode-capsule');
  expect(promptContexts[0]!.interpolate).toBe(false);

  // Mount real compiled browser client bundle (packages/dsh-host/lib/client.js)
  let mountedDockReg: DockSlotReg | undefined;
  const submittedDockCommands: string[] = [];
  const clientConnection = {
    getSessionProjection: (sessionId: string | undefined, key: string): unknown => {
      if (!sessionId || key !== bundledClient.PROJECTION_KEY || !registeredProjection) return null;
      return registeredProjection.project(sessionId);
    },
    sendCommand: (_sessionId: string | undefined, command: string): void => {
      submittedDockCommands.push(command);
    },
  };
  const clientConversation = {
    registerInputDock: (reg: DockSlotReg): (() => void) => {
      mountedDockReg = reg;
      return () => {
        if (mountedDockReg === reg) mountedDockReg = undefined;
      };
    },
    submitCommand: (command: string): void => {
      submittedDockCommands.push(command);
    },
  };
  const clientServices: Record<string, unknown> = {
    connection: clientConnection,
    conversation: clientConversation,
    '@deepseek-ai/dsh-client-connection': clientConnection,
    '@deepseek-ai/dsh-client-ui-conversation': clientConversation,
  };
  bundledClient.apply({
    connection: clientConnection,
    conversation: clientConversation,
    get: <T = unknown>(svcName: string): T | undefined => clientServices[svcName] as T | undefined,
  });
  expect(mountedDockReg?.slot).toBe('conversation.input.dock');

  const firePreExecute = async (exec: DshToolExecution): Promise<DshPreExecuteDecision> => {
    const listeners = [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[];
    let idx = 0;
    const runNext = async (): Promise<DshPreExecuteDecision> => {
      const fn = listeners[idx++];
      if (!fn) return undefined;
      const decision = await fn(exec, runNext);
      return decision;
    };
    return runNext();
  };

  const fireTurnStopping = async (agent: DshAgent): Promise<void> => {
    const listeners = [...(eventListeners.get('agent/turn-stopping') ?? [])] as Array<(a: DshAgent) => void | Promise<void>>;
    for (const fn of listeners) {
      await fn(agent);
    }
  };

  const callBerryTool = async (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ): Promise<DshToolResult> => {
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
    for (const guard of [...toolGuards]) {
      const g = guard(exec);
      if (g) return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: g.reason, info: g.info }) };
    }
    const pre = await firePreExecute(exec);
    if (pre?.kind === 'deny') {
      return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: pre.reason, info: pre.info }) };
    }
    const mws = [...(eventListeners.get('tools/execute') ?? [])] as ExecuteMiddleware[];
    let idx = 0;
    const nextMw = async (): Promise<DshToolResult> => {
      const mw = mws[idx++];
      return mw ? mw(exec, nextMw) : def.execute(args, exec);
    };
    return nextMw();
  };

  const harness: IntegratedHarness = {
    ctx,
    service,
    state,
    submittedDockCommands,
    pushedProjections,
    setWorkflowHandler: (fn) => { workflowHandler = fn; },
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
    callBerryTool,
    firePreExecute,
    fireTurnStopping,
    readCapsule: (agent) => promptContexts[0]!.text(agent),
    readProjection: (session) => registeredProjection!.project(session),
    renderDock: (sessionId) => mountedDockReg!.render({ sessionId }),
    dispose: () => {
      while (effectCleanups.length > 0) effectCleanups.pop()?.();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

interface ParityExpectation {
  readonly tier: RunTier;
  readonly state: Exclude<RunState, 'IDLE'>;
  readonly objectiveRevision: number;
  readonly workspaceTreeEpoch: number;
  readonly activeUnitId: string | null;
  readonly provenReqs: number;
  readonly totalReqs: number;
  readonly staleOracles: number;
  readonly assessDue: boolean;
  readonly pauseReason?: string | null;
}

const EXPECTED_TONES: Readonly<Record<Exclude<RunState, 'IDLE'>, DockDescriptor['viewModel']['tone']>> = {
  SCOPING: 'scoping',
  EXECUTING: 'running',
  VERIFYING: 'verifying',
  PAUSED: 'paused',
};

function assertLockstepParity(
  harness: IntegratedHarness,
  agent: DshAgent,
  label: string,
  expected: 'IDLE' | ParityExpectation,
): DockDescriptor | null {
  const capsule = harness.readCapsule(agent);
  const projection = harness.readProjection(agent.sessionId!);
  const dock = harness.renderDock(agent.sessionId!);

  if (expected === 'IDLE') {
    expect(capsule, `[${label}] capsule must be empty on IDLE`).toBe('');
    expect(capsuleBytes(capsule), `[${label}] capsule bytes must be 0 on IDLE`).toBe(0);
    expect(projection, `[${label}] projection must be null on IDLE`).toBeNull();
    expect(dock, `[${label}] compiled client.js dock must be null on IDLE`).toBeNull();
    return null;
  }

  // 1. Validate raw capsule bounds & exact parity with core compileCapsule()
  expect(capsuleBytes(capsule), `[${label}] pure-data capsule <= 260 B`).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);
  const directCompiled = compileCapsule({
    tier: expected.tier,
    state: expected.state,
    objectiveRevision: expected.objectiveRevision,
    workspaceTreeEpoch: expected.workspaceTreeEpoch,
    activeUnitId: expected.activeUnitId,
    provenReqs: expected.provenReqs,
    totalReqs: expected.totalReqs,
    staleOracles: expected.staleOracles,
    assessDue: expected.assessDue,
  });
  expect(capsule, `[${label}] prompt-context capsule matches compileCapsule`).toBe(directCompiled);

  // 2. Validate projection summary and compiled lib/client.js dock descriptor
  expect(projection, `[${label}] projection non-null`).not.toBeNull();
  expect(dock, `[${label}] compiled client.js dock non-null`).not.toBeNull();
  expect(dock!.singleLine, `[${label}] dock singleLine`).toBe(true);
  expect(dock!.slot, `[${label}] dock slot`).toBe('conversation.input.dock');
  expect(dock!.viewModel.badge, `[${label}] dock badge`).toBe(`Berry T${expected.tier}`);
  expect(dock!.viewModel.tone, `[${label}] dock tone`).toBe(EXPECTED_TONES[expected.state]);

  // 3. Parse both capsule & dock text and verify 100% 3-way field parity
  const parsedCapsule = parseCapsuleText(capsule);
  const parsedDock = parseDockText(dock!.viewModel.text);
  const projTuple: ParsedDisplayState = {
    tier: projection!.tier,
    state: projection!.state,
    objectiveRevision: projection!.objectiveRevision,
    workspaceTreeEpoch: projection!.workspaceTreeEpoch,
    activeUnitId: projection!.activeUnitId,
    provenReqs: projection!.provenReqs,
    totalReqs: projection!.totalReqs,
    staleOracles: projection!.staleOracles,
    assessDue: Boolean(projection!.assessDue),
  };
  const dockTuple: ParsedDisplayState = {
    tier: parsedDock.tier,
    state: parsedDock.state,
    objectiveRevision: parsedDock.objectiveRevision,
    workspaceTreeEpoch: parsedDock.workspaceTreeEpoch,
    activeUnitId: parsedDock.activeUnitId,
    provenReqs: parsedDock.provenReqs,
    totalReqs: parsedDock.totalReqs,
    staleOracles: parsedDock.staleOracles,
    assessDue: parsedDock.assessDue,
  };
  const expectedTuple: ParsedDisplayState = {
    tier: expected.tier,
    state: expected.state,
    objectiveRevision: expected.objectiveRevision,
    workspaceTreeEpoch: expected.workspaceTreeEpoch,
    activeUnitId: expected.activeUnitId,
    provenReqs: expected.provenReqs,
    totalReqs: expected.totalReqs,
    staleOracles: expected.staleOracles,
    assessDue: expected.assessDue,
  };

  expect(parsedCapsule, `[${label}] capsule matches expected`).toEqual(expectedTuple);
  expect(projTuple, `[${label}] projection matches expected`).toEqual(expectedTuple);
  expect(dockTuple, `[${label}] compiled client.js dock matches expected`).toEqual(expectedTuple);
  expect(parsedCapsule, `[${label}] capsule === projection`).toEqual(projTuple);
  expect(parsedCapsule, `[${label}] capsule === compiled dock`).toEqual(dockTuple);

  if (expected.state === 'PAUSED') {
    const expectedReason = expected.pauseReason ?? 'manual';
    expect(projection!.pauseReason, `[${label}] projection pauseReason`).toBe(expected.pauseReason ?? null);
    expect(parsedDock.pauseReason, `[${label}] dock pauseReason`).toBe(expectedReason);
    expect(dock!.viewModel.actions.map((a) => [a.id, a.command]), `[${label}] PAUSED dock actions`).toEqual([
      ['resume', '/berry resume'],
      ['status', '/berry status'],
    ]);
  } else if (expected.assessDue) {
    expect(dock!.viewModel.actions.map((a) => [a.id, a.command]), `[${label}] assessDue dock actions`).toEqual([
      ['pause', '/berry pause'],
      ['assess', '/berry assess'],
      ['status', '/berry status'],
    ]);
  } else {
    expect(dock!.viewModel.actions.map((a) => [a.id, a.command]), `[${label}] standard active dock actions`).toEqual([
      ['pause', '/berry pause'],
      ['status', '/berry status'],
    ]);
  }

  return dock;
}

beforeAll(async () => {
  expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be built').toBe(true);
  expect(existsSync(CLIENT_BUNDLE_PATH), 'packages/dsh-host/lib/client.js must be built').toBe(true);

  const hostSource = readFileSync(HOST_BUNDLE_PATH, 'utf8');
  const clientSource = readFileSync(CLIENT_BUNDLE_PATH, 'utf8');
  const unresolvedWorkspaceRe = /(?:from|import|require)\s*\(?["']@berrycode\/[^"']+["']\)?/g;
  expect(hostSource.match(unresolvedWorkspaceRe)).toBeNull();
  expect(clientSource.match(unresolvedWorkspaceRe)).toBeNull();
  expect(clientSource).not.toMatch(/from\s+["']node:/);
  expect(clientSource).not.toMatch(/require\s*\(\s*["']node:/);

  const cacheBust = Date.now();
  bundledHost = (await import(`${pathToFileURL(HOST_BUNDLE_PATH).href}?stress=${cacheBust}`)) as BundledHostModule;
  let loadedClient: { readonly id: string; readonly factory: (req: (id: string) => unknown) => BundledClientModule } | undefined;
  new Function('window', clientSource)({ __ModuleLoader__: { load(entry: typeof loadedClient) { loadedClient = entry; } } });
  expect(loadedClient?.id).toBe('dsh-berrycode');
  bundledClient = loadedClient!.factory(() => { throw new Error('unexpected external require'); });

  expect(bundledHost.name).toBe('dsh-berrycode');
  expect(typeof bundledHost.apply).toBe('function');
  expect(bundledClient.name).toBe('dsh-berrycode-client');
  expect(typeof bundledClient.apply).toBe('function');
});

afterEach(() => {
  while (activeHarnesses.length > 0) activeHarnesses.pop()?.dispose();
  resetRetainedBucket();
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe('Stop-Gate Loop-Termination & Capsule/Dock Parity Stress Suite (built lib/index.js & lib/client.js)', () => {
  it('Scenario 1: blocks premature T3 stops with actionable deficit hints and terminates cleanly at intervention cap without infinite loop', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-stop-s1-', {
      'src/billing.mjs': 'export function bill(amount) { return amount; }\n',
      'tests/billing.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
    });

    const harness = await createIntegratedHarness({ dshHome, runAnalyzers: false });
    const sessionId = 'sess-stop-s1';
    const rootInject = vi.fn(async () => undefined);
    const agent: DshAgent = { id: 'lead-s1', parentId: null, sessionId, workspaceRoot: repoRoot, cwd: repoRoot, inject: rootInject };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1. Start T3 Run (IDLE -> SCOPING)
    const startReply = await harness.runCommand('ultracode', 'Ship audited billing engine with stop-gate', execCtx);
    expect(startReply).toContain('Started T3 run');
    const store = harness.state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;
    expect(store.getActiveRun(repoRoot)!.state).toBe('SCOPING');

    // Premature update_goal(complete) while SCOPING is denied with ULTRACODE_ASSESSMENT_REQUIRED
    const scopingGoalDeny = await harness.firePreExecute({
      token: 'tok-goal-scope',
      name: 'update_goal',
      arguments: { action: 'complete', goal_id: 'goal-1', revision: 1 },
      sessionId,
      agent,
    });
    expect(scopingGoalDeny).toMatchObject({
      kind: 'deny',
      info: { code: 'ULTRACODE_ASSESSMENT_REQUIRED', runId, state: 'SCOPING' },
    });
    expect(scopingGoalDeny?.reason).toContain('berry_step(close)');

    // 2. Drive SCOPING -> EXECUTING cleanly via preflight + record_clarification + lock_plan
    harness.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        harness.emit('session/event', { type: 'tool/executed', agentId: `pf-stopgatean756-reader-${i}`, toolName: 'read', payload: { callId: `pf-stopgatean756-read-${i}` } });
      }
      return {
        id: 'wf-preflight-s1',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Billing module at src/billing.mjs.',
          candidateRequirements: [
            { id: 'REQ-1', kind: 'REQ', statement: 'Compute subtotal accurately', source: 'objective' },
            { id: 'REQ-2', kind: 'EDGE', statement: 'Reject negative billing amounts', source: 'objective' },
          ],
          autoResolvedDecisions: [{ topic: 'Runner', decision: 'node --test', evidence: 'tests/billing.test.mjs:1' }],
          blockingQuestions: [],
        }),
      };
    });
    expect((await harness.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)).isError).toBe(false);
    expect((await harness.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx)).isError).toBe(false);
    const lockRes = await harness.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Compute subtotal accurately' },
          { reqId: 'REQ-2', kind: 'EDGE', statement: 'Reject negative billing amounts' },
        ],
        units: [
          { unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Implement subtotal', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/billing.mjs'] },
          { unitId: 'u-2', kind: 'task', seq: 2, wave: 1, title: 'Validate non-negative', reqIds: ['REQ-2'], dependsOn: ['u-1'], allowedWriteGlobs: ['src/billing.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-billing', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/billing.test.mjs'], lockedTestPaths: ['tests/billing.test.mjs'] },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    expect(store.getActiveRun(repoRoot)!.state).toBe('EXECUTING');

    // 3. Premature update_goal(complete) during EXECUTING is blocked with uncovered requirement deficits
    const execGoalDeny = await harness.firePreExecute({
      token: 'tok-goal-exec',
      name: 'update_goal',
      arguments: { action: 'complete', goal_id: 'goal-1', revision: 1 },
      sessionId,
      agent,
    });
    expect(execGoalDeny).toMatchObject({
      kind: 'deny',
      info: { code: 'ULTRACODE_ASSESSMENT_REQUIRED', runId, state: 'EXECUTING' },
    });
    expect(execGoalDeny?.reason).toContain('ULTRACODE_ASSESSMENT_REQUIRED');
    expect(execGoalDeny?.reason).toContain('berry_step(close)');
    expect(execGoalDeny?.reason).toContain('REQ-1');
    expect(execGoalDeny?.reason).toContain('REQ-2');

    // Non-complete update_goal(edit) passes through
    expect(
      await harness.firePreExecute({
        token: 'tok-goal-edit',
        name: 'update_goal',
        arguments: { action: 'edit', goal_id: 'goal-1', revision: 1, objective: 'Refined' },
        sessionId,
        agent,
      }),
    ).toBeUndefined();

    // 4. Trigger repeated premature turn-stopping attempts across & beyond MAX_STOP_INTERVENTIONS cap
    const cap = bundledHost.MAX_STOP_INTERVENTIONS;
    expect(cap).toBe(2);

    // Attempt 1 (< cap): blocked with actionable deficit hint; intervention counter = 1; run stays EXECUTING
    await harness.fireTurnStopping(agent);
    expect(harness.state.turnStopInterventions.get(runId)).toBe(1);
    expect(rootInject).toHaveBeenCalledTimes(1);
    const firstMsg = String(rootInject.mock.calls[0]?.[0] ?? '');
    expect(firstMsg).toContain(`[BERRYCODE STOP_GATE 1/${cap}]`);
    expect(firstMsg).toContain(runId);
    expect(firstMsg).toContain('EXECUTING');
    expect(firstMsg).toContain('REQ-1');
    expect(firstMsg).toContain('REQ-2');
    expect(firstMsg).toContain('berry_step(close)');
    expect(store.getActiveRun(repoRoot)!.state).toBe('EXECUTING');

    // Attempt 2 (=== cap): cap reached -> forces PAUSED(UNCLOSED_RUN_STALL) with clear human-action banner
    await harness.fireTurnStopping(agent);
    expect(harness.state.turnStopInterventions.get(runId)).toBe(cap);
    expect(rootInject).toHaveBeenCalledTimes(2);
    const capMsg = String(rootInject.mock.calls[1]?.[0] ?? '');
    expect(capMsg).toContain('[BERRYCODE UNCLOSED_RUN_STALL]');
    expect(capMsg).toContain(`Run ${runId} forced into PAUSED`);
    expect(capMsg).toContain(`${cap}/${cap}`);
    expect(capMsg).toContain('/berry status');
    expect(capMsg).toContain('/berry resume');
    expect(capMsg).toContain('/berry abort');

    expect(store.getActiveRun(repoRoot)!.state).toBe('PAUSED');
    expect(harness.state.pauseReasons.get(runId)).toBe('UNCLOSED_RUN_STALL');
    const stallEvents = store.listEvents(runId).filter((e) => e.kind === 'transition');
    const lastTransition = JSON.parse(stallEvents[stallEvents.length - 1]!.payloadJson) as Record<string, unknown>;
    expect(lastTransition).toMatchObject({
      event: 'pause_or_stop',
      from: 'EXECUTING',
      to: 'PAUSED',
      reason: 'UNCLOSED_RUN_STALL',
      pauseReason: 'UNCLOSED_RUN_STALL',
      interventions: cap,
    });

    // Compiled browser Dock immediately surfaces PAUSED + UNCLOSED_RUN_STALL
    const pausedDock = harness.renderDock(sessionId);
    expect(pausedDock?.viewModel.tone).toBe('paused');
    expect(pausedDock?.viewModel.text).toContain('paused: UNCLOSED_RUN_STALL');

    // Attempts 3..6 (beyond cap): stop is gracefully allowed with ZERO extra interventions (no infinite loop!)
    for (let attempt = 3; attempt <= 6; attempt += 1) {
      await harness.fireTurnStopping(agent);
      expect(rootInject, `attempt #${attempt} must NOT inject again`).toHaveBeenCalledTimes(cap);
      expect(harness.state.turnStopInterventions.has(runId), `attempt #${attempt} keeps intervention map clean`).toBe(false);
      expect(store.getActiveRun(repoRoot)!.state).toBe('PAUSED');
    }
  });

  it('Scenario 2: guarantees immediate passthrough with zero DB reads and zero interventions for T0, T1, IDLE, PAUSED, ablated, and subagents (parentId != null)', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-stop-s2-', {
      'src/app.mjs': 'export const app = 1;\n',
      'tests/app.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
    });

    const harness = await createIntegratedHarness({ dshHome, runAnalyzers: false });

    // Seed a real T2 run, then cancel it cleanly to reach IDLE (cleared session binding) and also obtain a live SQLite store to spy on
    const idleSessionId = 'sess-idle-s2';
    const idleAgent: DshAgent = { id: 'lead-idle', parentId: null, sessionId: idleSessionId, workspaceRoot: repoRoot, inject: vi.fn(async () => undefined) };
    const idleCtx: ExecContext = { sessionId: idleSessionId, workspaceRoot: repoRoot, agent: idleAgent };
    expect(await harness.runCommand('berry', 'Temporary T2 task to cancel into IDLE', idleCtx)).toContain('Started T2 run');
    const store = harness.state.stores.get(repoRoot)!;
    const cancelledRunId = store.getActiveRun(repoRoot)!.runId;
    expect(await harness.runCommand('berry', 'cancel', idleCtx)).toContain('SCOPING -> IDLE');
    expect(harness.state.sessionToRun.has(idleSessionId)).toBe(false);

    const sentinelSpy = vi.spyOn(store, 'assertIntegritySentinel');
    const txSpy = vi.spyOn(store, 'runInShortTx');
    const resetDbSpies = (): void => {
      sentinelSpy.mockClear();
      txSpy.mockClear();
    };

    // 1. T0 (unbound session): zero DB reads, zero interventions, undefined passthrough
    resetDbSpies();
    const t0Inject = vi.fn(async () => undefined);
    const t0Agent: DshAgent = { id: 'agent-t0', parentId: null, sessionId: 'sess-t0', inject: t0Inject };
    expect(
      await harness.firePreExecute({
        token: 'tok-t0',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'g-t0', revision: 1 },
        sessionId: 'sess-t0',
        agent: t0Agent,
      }),
    ).toBeUndefined();
    await harness.fireTurnStopping(t0Agent);
    expect(t0Inject).not.toHaveBeenCalled();
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.size).toBe(0);

    // 2. T1 (latched tier=1 without SQLite store): zero DB reads, zero interventions, undefined passthrough
    resetDbSpies();
    harness.state.latchSessionRun('sess-t1', 'run-t1-ephemeral', '/tmp/berry-t1-no-store', 1);
    const t1Inject = vi.fn(async () => undefined);
    const t1Agent: DshAgent = { id: 'agent-t1', parentId: null, sessionId: 'sess-t1', inject: t1Inject };
    expect(
      await harness.firePreExecute({
        token: 'tok-t1',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'g-t1', revision: 1 },
        sessionId: 'sess-t1',
        agent: t1Agent,
      }),
    ).toBeUndefined();
    await harness.fireTurnStopping(t1Agent);
    expect(t1Inject).not.toHaveBeenCalled();
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.size).toBe(0);

    // 3. IDLE (naturally closed/cancelled session with binding cleared): zero DB reads, zero interventions, undefined passthrough
    resetDbSpies();
    const idleInject = vi.fn(async () => undefined);
    expect(
      await harness.firePreExecute({
        token: 'tok-idle-cleared',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'g-idle', revision: 1 },
        sessionId: idleSessionId,
        agent: { ...idleAgent, inject: idleInject },
      }),
    ).toBeUndefined();
    await harness.fireTurnStopping({ ...idleAgent, inject: idleInject });
    expect(idleInject).not.toHaveBeenCalled();
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.has(cancelledRunId)).toBe(false);

    // Start an active T3 Run on repoRoot for PAUSED, ablated, and subagent checks
    const activeSessionId = 'sess-active-s2';
    const activeInject = vi.fn(async () => undefined);
    const activeAgent: DshAgent = { id: 'lead', parentId: null, sessionId: activeSessionId, workspaceRoot: repoRoot, inject: activeInject };
    const activeCtx: ExecContext = { sessionId: activeSessionId, workspaceRoot: repoRoot, agent: activeAgent };
    expect(await harness.runCommand('ultracode', 'Active T3 run for stop passthrough checks', activeCtx)).toContain('Started T3 run');
    const activeRunId = store.getActiveRun(repoRoot)!.runId;

    // 4. Child Subagent (parentId: "lead") while root Run is ACTIVE: zero DB reads, zero interventions
    resetDbSpies();
    harness.state.childToRootSession.set('sess-child-s2', activeSessionId);
    const subInjectSameSess = vi.fn(async () => undefined);
    const subInjectChildSess = vi.fn(async () => undefined);
    await harness.fireTurnStopping({ id: 'sub-worker-1', parentId: 'lead', sessionId: activeSessionId, inject: subInjectSameSess });
    await harness.fireTurnStopping({ id: 'sub-worker-2', parentId: 'lead', sessionId: 'sess-child-s2', inject: subInjectChildSess });
    expect(subInjectSameSess).not.toHaveBeenCalled();
    expect(subInjectChildSess).not.toHaveBeenCalled();
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.has(activeRunId)).toBe(false);

    // 5. Ablated mode (ablated: true via /berry ablate on) while root Run is ACTIVE: zero DB reads, zero interventions, undefined passthrough
    expect(await harness.runCommand('berry', 'ablate on', activeCtx)).toContain('ablation mode: on');
    expect(harness.state.ablated).toBe(true);
    resetDbSpies();
    expect(
      await harness.firePreExecute({
        token: 'tok-ablated',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'g-abl', revision: 1 },
        sessionId: activeSessionId,
        agent: activeAgent,
      }),
    ).toBeUndefined();
    await harness.fireTurnStopping(activeAgent);
    expect(activeInject).not.toHaveBeenCalled();
    expect(sentinelSpy).not.toHaveBeenCalled();
    expect(txSpy).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.has(activeRunId)).toBe(false);

    // Turn ablation back off for PAUSED check
    expect(await harness.runCommand('berry', 'ablate off', activeCtx)).toContain('ablation mode: off');
    expect(harness.state.ablated).toBe(false);

    // 6. PAUSED run: turn-stopping returns immediate passthrough with zero interventions (and clears stale intervention counter)
    expect(await harness.runCommand('berry', 'pause', activeCtx)).toContain('SCOPING -> PAUSED');
    expect(store.getActiveRun(repoRoot)!.state).toBe('PAUSED');
    const pausedEventCountBefore = store.listEvents(activeRunId).length;
    harness.state.turnStopInterventions.set(activeRunId, 1);

    const pausedInject = vi.fn(async () => undefined);
    await harness.fireTurnStopping({ ...activeAgent, inject: pausedInject });
    await harness.fireTurnStopping({ ...activeAgent, inject: pausedInject });
    expect(pausedInject).not.toHaveBeenCalled();
    expect(harness.state.turnStopInterventions.has(activeRunId)).toBe(false);
    expect(store.getActiveRun(repoRoot)!.state).toBe('PAUSED');
    expect(store.listEvents(activeRunId)).toHaveLength(pausedEventCountBefore);
  });

  it('Scenario 3: maintains 100% lockstep parity between prompt-context capsule and projection + compiled lib/client.js Dock across all 5 FSM states', async () => {
    const { repoRoot, dshHome } = createTempGitWorkspace('berry-parity-s3-', {
      'src/a.mjs': 'export function modA() { return 1; }\nexport function modA2() { return 2; }\nexport function modA3() { return 3; }\n',
      'src/b.mjs': 'export function modB() { return 4; }\n',
      'tests/a.test.mjs': "import test from 'node:test';\ntest('a', () => {});\n",
      'tests/b.test.mjs': "import test from 'node:test';\ntest('b', () => {});\n",
    });

    const harness = await createIntegratedHarness({ dshHome, runAnalyzers: false, periodicAssessInterval: 4 });
    const sessionId = 'sess-parity-s3';
    const agent: DshAgent = { id: 'lead-s3', parentId: null, sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // Fast deterministic verifier reporting coveredPaths so real dep_index is populated on submit_unit
    harness.service.registerVerifier({
      id: 'parity-verifier',
      verify: async (input) => ({
        oracleId: input.oracleId,
        ok: true,
        exitCode: 0,
        durationMs: 2,
        passedCount: 1,
        failedCount: 0,
        skippedCount: 0,
        coveredPaths: input.oracleId === 'orc-a' ? ['src/a.mjs'] : ['src/b.mjs'],
        v8DiffCoverage: 1,
        summary: `verified ${input.oracleId}`,
      }),
    });

    // Checkpoint 1: IDLE (before run starts) -> BOTH empty / null
    assertLockstepParity(harness, agent, '1:IDLE(initial)', 'IDLE');

    // Checkpoint 2: IDLE -> SCOPING (/ultracode)
    const startReply = await harness.runCommand('ultracode', 'Lockstep capsule and browser dock parity across all 5 states', execCtx);
    expect(startReply).toContain('Started T3 run');
    const store = harness.state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    assertLockstepParity(harness, agent, '2:SCOPING', {
      tier: 3,
      state: 'SCOPING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 0,
      activeUnitId: null,
      provenReqs: 0,
      totalReqs: 0,
      staleOracles: 0,
      assessDue: false,
    });

    // Preflight + record_clarification + lock_plan (4 reqs, 4 units, 2 behavioral oracles)
    harness.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        harness.emit('session/event', { type: 'tool/executed', agentId: `pf-stopgatean1069-reader-${i}`, toolName: 'read', payload: { callId: `pf-stopgatean1069-read-${i}` } });
      }
      return {
        id: 'wf-preflight-s3',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Two modules src/a.mjs and src/b.mjs with locked tests.',
          candidateRequirements: [
            { id: 'REQ-1', kind: 'REQ', statement: 'Implement modA', source: 'objective' },
            { id: 'REQ-2', kind: 'REQ', statement: 'Implement modA2', source: 'objective' },
            { id: 'REQ-3', kind: 'REQ', statement: 'Implement modA3', source: 'objective' },
            { id: 'REQ-4', kind: 'REQ', statement: 'Implement modB', source: 'objective' },
          ],
          autoResolvedDecisions: [{ topic: 'Tests', decision: 'node --test', evidence: 'tests/a.test.mjs:1' }],
          blockingQuestions: [],
        }),
      };
    });
    expect((await harness.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)).isError).toBe(false);
    expect((await harness.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx)).isError).toBe(false);
    const lockRes = await harness.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Implement modA' },
          { reqId: 'REQ-2', kind: 'REQ', statement: 'Implement modA2' },
          { reqId: 'REQ-3', kind: 'REQ', statement: 'Implement modA3' },
          { reqId: 'REQ-4', kind: 'REQ', statement: 'Implement modB' },
        ],
        units: [
          { unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Unit 1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/a.mjs'] },
          { unitId: 'u-2', kind: 'task', seq: 2, wave: 1, title: 'Unit 2', reqIds: ['REQ-2'], dependsOn: ['u-1'], allowedWriteGlobs: ['src/a.mjs'] },
          { unitId: 'u-3', kind: 'task', seq: 3, wave: 1, title: 'Unit 3', reqIds: ['REQ-3'], dependsOn: ['u-2'], allowedWriteGlobs: ['src/a.mjs'] },
          { unitId: 'u-4', kind: 'task', seq: 4, wave: 1, title: 'Unit 4', reqIds: ['REQ-4'], dependsOn: ['u-3'], allowedWriteGlobs: ['src/b.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-a', reqIds: ['REQ-1', 'REQ-2', 'REQ-3'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] },
          { oracleId: 'orc-b', reqIds: ['REQ-4'], kind: 'unit', argv: ['node', '--test', 'tests/b.test.mjs'], lockedTestPaths: ['tests/b.test.mjs'] },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);

    // Checkpoint 3: SCOPING -> EXECUTING (claim u-1)
    expect((await harness.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);
    assertLockstepParity(harness, agent, '3:EXECUTING(u-1)', {
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 0,
      activeUnitId: 'u-1',
      provenReqs: 0,
      totalReqs: 4,
      staleOracles: 0,
      assessDue: false,
    });

    // Complete u-1, u-2, u-3, u-4 -> enters VERIFYING with unitsDoneSinceAssess = 4
    // W103：每次 submit 前必须产生该单元写域内的真实物理 diff（模型自报 hasDiff 不再生效）。
    writeFileSync(join(repoRoot, 'src/a.mjs'), 'export const MOD_A = 1;\n// line 2\n// line 3\n// line 4\n');
    expect((await harness.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/a.mjs'] }, execCtx)).isError).toBe(false);
    expect((await harness.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).isError).toBe(false);
    writeFileSync(join(repoRoot, 'src/a.mjs'), 'export const MOD_A = 2;\n// line 2\n// line 3\n// line 4\n');
    expect((await harness.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/a.mjs'] }, execCtx)).isError).toBe(false);
    expect((await harness.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-3' }, execCtx)).isError).toBe(false);
    writeFileSync(join(repoRoot, 'src/a.mjs'), 'export const MOD_A = 3;\n// line 2\n// line 3\n// line 4\n');
    expect((await harness.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-3', changedPaths: ['src/a.mjs'] }, execCtx)).isError).toBe(false);
    expect((await harness.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-4' }, execCtx)).isError).toBe(false);
    writeFileSync(join(repoRoot, 'src/b.mjs'), 'export const MOD_B = 1;\n');
    const submitU4 = await harness.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-4', changedPaths: ['src/b.mjs'] }, execCtx);
    expect(submitU4.isError).toBe(false);
    expect(parseJsonBody(submitU4)).toMatchObject({ ok: true, state: 'VERIFYING', unitsDoneSinceAssess: 4 });

    // Trigger ripple invalidation on src/a.mjs -> bumps workspaceTreeEpoch 0 -> 1; W103 binds freshness to the tree,
    // so every proof at epoch 0 (orc-a AND orc-b) is stale (staleOracles = 2, assessDue = true)
    const invalidated = store.invalidateOraclesByPaths(runId, ['src/a.mjs']);
    expect(invalidated).toEqual(['orc-a']);

    // Checkpoint 4: EXECUTING -> VERIFYING (staleOracles=2, assessDue=true)
    const verifyingStaleDock = assertLockstepParity(harness, agent, '4:VERIFYING(stale=1,assessDue=true)', {
      tier: 3,
      state: 'VERIFYING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: null,
      provenReqs: 0,
      totalReqs: 4,
      staleOracles: 2,
      assessDue: true,
    });
    verifyingStaleDock!.onAction('assess');
    expect(harness.submittedDockCommands[harness.submittedDockCommands.length - 1]).toBe('/berry assess');

    // Checkpoint 5: VERIFYING -> PAUSED (/berry pause)
    expect(await harness.runCommand('berry', 'pause', execCtx)).toContain('VERIFYING -> PAUSED');
    const pausedDock = assertLockstepParity(harness, agent, '5:PAUSED', {
      tier: 3,
      state: 'PAUSED',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: null,
      provenReqs: 0,
      totalReqs: 4,
      staleOracles: 2,
      assessDue: true,
      pauseReason: 'HUMAN_PAUSE',
    });
    pausedDock!.onAction('resume');
    expect(harness.submittedDockCommands[harness.submittedDockCommands.length - 1]).toBe('/berry resume');

    // Checkpoint 6: PAUSED -> EXECUTING (/berry resume escalates A4 due to stale orc-a -> emits remediation unit)
    harness.setWorkflowHandler(async () => {
      harness.emit('agent/created', { id: 'a4-aud-1', sessionId: 's-a4-1' });
      harness.emit('agent/created', { id: 'a4-aud-2', sessionId: 's-a4-2' });
      harness.emit('session/event', { type: 'tool/completed', agentId: 'a4-aud-1', toolName: 'read', payload: { callId: 'a4-r1' } } satisfies DshSessionEvent);
      harness.emit('session/event', { type: 'tool/completed', agentId: 'a4-aud-2', toolName: 'grep', payload: { callId: 'a4-g1' } } satisfies DshSessionEvent);
      return {
        id: 'wf-a4-recovery-s3',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REMEDIATION_REQUIRED',
          requirementAudit: [
            { reqId: 'REQ-1', status: 'DRIFTED', evidenceRef: 'src/a.mjs:1', gap: 'orc-a stale after ripple' },
            { reqId: 'REQ-2', status: 'DRIFTED', evidenceRef: 'src/a.mjs:2', gap: 'orc-a stale after ripple' },
            { reqId: 'REQ-3', status: 'DRIFTED', evidenceRef: 'src/a.mjs:3', gap: 'orc-a stale after ripple' },
            { reqId: 'REQ-4', status: 'VERIFIED_100', evidenceRef: 'src/b.mjs:1', evidenceSymbol: 'MOD_B', gap: '' },
          ],
          remediationTasks: [{ title: 'Re-verify stale oracles at the new tree epoch', reqIds: ['REQ-1', 'REQ-2', 'REQ-3', 'REQ-4'], priority: 'P0' }],
        }),
      };
    });
    const resumeOut = await harness.runCommand('berry', 'resume', execCtx);
    expect(resumeOut).toContain('Resumed run');
    expect(resumeOut).toContain('PAUSED -> EXECUTING');

    assertLockstepParity(harness, agent, '6:EXECUTING(resumed)', {
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: null,
      provenReqs: 0,
      totalReqs: 4,
      staleOracles: 2,
      assessDue: true,
    });

    // Claim and submit the remediation unit to re-prove orc-a at epoch 1 -> VERIFYING (all 4 reqs proven, staleOracles=0)
    const remUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.status === 'pending')!;
    expect(remUnit).toBeDefined();
    expect((await harness.callBerryTool('berry_step', { action: 'claim_unit', unitId: remUnit.unitId }, execCtx)).isError).toBe(false);
    assertLockstepParity(harness, agent, '6b:EXECUTING(claimed-remediation)', {
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: remUnit.unitId,
      provenReqs: 0,
      totalReqs: 4,
      staleOracles: 2,
      assessDue: true,
    });

    const submitRem = await harness.callBerryTool('berry_step', { action: 'submit_unit', unitId: remUnit.unitId, changedPaths: ['src/a.mjs'] }, execCtx);
    expect(submitRem.isError).toBe(false);
    expect(parseJsonBody(submitRem)).toMatchObject({ ok: true, state: 'VERIFYING', unitStatus: 'done' });

    // Checkpoint 7a: VERIFYING (all proven, before final_100pct assess resets periodic counter)
    assertLockstepParity(harness, agent, '7a:VERIFYING(all-proven,pre-assess)', {
      tier: 3,
      state: 'VERIFYING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: null,
      provenReqs: 4,
      totalReqs: 4,
      staleOracles: 0,
      assessDue: true,
    });

    // Run host-attested final_100pct assessment -> READY_FOR_100PCT_CLOSEOUT (resets unitsDoneSinceAssess=0 -> assessDue=false)
    harness.setWorkflowHandler(async () => {
      harness.emit('agent/created', { id: 'final-aud-1', sessionId: 's-fin-1' });
      harness.emit('agent/created', { id: 'final-aud-2', sessionId: 's-fin-2' });
      harness.emit('session/event', { type: 'tool/completed', agentId: 'final-aud-1', toolName: 'read', payload: { callId: 'fin-r1' } } satisfies DshSessionEvent);
      harness.emit('session/event', { type: 'tool/completed', agentId: 'final-aud-2', toolName: 'grep', payload: { callId: 'fin-g1' } } satisfies DshSessionEvent);
      return {
        id: 'wf-final-s3',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/a.mjs:1', evidenceSymbol: 'MOD_A', gap: '' },
            { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/a.mjs:2', evidenceSymbol: 'MOD_A', gap: '' },
            { reqId: 'REQ-3', status: 'VERIFIED_100', evidenceRef: 'src/a.mjs:3', evidenceSymbol: 'MOD_A', gap: '' },
            { reqId: 'REQ-4', status: 'VERIFIED_100', evidenceRef: 'src/b.mjs:1', evidenceSymbol: 'MOD_B', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        }),
      };
    });
    const finalAssess = await harness.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(finalAssess.isError).toBe(false);
    expect(parseJsonBody(finalAssess)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

    // Checkpoint 7b: VERIFYING (all proven, assessDue=false)
    assertLockstepParity(harness, agent, '7b:VERIFYING(all-proven,assessDue=false)', {
      tier: 3,
      state: 'VERIFYING',
      objectiveRevision: 1,
      workspaceTreeEpoch: 1,
      activeUnitId: null,
      provenReqs: 4,
      totalReqs: 4,
      staleOracles: 0,
      assessDue: false,
    });

    // Checkpoint 8: VERIFYING -> IDLE (berry_step(close)) -> BOTH empty / null
    const closeRes = await harness.callBerryTool('berry_step', { action: 'close', finalSummary: 'All 4 requirements verified 100%' }, execCtx);
    expect(closeRes.isError).toBe(false);
    expect(parseJsonBody(closeRes)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
    assertLockstepParity(harness, agent, '8:IDLE(closed)', 'IDLE');
  });

  it('Scenario 4: handles tampered external state.db without uncaught throws across stop-gate, prompt-context, and projection, surfacing CONTROL_PLANE_TAMPERED cleanly', async () => {
    // --- Sub-scenario 4A: Out-of-band tamper on active run row ---
    {
      const { repoRoot, dshHome } = createTempGitWorkspace('berry-tamper-s4a-', {
        'src/vault.mjs': 'export const vault = 1;\n',
        'tests/vault.test.mjs': "import test from 'node:test';\ntest('vault', () => {});\n",
      });

      const harness = await createIntegratedHarness({ dshHome, verboseCapsule: true, runAnalyzers: false });
      const sessionId = 'sess-tamper-4a';
      const inject = vi.fn(async () => undefined);
      const agent: DshAgent = { id: 'lead-4a', parentId: null, sessionId, workspaceRoot: repoRoot, inject };
      const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

      // Also attach a second default (pure-data) prompt-context bridge to verify non-verbose mode never throws either
      let pureDataTextFn: ((a?: DshAgent) => string) | undefined;
      const purePromptCtx = {
        systemPrompt: { context: (spec: CapturedPromptContext) => { pureDataTextFn = spec.text; return () => {}; } },
        get: (k: string) => (k === 'systemPrompt' ? purePromptCtx.systemPrompt : undefined),
        inject: (_deps: readonly string[], cb: (c: DshContext) => void) => { cb(purePromptCtx as unknown as DshContext); return () => {}; },
      } as unknown as DshContext;
      bundledHost.attachPromptContextBridge(purePromptCtx, harness.service, harness.state, { verboseCapsule: false });

      expect(await harness.runCommand('ultracode', 'Protect external SQLite control plane', execCtx)).toContain('Started T3 run');
      const store = harness.state.stores.get(repoRoot)!;
      const runId = store.getActiveRun(repoRoot)!.runId;
      const dbPath = store.dbPath;
      expect(dbPath).not.toBe(':memory:');
      expect(existsSync(dbPath)).toBe(true);

      // Tamper external state.db out-of-band (active row modified outside SqliteStateStore)
      const attacker = new DatabaseSync(dbPath);
      try {
        attacker.prepare("UPDATE runs SET current_objective = 'FORGED_OUT_OF_BAND' WHERE run_id = ?").run(runId);
      } finally {
        attacker.close();
      }

      // 1) projection + compiled lib/client.js Dock: zero throw, surfaces PAUSED + CONTROL_PLANE_TAMPERED
      let projSummary: Readonly<RunProjectionSummary> | null = null;
      expect(() => { projSummary = harness.readProjection(sessionId); }).not.toThrow();
      expect(projSummary).toMatchObject({
        runId,
        tier: 3,
        state: 'PAUSED',
        pauseReason: 'CONTROL_PLANE_TAMPERED',
      });

      let dock: DockDescriptor | null = null;
      expect(() => { dock = harness.renderDock(sessionId); }).not.toThrow();
      expect(dock).not.toBeNull();
      expect(dock!.viewModel.tone).toBe('paused');
      expect(dock!.viewModel.text).toContain('PAUSED');
      expect(dock!.viewModel.text).toContain('paused: CONTROL_PLANE_TAMPERED');

      // 2) prompt-context (both verbose and pure-data): zero throw; verbose surfaces CONTROL_PLANE_TAMPERED
      let verboseCapsule = '';
      expect(() => { verboseCapsule = harness.readCapsule(agent); }).not.toThrow();
      expect(verboseCapsule).toContain('[BERRY T3|PAUSED|');
      expect(verboseCapsule).toContain('CONTROL_PLANE_TAMPERED');
      expect(capsuleBytes(verboseCapsule)).toBeLessThanOrEqual(CAPSULE_VERBOSE_BYTE_LIMIT);

      let pureCapsule = '';
      expect(() => { pureCapsule = pureDataTextFn!(agent); }).not.toThrow();
      expect(pureCapsule).toContain('[BERRY T3|PAUSED|');
      expect(capsuleBytes(pureCapsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);

      // 3) stop-gate (both tools/pre-execute & agent/turn-stopping): zero throw, denies & alerts CONTROL_PLANE_TAMPERED
      const goalDeny = await harness.firePreExecute({
        token: 'tok-tamper-4a',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'goal-1', revision: 1 },
        sessionId,
        agent,
      });
      expect(goalDeny).toMatchObject({
        kind: 'deny',
        info: { code: 'CONTROL_PLANE_TAMPERED', runId },
      });
      expect(goalDeny?.reason).toContain('CONTROL_PLANE_TAMPERED');

      await expect(harness.fireTurnStopping(agent)).resolves.toBeUndefined();
      expect(inject).toHaveBeenCalledTimes(1);
      expect(String(inject.mock.calls[0]?.[0] ?? '')).toContain('[BERRYCODE CONTROL_PLANE_TAMPERED]');
      expect(harness.state.pauseReasons.get(runId)).toBe('CONTROL_PLANE_TAMPERED');
      expect(harness.state.turnStopInterventions.has(runId)).toBe(false);

      // Clean up harness before sub-scenario 4B
      harness.dispose();
      resetRetainedBucket();
    }

    // --- Sub-scenario 4B: Out-of-band forged completion tamper (state='IDLE', outcome='completed') ---
    {
      const { repoRoot, dshHome } = createTempGitWorkspace('berry-tamper-s4b-', {
        'src/ledger.mjs': 'export const ledger = 1;\n',
        'tests/ledger.test.mjs': "import test from 'node:test';\ntest('ledger', () => {});\n",
      });

      const harness = await createIntegratedHarness({ dshHome, verboseCapsule: true, runAnalyzers: false });
      const sessionId = 'sess-tamper-4b';
      const inject = vi.fn(async () => undefined);
      const agent: DshAgent = { id: 'lead-4b', parentId: null, sessionId, workspaceRoot: repoRoot, inject };
      const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

      expect(await harness.runCommand('ultracode', 'Reject forged IDLE completion in SQLite', execCtx)).toContain('Started T3 run');
      const store = harness.state.stores.get(repoRoot)!;
      const runId = store.getActiveRun(repoRoot)!.runId;
      const dbPath = store.dbPath;

      // Attacker forges IDLE + completed directly in external SQLite
      const attacker = new DatabaseSync(dbPath);
      try {
        attacker.prepare("UPDATE runs SET state = 'IDLE', outcome = 'completed' WHERE run_id = ?").run(runId);
      } finally {
        attacker.close();
      }

      // Even before stop-gate repairs the row, projection and prompt-context do NOT throw
      expect(() => harness.readProjection(sessionId)).not.toThrow();
      expect(() => harness.renderDock(sessionId)).not.toThrow();
      expect(() => harness.readCapsule(agent)).not.toThrow();

      // stop-gate pre-execute rejects forged completion with CONTROL_PLANE_TAMPERED and durably forces PAUSED in SQLite
      const forgedDeny = await harness.firePreExecute({
        token: 'tok-forged-4b',
        name: 'update_goal',
        arguments: { action: 'complete', goal_id: 'goal-1', revision: 1 },
        sessionId,
        agent,
      });
      expect(forgedDeny).toMatchObject({
        kind: 'deny',
        info: { code: 'CONTROL_PLANE_TAMPERED', runId },
      });
      expect(forgedDeny?.reason).toContain('CONTROL_PLANE_TAMPERED');

      // stop-gate turn-stopping also surfaces CONTROL_PLANE_TAMPERED without throwing
      await expect(harness.fireTurnStopping(agent)).resolves.toBeUndefined();
      expect(inject).toHaveBeenCalledTimes(1);
      expect(String(inject.mock.calls[0]?.[0] ?? '')).toContain('[BERRYCODE CONTROL_PLANE_TAMPERED]');

      // Verify SQLite row was durably rewritten to state='PAUSED', outcome=NULL
      const ro = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = ro.prepare('SELECT state, outcome FROM runs WHERE run_id = ?').get(runId) as { state: string; outcome: string | null };
        expect(row).toEqual({ state: 'PAUSED', outcome: null });
      } finally {
        ro.close();
      }

      // Now projection, compiled lib/client.js Dock, prompt-context, and /berry status all cleanly surface CONTROL_PLANE_TAMPERED!
      expect(harness.readProjection(sessionId)).toMatchObject({
        runId,
        tier: 3,
        state: 'PAUSED',
        outcome: null,
        pauseReason: 'CONTROL_PLANE_TAMPERED',
      });
      const dockAfter = harness.renderDock(sessionId);
      expect(dockAfter?.viewModel.tone).toBe('paused');
      expect(dockAfter?.viewModel.text).toContain('paused: CONTROL_PLANE_TAMPERED');

      const capsuleAfter = harness.readCapsule(agent);
      expect(capsuleAfter).toContain('[BERRY T3|PAUSED|');
      expect(capsuleAfter).toContain('CONTROL_PLANE_TAMPERED');

      const statusText = await harness.runCommand('berry', 'status', execCtx);
      expect(statusText).toContain('sentinel=TAMPERED');
      expect(statusText).toContain('pauseReason=CONTROL_PLANE_TAMPERED');
    }
  });
});
