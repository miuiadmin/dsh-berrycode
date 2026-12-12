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
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPSULE_BYTE_LIMIT,
  GENESIS_HASH,
  capsuleBytes,
  verifyEventHashChain,
} from '../packages/core/src/index.js';
import { resolveExternalDbPath } from '../packages/engines/src/index.js';
import type { DshPreStepDecision, DshPreStepPayload } from '../packages/dsh-host/src/index.js';
import type { ClarificationView } from '../packages/dsh-host/src/tiered-clarification.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const LIB_INDEX_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const LIB_CLIENT_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');

// ============================================================================
// Typed Contracts for Built Bundles (packages/dsh-host/lib/index.js & client.js)
// ============================================================================

interface SessionAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly parentId: string | null;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface SessionExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: SessionAgent;
}

interface ToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface ToolExecution {
  readonly token: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly agent?: SessionAgent;
}

interface ToolRegistrationDef {
  readonly name: string;
  readonly description: string;
  readonly when?: (agent?: SessionAgent) => boolean;
  readonly execute: (args: Record<string, unknown>, exec: ToolExecution) => Promise<ToolResult>;
}

interface ToolRegistrationOptions {
  readonly when?: (agent?: SessionAgent) => boolean;
}

interface CommandRegistrationDef {
  readonly definitionId: string;
  readonly name: string;
  readonly handler: (inv: Record<string, unknown>) => Promise<{ readonly kind: string; readonly text: string; readonly ok: boolean }>;
  readonly execute: (execCtx: Record<string, unknown>, args: string) => Promise<string>;
}

interface PromptContextSpec {
  readonly name: string;
  readonly order?: number;
  readonly interpolate?: boolean;
  readonly text: (agent?: SessionAgent) => string;
}

interface ProjectionSpec {
  readonly id: string;
  readonly name?: string;
  readonly project: (session: unknown) => Record<string, unknown> | null;
}

interface StoredEvent {
  readonly seq: number;
  readonly runId: string;
  readonly unitId: string | null;
  readonly kind: string;
  readonly eventHash: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

interface RuntimeStoreHandle {
  readonly dbPath: string;
  readonly assertIntegritySentinel: () => { readonly ok: boolean; readonly code?: string; readonly detail?: string };
  readonly getActiveRun: (workspaceRoot: string) => Record<string, unknown> | null;
  readonly listEvents: (runId: string) => readonly StoredEvent[];
  readonly runInShortTx: <T>(fn: (tx: {
    readonly getRun: (runId: string) => Record<string, unknown> | null;
    readonly listRequirements: (runId: string) => readonly Record<string, unknown>[];
    readonly listUnits: (runId: string) => readonly Record<string, unknown>[];
    readonly listOracles: (runId: string) => readonly Record<string, unknown>[];
  }) => T) => T;
  readonly close: () => void;
}

interface RetainedRuntimeState {
  readonly sessionToRun: Map<string, { readonly runId: string; readonly workspaceRoot: string; readonly tier: number; readonly latchedTools: readonly string[] }>;
  readonly stores: Map<string, RuntimeStoreHandle>;
  readonly preflightReceipts: Map<string, Record<string, unknown>>;
  readonly clarificationAnswers: Map<string, readonly Record<string, unknown>[]>;
  readonly getLatchedTools: (sessionId: string) => readonly string[];
  readonly disposeAllStores: () => void;
}

interface RetainedBucket {
  readonly state: RetainedRuntimeState;
  readonly abortControllers: Map<string, AbortController>;
  readonly retainedAt: number;
}

interface BundledBerrycodeService {
  readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
}

interface BundledHostModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly PREFLIGHT_WORKFLOW_SCRIPT: string;
  readonly ASSESSMENT_WORKFLOW_SCRIPT: string;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => BundledBerrycodeService;
  readonly acquireRetainedState: (pluginKey?: string) => RetainedBucket;
  readonly isHostAttestedWorkflowId: (state: RetainedRuntimeState, runId: string, workflowId: string) => boolean;
  readonly executeBerryCommand: (
    rawInput: string,
    ctx: { readonly sessionId: string; readonly workspaceRoot: string; readonly pid?: number; readonly agent?: SessionAgent },
    deps: { readonly state: RetainedRuntimeState; readonly service: BundledBerrycodeService; readonly config?: Record<string, unknown> },
  ) => Promise<{ readonly ok: boolean; readonly text: string; readonly code?: string }>;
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

interface DockSlotRegistration {
  readonly id: string;
  readonly slot: 'conversation.input.dock';
  readonly render: (props?: { readonly sessionId?: string }) => DockDescriptor | null;
}

interface BundledClientModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly DOCK_SLOT_NAME: 'conversation.input.dock';
  readonly PROJECTION_KEY: 'dsh-berrycode';
  readonly apply: (ctx: Record<string, unknown>) => void;
  readonly shouldRenderBerryDock: (projection: unknown) => boolean;
  readonly buildDockViewModel: (projection: unknown) => Record<string, unknown> | null;
  readonly formatDockStatusText: (projection: unknown) => string;
}

type WorkflowHandler = (opts: {
  readonly script: string;
  readonly meta: Record<string, unknown>;
  readonly args?: Record<string, unknown>;
  readonly parent?: SessionAgent;
}) => Promise<{ readonly id: string; readonly agentsStarted?: number; readonly result: Promise<unknown> }>;

// ============================================================================
// Fixture & Harness Utilities
// ============================================================================

let importSeq = 0;
const tempDirs: string[] = [];
const activeHosts: MultiSessionCordisHost[] = [];

async function importBuiltHost(tag: string): Promise<BundledHostModule> {
  expect(existsSync(LIB_INDEX_PATH), `Missing built bundle: ${LIB_INDEX_PATH}`).toBe(true);
  return (await import(`${pathToFileURL(LIB_INDEX_PATH).href}?e2e=${tag}-${++importSeq}-${Date.now()}`)) as BundledHostModule;
}

async function importBuiltClient(_tag: string): Promise<BundledClientModule> {
  expect(existsSync(LIB_CLIENT_PATH), `Missing built client bundle: ${LIB_CLIENT_PATH}`).toBe(true);
  let loaded: { readonly id: string; readonly factory: (req: (id: string) => unknown) => BundledClientModule } | undefined;
  runInNewContext(readFileSync(LIB_CLIENT_PATH, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: typeof loaded) { loaded = entry; } } },
  });
  expect(loaded?.id).toBe('dsh-berrycode');
  return loaded!.factory(() => { throw new Error('unexpected external require'); });
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createSharedTempGitRepo(): {
  readonly root: string;
  readonly repoRoot: string;
  readonly dshHome: string;
  readonly headSha: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'berry-multi-session-hmr-'));
  tempDirs.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Multi-Session E2E']);
  gitSync(repoRoot, ['config', 'user.email', 'multi-session-e2e@berry.local']);

  const initialFiles: Record<string, string> = {
    'README.md': '# Shared Order Service Repo\n',
    'src/calculator.mjs': [
      'export function computeOrderTotal(items) {',
      '  void items;',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    'tests/calculator.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('computeOrderTotal sums line items accurately', async () => {",
      "  const { computeOrderTotal } = await import(pathToFileURL(resolve('src/calculator.mjs')).href);",
      '  assert.equal(computeOrderTotal([{ price: 10, qty: 2 }, { price: 5, qty: 3 }]), 35);',
      '  assert.equal(computeOrderTotal([]), 0);',
      '});',
      '',
    ].join('\n'),
    'src/formatter.mjs': [
      'export function formatInvoiceLine(label, amount) {',
      '  void label;',
      '  void amount;',
      "  return '';",
      '}',
      '',
    ].join('\n'),
    'tests/formatter.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('formatInvoiceLine renders label and fixed currency amount', async () => {",
      "  const { formatInvoiceLine } = await import(pathToFileURL(resolve('src/formatter.mjs')).href);",
      "  assert.equal(formatInvoiceLine('Widget', 35), 'Widget: $35.00');",
      "  assert.equal(formatInvoiceLine('Shipping', 4.5), 'Shipping: $4.50');",
      '});',
      '',
    ].join('\n'),
  };

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: initial shared repo fixture']);
  const headSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);

  return { root, repoRoot, dshHome, headSha };
}

function listRepoFilesExcludingGit(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else out.push(relative(repoRoot, abs).replace(/\\/g, '/'));
    }
  };
  walk(repoRoot);
  return out.sort();
}

interface SqliteReadOnlySnapshot {
  readonly runsCount: number;
  readonly runRow: Record<string, unknown> | null;
  readonly eventsCount: number;
  readonly lastEventHash: string | null;
  readonly requirementsCount: number;
  readonly unitsCount: number;
  readonly oraclesCount: number;
  readonly ledgerNotesCount: number;
  readonly dataVersion: number;
}

function snapshotSqliteReadOnly(dbPath: string, runId: string): SqliteReadOnlySnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const runsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM runs').get() as { c: number }).c);
    const runRow = (db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined) ?? null;
    const eventsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM events WHERE run_id = ?').get(runId) as { c: number }).c);
    const lastEv = db.prepare('SELECT event_hash FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(runId) as { event_hash?: string } | undefined;
    const requirementsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM requirements WHERE run_id = ?').get(runId) as { c: number }).c);
    const unitsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM work_units WHERE run_id = ?').get(runId) as { c: number }).c);
    const oraclesCount = Number((db.prepare('SELECT COUNT(*) AS c FROM oracles WHERE run_id = ?').get(runId) as { c: number }).c);
    const ledgerNotesCount = Number((db.prepare('SELECT COUNT(*) AS c FROM ledger_notes').get() as { c: number }).c);
    const dv = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    return {
      runsCount,
      runRow: runRow ? { ...runRow } : null,
      eventsCount,
      lastEventHash: lastEv?.event_hash ?? null,
      requirementsCount,
      unitsCount,
      oraclesCount,
      ledgerNotesCount,
      dataVersion: Number(dv?.data_version ?? 0),
    };
  } finally {
    db.close();
  }
}

interface ActivePluginScope {
  readonly mod: BundledHostModule;
  readonly service: BundledBerrycodeService;
  readonly dispose: () => void;
}

interface MultiSessionCordisHost {
  readonly agentsMap: Map<string, SessionAgent>;
  readonly registeredTools: Map<string, { readonly def: ToolRegistrationDef; readonly options?: ToolRegistrationOptions }>;
  readonly registeredCommands: Map<string, CommandRegistrationDef>;
  readonly promptContexts: PromptContextSpec[];
  readonly registeredProjections: Map<string, ProjectionSpec>;
  readonly projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> | null }>;
  readonly dockSubmittedCommands: string[];
  readonly goalsCreateSpy: ReturnType<typeof vi.fn>;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  registerAgent: (agent: SessionAgent) => void;
  setWorkflowHandler: (fn: WorkflowHandler) => void;
  mountBuiltHost: (mod: BundledHostModule, config?: Record<string, unknown>) => Promise<BundledBerrycodeService>;
  triggerHmrReplacement: (nextMod: BundledHostModule, config?: Record<string, unknown>) => Promise<{
    readonly unloadedToolCount: number;
    readonly unloadedCommandCount: number;
    readonly unloadedProjectionCount: number;
    readonly service: BundledBerrycodeService;
  }>;
  mountBuiltClient: (clientMod: BundledClientModule) => void;
  renderBrowserDock: (sessionId: string) => DockDescriptor | null;
  getActiveService: () => BundledBerrycodeService;
  getActiveMod: () => BundledHostModule;
  getRetainedBucket: () => RetainedBucket;
  emit: (event: string, ...args: unknown[]) => void;
  visibleToolsFor: (agent: SessionAgent) => string[];
  renderPromptCapsule: (agent: SessionAgent) => string;
  runCommandHandler: (
    commandName: 'berry' | 'ultracode',
    input: string,
    execCtx: SessionExecContext,
  ) => Promise<{ readonly kind: string; readonly text: string; readonly ok: boolean }>;
  runExecuteBerryCommand: (
    rawInput: string,
    execCtx: SessionExecContext,
    config?: Record<string, unknown>,
  ) => Promise<{ readonly ok: boolean; readonly text: string; readonly code?: string }>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: SessionExecContext,
  ) => Promise<ToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: SessionExecContext) => Promise<ToolResult>;
  dispatchReadOnlyTool: (
    toolName: 'read' | 'grep' | 'glob',
    args: Record<string, unknown>,
    execCtx: SessionExecContext,
    leaf: () => Promise<ToolResult> | ToolResult,
  ) => Promise<ToolResult>;
  dispatchAskUserTool: (result: ToolResult, execCtx: SessionExecContext) => Promise<ToolResult>;
  dispatchHumanClarificationReply: (text: string, execCtx: SessionExecContext) => Promise<DshPreStepDecision>;
  disposeAsRemoval: () => void;
}

function createMultiSessionCordisHost(): MultiSessionCordisHost {
  const agentsMap = new Map<string, SessionAgent>();
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, { readonly def: ToolRegistrationDef; readonly options?: ToolRegistrationOptions }>();
  const registeredCommands = new Map<string, CommandRegistrationDef>();
  const promptContexts: PromptContextSpec[] = [];
  const registeredProjections = new Map<string, ProjectionSpec>();
  const projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> | null }> = [];
  const toolGuards: Array<(exec: ToolExecution) => { readonly reason: string; readonly info?: Record<string, unknown> } | undefined> = [];
  const providedServices = new Map<string, unknown>();
  const registryCallbacks = new Set<unknown>();
  const dockSubmittedCommands: string[] = [];
  let mountedBrowserDock: DockSlotRegistration | null = null;
  let activeScope: ActivePluginScope | null = null;
  let tokenSeq = 0;
  let fiberUidSeq = 100;

  let workflowHandler: WorkflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };
  const workflowStartSpy = vi.fn((opts: Parameters<WorkflowHandler>[0]) => workflowHandler(opts));
  const goalsCreateSpy = vi.fn(async (opts: { readonly objective: string; readonly sessionId?: string }) => ({
    id: `goal-${Date.now()}`,
    revision: 1,
    objective: opts.objective,
    status: 'active',
  }));

  const emit = (event: string, ...args: unknown[]): void => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
  };

  /** Creates a Cordis-faithful plugin fork whose tracked disposers cleanly unwind on unload/HMR. */
  const createScopedCtx = (): { readonly ctx: Record<string, unknown>; readonly disposeScope: () => void } => {
    const scopeDisposers: Array<() => void> = [];
    const scopeEffects: Array<() => void> = [];
    const track = (d: (() => void) | void): (() => void) => {
      if (typeof d !== 'function') return () => {};
      let done = false;
      const once = (): void => {
        if (done) return;
        done = true;
        d();
      };
      scopeDisposers.push(once);
      return once;
    };

    const agentsSvc = {
      get: (id: string) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      bySession: (sid: string) => [...agentsMap.values()].find((a) => a.sessionId === sid),
    };

    const toolsSvc = {
      register: (def: ToolRegistrationDef, options?: ToolRegistrationOptions) => {
        const entry = { def, ...(options ? { options } : {}) };
        registeredTools.set(def.name, entry);
        return track(() => {
          if (registeredTools.get(def.name) === entry) registeredTools.delete(def.name);
        });
      },
      guard: (fn: (exec: ToolExecution) => { readonly reason: string; readonly info?: Record<string, unknown> } | undefined) => {
        toolGuards.push(fn);
        return track(() => {
          const idx = toolGuards.indexOf(fn);
          if (idx >= 0) toolGuards.splice(idx, 1);
        });
      },
      get: (toolName: string) => registeredTools.get(toolName)?.def,
    };

    const commandsSvc = {
      register: (def: CommandRegistrationDef) => {
        registeredCommands.set(def.name, def);
        return track(() => {
          if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
        });
      },
    };

    const systemPromptSvc = {
      context: (spec: PromptContextSpec) => {
        promptContexts.push(spec);
        return track(() => {
          const idx = promptContexts.indexOf(spec);
          if (idx >= 0) promptContexts.splice(idx, 1);
        });
      },
    };

    const sessionProjectionsSvc = {
      register: (spec: ProjectionSpec) => {
        registeredProjections.set(spec.id, spec);
        return track(() => {
          if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
        });
      },
      appendPluginRecord: (session: unknown, kind: string, payload: Record<string, unknown> | null) => {
        projectionUpdates.push({ session, kind, payload });
      },
    };

    const goalsSvc = {
      create: goalsCreateSpy,
      get: () => undefined,
      update: () => undefined,
    };

    const workflowEngineSvc = {
      start: workflowStartSpy,
    };

    const services: Record<string, unknown> = {
      agents: agentsSvc,
      tools: toolsSvc,
      commands: commandsSvc,
      systemPrompt: systemPromptSvc,
      sessionProjections: sessionProjectionsSvc,
      goals: goalsSvc,
      workflowEngine: workflowEngineSvc,
    };

    const ctx: Record<string, unknown> = {
      ...services,
      registry: {
        has: (cb: unknown) => registryCallbacks.has(cb),
      },
      get: (svcName: string) => services[svcName] ?? providedServices.get(svcName),
      provide: (svcName: string, value: unknown) => {
        providedServices.set(svcName, value);
        services[svcName] = value;
      },
      inject: (deps: readonly string[], callback: (subCtx: Record<string, unknown>) => void | Promise<void>) => {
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
    };

    const disposeScope = (): void => {
      // Run effect cleanups first (mirrors Cordis scope disposal), then unwind tracked registrations/listeners
      while (scopeEffects.length > 0) scopeEffects.pop()?.();
      while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
    };

    return { ctx, disposeScope };
  };

  const dispatchToolPipeline = async (
    exec: ToolExecution,
    leaf: () => Promise<ToolResult> | ToolResult,
  ): Promise<ToolResult> => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])] as Array<
      (e: ToolExecution, next?: () => Promise<unknown> | unknown) => Promise<{ readonly kind?: string; readonly reason?: string; readonly info?: Record<string, unknown> } | undefined> | { readonly kind?: string; readonly reason?: string; readonly info?: Record<string, unknown> } | undefined
    >;
    let preIdx = 0;
    const runPre = async (): Promise<{ readonly kind?: string; readonly reason?: string; readonly info?: Record<string, unknown> } | undefined> => {
      const listener = preListeners[preIdx++];
      if (!listener) return undefined;
      return listener(exec, runPre);
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }) };
    }

    const middlewares = [...(eventListeners.get('tools/execute') ?? [])] as Array<
      (e: ToolExecution, next: () => Promise<ToolResult>) => Promise<ToolResult> | ToolResult
    >;
    let mwIdx = 0;
    const runNext = async (): Promise<ToolResult> => {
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

  const mountBuiltHost = async (mod: BundledHostModule, config: Record<string, unknown> = {}): Promise<BundledBerrycodeService> => {
    const { ctx, disposeScope } = createScopedCtx();
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    await Promise.resolve();
    activeScope = {
      mod,
      service,
      dispose: () => {
        registryCallbacks.delete(mod.apply);
        disposeScope();
      },
    };
    return service;
  };

  const triggerHmrReplacement = async (nextMod: BundledHostModule, config: Record<string, unknown> = {}) => {
    if (!activeScope) throw new Error('No active plugin scope mounted for HMR replacement');
    const prevScope = activeScope;
    // Cordis HMR replacement: emit internal/plugin replacement fiber, then dispose previous plugin scope
    emit('internal/plugin', {
      uid: ++fiberUidSeq,
      callback: prevScope.mod.apply,
      runtime: { callback: prevScope.mod.apply },
      reason: 'replacement',
    });
    prevScope.dispose();
    activeScope = null;

    const unloadedToolCount = registeredTools.size;
    const unloadedCommandCount = registeredCommands.size;
    const unloadedProjectionCount = registeredProjections.size;

    const service = await mountBuiltHost(nextMod, config);
    return { unloadedToolCount, unloadedCommandCount, unloadedProjectionCount, service };
  };

  const mountBuiltClient = (clientMod: BundledClientModule): void => {
    const connection = {
      getSessionProjection: (sessionId: string | undefined, key: string): unknown => {
        if (!sessionId) return null;
        return registeredProjections.get(key)?.project(sessionId) ?? null;
      },
      sendCommand: (_sessionId: string | undefined, command: string): void => {
        dockSubmittedCommands.push(command);
      },
    };
    const conversation = {
      registerInputDock: (reg: DockSlotRegistration): (() => void) => {
        mountedBrowserDock = reg;
        return () => {
          if (mountedBrowserDock === reg) mountedBrowserDock = null;
        };
      },
      submitCommand: (command: string): void => {
        dockSubmittedCommands.push(command);
      },
    };
    const clientServices: Record<string, unknown> = {
      connection,
      '@deepseek-ai/dsh-client-connection': connection,
      conversation,
      '@deepseek-ai/dsh-client-ui-conversation': conversation,
    };
    clientMod.apply({
      connection,
      conversation,
      get: (svcName: string) => clientServices[svcName],
    });
  };

  const disposeAsRemoval = (): void => {
    if (activeScope) {
      const scope = activeScope;
      emit('internal/plugin', {
        uid: null,
        callback: scope.mod.apply,
        runtime: { callback: scope.mod.apply },
        reason: 'removal',
      });
      scope.dispose();
      activeScope = null;
    }
    mountedBrowserDock = null;
  };

  const host: MultiSessionCordisHost = {
    agentsMap,
    registeredTools,
    registeredCommands,
    promptContexts,
    registeredProjections,
    projectionUpdates,
    dockSubmittedCommands,
    goalsCreateSpy,
    workflowStartSpy,
    registerAgent: (agent) => {
      agentsMap.set(agent.id, agent);
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    triggerHmrReplacement,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => {
      if (!mountedBrowserDock) return null;
      return mountedBrowserDock.render({ sessionId });
    },
    getActiveService: () => {
      if (!activeScope) throw new Error('No active BerryCode service mounted');
      return activeScope.service;
    },
    getActiveMod: () => {
      if (!activeScope) throw new Error('No active BerryCode module mounted');
      return activeScope.mod;
    },
    getRetainedBucket: () => {
      if (!activeScope) throw new Error('No active BerryCode module mounted');
      return activeScope.mod.acquireRetainedState(activeScope.mod.name);
    },
    emit,
    visibleToolsFor: (agent) =>
      [...registeredTools.values()]
        .filter(({ def, options }) => (options?.when ?? def.when)?.(agent) === true)
        .map(({ def }) => def.name),
    renderPromptCapsule: (agent) => {
      const cap = promptContexts.find((p) => p.name === 'berrycode-capsule');
      if (!cap) throw new Error('berrycode-capsule prompt context is not registered');
      return cap.text(agent);
    },
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    runExecuteBerryCommand: async (rawInput, execCtx, config) => {
      const mod = host.getActiveMod();
      const bucket = host.getRetainedBucket();
      const service = host.getActiveService();
      return mod.executeBerryCommand(
        rawInput,
        { sessionId: execCtx.sessionId, workspaceRoot: execCtx.workspaceRoot, agent: execCtx.agent },
        { state: bucket.state, service, ...(config ? { config } : {}) },
      );
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      if (!entry) throw new Error(`Tool ${toolName} not registered`);
      const exec: ToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec: ToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, async () => {
        mkdirSync(resolve(absPath, '..'), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchReadOnlyTool: async (toolName, args, execCtx, leaf) => {
      const exec: ToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, leaf);
    },
    dispatchAskUserTool: async (result, execCtx) => {
      const exec: ToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: 'ask_user_question',
        arguments: {},
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, async () => result);
    },
    dispatchHumanClarificationReply: async (text, execCtx) => {
      const payload: DshPreStepPayload = {
        agent: execCtx.agent, turn: 2, step: 1,
        messages: [{
          id: 'human-clarification-reply', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text }],
        }],
      };
      const hooks = [...(eventListeners.get('agent/pre-step') ?? [])] as Array<
        (input: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>
      >;
      const next = async (): Promise<DshPreStepDecision> => {
        const hook = hooks.shift();
        return hook ? hook(payload, next) : { kind: 'enter', messages: payload.messages };
      };
      return next();
    },
    disposeAsRemoval,
  };

  activeHosts.push(host);
  return host;
}

function parseToolJson(res: ToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content) as Record<string, unknown>;
}

function makeThreeSessionContexts(repoRoot: string): {
  readonly owner: SessionExecContext;
  readonly contender: SessionExecContext;
  readonly observer: SessionExecContext;
} {
  const ownerAgent: SessionAgent = {
    id: 'agent-owner',
    sessionId: 'sess-owner',
    parentId: null,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  const contenderAgent: SessionAgent = {
    id: 'agent-contender',
    sessionId: 'sess-contender',
    parentId: null,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  const observerAgent: SessionAgent = {
    id: 'agent-observer',
    sessionId: 'sess-observer',
    parentId: null,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  return {
    owner: { sessionId: 'sess-owner', workspaceRoot: repoRoot, agent: ownerAgent },
    contender: { sessionId: 'sess-contender', workspaceRoot: repoRoot, agent: contenderAgent },
    observer: { sessionId: 'sess-observer', workspaceRoot: repoRoot, agent: observerAgent },
  };
}

/**
 * Bootstraps Session A (`sess-owner`) into T3 UltraCode `EXECUTING`:
 * `/berry ultracode` -> host-direct Preflight (3 read-only agents) -> Clarification -> `lock_plan` (`u-1`, `REQ-1`, host-issued `CLAR-*`, real `node --test`).
 */
async function startOwnerT3IntoExecuting(
  host: MultiSessionCordisHost,
  owner: SessionExecContext,
): Promise<{ readonly runAId: string; readonly clarReqId: string }> {
  const startReply = await host.runCommandHandler(
    'berry',
    'ultracode "Implement order total calculator" --budget 15 --hours 2',
    owner,
  );
  expect(startReply.ok, startReply.text).toBe(true);
  expect(startReply.text).toContain('Started T3 run');
  expect(startReply.text).toContain('SCOPING');

  const bucket = host.getRetainedBucket();
  const store = bucket.state.stores.get(owner.workspaceRoot);
  expect(store).toBeDefined();
  const activeRun = store!.getActiveRun(owner.workspaceRoot);
  expect(activeRun).not.toBeNull();
  const runAId = String(activeRun!.runId);

  // Stage 0: host-direct Preflight with 3 read-only agents
  host.setWorkflowHandler(async (opts) => {
    expect(opts.script).toBe(host.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-concurrent913-reader-${i}`, toolName: 'read', payload: { callId: `pf-concurrent913-read-${i}` } });
    }
    return {
      id: 'wf-preflight-owner',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'Order service repo with src/calculator.mjs and tests/calculator.test.mjs.',
        candidateRequirements: [
          { id: 'REQ-1', kind: 'REQ', statement: 'computeOrderTotal sums price * qty', source: 'objective' },
        ],
        autoResolvedDecisions: [
          { topic: 'Test runner', decision: 'node --test', evidence: 'tests/calculator.test.mjs:1' },
        ],
        blockingQuestions: [
          {
            id: 'Q1',
            header: 'Empty cart behavior',
            question: 'Should computeOrderTotal([]) return 0?',
            recommendedOptionId: 'A',
            options: [
              { id: 'A', label: 'Return 0', description: 'Zero total for empty arrays' },
              { id: 'B', label: 'Throw', description: 'Reject empty input' },
            ],
          },
        ],
      }),
    };
  });

  const preflightRes = await host.callBerryTool('berry_plan', { action: 'preflight' }, owner);
  expect(preflightRes.isError, preflightRes.content).toBe(false);
  expect(parseToolJson(preflightRes)).toMatchObject({ ok: true, workflowId: 'wf-preflight-owner' });

  // Stage 1: Reject a synthetic tool answer, then record an authenticated human text choice
  await host.dispatchAskUserTool(
    {
      isError: false,
      content: JSON.stringify({
        status: 'answered',
        answers: [{ id: 'Q1', selected: ['Return 0 (Recommended)'], custom: '' }],
      }),
    },
    owner,
  );
  const round = parseToolJson(preflightRes).clarification as ClarificationView;
  expect(round).toMatchObject({ status: 'awaiting', questions: [{ id: 'Q1' }] });
  if (round.status !== 'awaiting') throw new Error('Expected an awaiting clarification round');

  const forged = await host.callBerryTool('berry_plan', {
    action: 'record_clarification', items: [{ reqId: 'CLAR-FORGED', statement: 'Model-authored choice' }],
  }, owner);
  expect(forged.isError, forged.content).toBe(true);
  expect(parseToolJson(forged)).toMatchObject({
    code: 'GUARD_BLOCKED', detail: expect.stringContaining('model-authored CLAR items'),
  });
  const stillAwaiting = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, owner);
  expect(stillAwaiting.isError, stillAwaiting.content).toBe(false);
  expect(parseToolJson(stillAwaiting).clarification).toEqual(round);

  const reply = await host.dispatchHumanClarificationReply(`berry reply ${round.roundId} Q1=A`, owner);
  expect(reply).toMatchObject({ kind: 'enter', messages: [{ source: { kind: 'dsh-berrycode' } }] });
  const clarRes = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, owner);
  expect(clarRes.isError, clarRes.content).toBe(false);
  const closed = parseToolJson(clarRes).clarification as ClarificationView;
  expect(closed).toMatchObject({ status: 'closed', clarityReqIds: [`CLAR-${runAId}-${activeRun!.objectiveRevision}-Q1`] });
  if (closed.status !== 'closed') throw new Error('Expected a host-closed clarification');
  const clarReqId = closed.clarityReqIds[0]!;

  // Stage 2: lock_plan transitions SCOPING -> EXECUTING
  const lockRes = await host.callBerryTool(
    'berry_plan',
    {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'computeOrderTotal sums price * qty in src/calculator.mjs' }],
      units: [
        {
          unitId: 'u-1',
          kind: 'task',
          seq: 1,
          wave: 1,
          title: 'Implement computeOrderTotal',
          reqIds: ['REQ-1', clarReqId],
          dependsOn: [],
          allowedWriteGlobs: ['src/calculator.mjs'],
        },
      ],
      oracles: [
        {
          oracleId: 'orc-calc',
          reqIds: ['REQ-1', clarReqId],
          kind: 'unit',
          argv: ['node', '--test', 'tests/calculator.test.mjs'],
          lockedTestPaths: ['tests/calculator.test.mjs'],
          timeoutTier: 'fast_30s',
        },
      ],
    },
    owner,
  );
  expect(lockRes.isError, lockRes.content).toBe(false);
  expect(parseToolJson(lockRes)).toMatchObject({
    ok: true,
    runId: runAId,
    state: 'EXECUTING',
    reqsUpserted: 1,
    unitsUpserted: 1,
    oraclesUpserted: 1,
  });

  return { runAId, clarReqId };
}

/** Asserts Session B's competing `/berry "Conflicting T2"` is cleanly rejected with same-repo session conflict (`RUN_LOCKED_BY_OTHER_SESSION`). */
async function assertContenderRejectedWithSessionConflict(
  host: MultiSessionCordisHost,
  contender: SessionExecContext,
  ownerRunId: string,
  dshHome: string,
): Promise<void> {
  // 1) Live Cordis command handler rejects cleanly
  const cmdReply = await host.runCommandHandler('berry', '"Conflicting T2"', contender);
  expect(cmdReply.kind).toBe('error');
  expect(cmdReply.ok).toBe(false);
  expect(cmdReply.text).toContain('Workspace locked by session sess-owner');
  expect(cmdReply.text).toContain(ownerRunId);

  // 2) Structured BerryErrorCode from built executeBerryCommand confirms RUN_LOCKED_BY_OTHER_SESSION
  const detailed = await host.runExecuteBerryCommand('/berry "Conflicting T2"', contender, { dshHome });
  expect(detailed.ok).toBe(false);
  expect(detailed.code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
  expect(detailed.text).toContain('Workspace locked by session sess-owner');

  // 3) Zero tool latching, 0 B capsule, strictly null Browser Dock, and direct berry_plan call blocked for contender
  expect(host.visibleToolsFor(contender.agent)).toEqual(['berry_plan']);
  expect(host.getRetainedBucket().state.getLatchedTools(contender.sessionId)).toEqual([]);
  expect(host.getRetainedBucket().state.sessionToRun.has(contender.sessionId)).toBe(false);
  expect(capsuleBytes(host.renderPromptCapsule(contender.agent))).toBe(0);
  expect(host.getActiveService().getActiveRunSummary(contender.sessionId)).toBeNull();
  expect(host.renderBrowserDock(contender.sessionId)).toBeNull();

  const directPlanAttempt = await host.callBerryTool('berry_plan', { action: 'preflight' }, contender);
  expect(directPlanAttempt.isError).toBe(true);
  expect(parseToolJson(directPlanAttempt)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
}

/** Completes Session A's unit `u-1` (real `node --test`), passes P1-P4 `assess`, and calls `close`. */
async function finishOwnerUnitAssessAndClose(
  host: MultiSessionCordisHost,
  owner: SessionExecContext,
  runAId: string,
  clarReqId: string,
): Promise<void> {
  const claimRes = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, owner);
  expect(claimRes.isError, claimRes.content).toBe(false);
  expect(parseToolJson(claimRes)).toMatchObject({ ok: true, unitId: 'u-1', status: 'in_progress' });

  const writeRes = await host.dispatchWriteTool(
    'src/calculator.mjs',
    [
      'export function computeOrderTotal(items) {',
      '  if (!Array.isArray(items) || items.length === 0) return 0;',
      '  return items.reduce((sum, item) => sum + item.price * item.qty, 0);',
      '}',
      '',
    ].join('\n'),
    owner,
  );
  expect(writeRes.isError, writeRes.content).toBe(false);

  const submitRes = await host.callBerryTool(
    'berry_step',
    { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/calculator.mjs'] },
    owner,
  );
  expect(submitRes.isError, submitRes.content).toBe(false);
  const submitBody = parseToolJson(submitRes);
  expect(submitBody).toMatchObject({
    ok: true,
    runId: runAId,
    unitId: 'u-1',
    unitStatus: 'done',
    state: 'VERIFYING',
  });
  const receipts = submitBody.receipts as Array<{ readonly oracleId: string; readonly ok: boolean; readonly exitCode: number }>;
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ oracleId: 'orc-calc', ok: true, exitCode: 0 });

  // Host-direct P1-P4 assessment (`checkpoint: 'final_100pct'`)
  host.setWorkflowHandler(async (opts) => {
    expect(opts.script).toBe(host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    // P1: 2 read-only audit subagents + P2: >= 2 read-only tool calls
    host.emit('agent/created', { id: 'aud-req-a', sessionId: 'sess-aud-req-a', parentId: owner.agent.id });
    host.emit('agent/created', { id: 'aud-ev-a', sessionId: 'sess-aud-ev-a', parentId: owner.agent.id });
    host.emit('session/event', {
      type: 'tool/completed',
      agentId: 'aud-req-a',
      toolName: 'read',
      payload: { callId: `p2-read-${runAId}` },
    });
    host.emit('session/event', {
      type: 'tool/completed',
      agentId: 'aud-ev-a',
      toolName: 'grep',
      payload: { callId: `p2-grep-${runAId}` },
    });
    return {
      id: `wf-final-${runAId}`,
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        // P3 + P4: verified disk evidenceRef lines inside repoRoot
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/calculator.mjs:3', evidenceSymbol: 'computeOrderTotal', gap: '' },
          { reqId: clarReqId, status: 'VERIFIED_100', evidenceRef: 'src/calculator.mjs:2', evidenceSymbol: 'computeOrderTotal', gap: '' },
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
    owner,
  );
  expect(assessRes.isError, assessRes.content).toBe(false);
  expect(parseToolJson(assessRes)).toMatchObject({
    ok: true,
    runId: runAId,
    checkpoint: 'final_100pct',
    verdict: 'READY_FOR_100PCT_CLOSEOUT',
    workflowId: `wf-final-${runAId}`,
  });
  expect(
    host.getActiveMod().isHostAttestedWorkflowId(host.getRetainedBucket().state, runAId, `wf-final-${runAId}`),
  ).toBe(true);

  const closeRes = await host.callBerryTool(
    'berry_step',
    { action: 'close', finalSummary: 'Completed u-1 with real node --test and P1-P4 attestation.' },
    owner,
  );
  expect(closeRes.isError, closeRes.content).toBe(false);
  expect(parseToolJson(closeRes)).toMatchObject({
    ok: true,
    runId: runAId,
    state: 'IDLE',
    outcome: 'completed',
  });

  // Session A flips cleanly to IDLE: Dock strictly null, 0 latched tools, 0 B capsule
  expect(host.getActiveService().getActiveRunSummary(owner.sessionId)).toBeNull();
  expect(host.renderBrowserDock(owner.sessionId)).toBeNull();
  expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan']);
  expect(host.getRetainedBucket().state.getLatchedTools(owner.sessionId)).toEqual([]);
  expect(capsuleBytes(host.renderPromptCapsule(owner.agent))).toBe(0);
}

afterEach(() => {
  while (activeHosts.length > 0) {
    activeHosts.pop()?.disposeAsRemoval();
  }
  const retainerSym = Symbol.for('dsh-berrycode.hmrRetainer');
  const map = (globalThis as Record<symbol, Map<string, RetainedBucket> | undefined>)[retainerSym];
  const bucket = map?.get('dsh-berrycode');
  if (bucket) {
    bucket.state.disposeAllStores();
    map?.delete('dsh-berrycode');
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3-Session Same-Repo Concurrency + Live HMR Replacement + Browser Dock E2E
// ============================================================================

describe('3-Session Same-Repo Concurrency + Live HMR Replacement + Compiled Browser Dock E2E', () => {
  it('Scenario 1 — 3 Concurrent Sessions on ONE Temp Git Repo (Owner / Contender / Observer)', async () => {
    const { repoRoot, dshHome } = createSharedTempGitRepo();
    const hostMod = await importBuiltHost('s1-v1');
    const clientMod = await importBuiltClient('s1-client');
    const host = createMultiSessionCordisHost();
    const { owner, contender, observer } = makeThreeSessionContexts(repoRoot);
    host.registerAgent(owner.agent);
    host.registerAgent(contender.agent);
    host.registerAgent(observer.agent);

    await host.mountBuiltHost(hostMod, { dshHome });
    host.mountBuiltClient(clientMod);

    // Baseline: all 3 sessions start at T0 zero-footprint (0 latched tools, 0 B capsule, null Dock)
    for (const ctx of [owner, contender, observer]) {
      expect(host.visibleToolsFor(ctx.agent)).toEqual(['berry_plan']);
      expect(capsuleBytes(host.renderPromptCapsule(ctx.agent))).toBe(0);
      expect(host.renderBrowserDock(ctx.sessionId)).toBeNull();
    }

    // 1) Session A (sess-owner): starts T3 UltraCode, completes Preflight + Clarification + lock_plan (EXECUTING)
    const { runAId } = await startOwnerT3IntoExecuting(host, owner);

    // Owner receives exact 3 latched tools, bounded T3 capsule, and active T3 Browser Dock (tone: "running")
    expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(host.getRetainedBucket().state.getLatchedTools(owner.sessionId)).toEqual([
      'berry_plan',
      'berry_step',
      'berry_recall',
    ]);
    const ownerCapsule = host.renderPromptCapsule(owner.agent);
    expect(ownerCapsule).toMatch(/^\[BERRY T3\|EXECUTING\|r1\|/);
    expect(capsuleBytes(ownerCapsule)).toBeLessThanOrEqual(CAPSULE_BYTE_LIMIT);

    const ownerDock = host.renderBrowserDock(owner.sessionId);
    expect(ownerDock).not.toBeNull();
    expect(ownerDock).toMatchObject({
      kind: 'berrycode-dock',
      slot: 'conversation.input.dock',
      runId: runAId,
      singleLine: true,
      viewModel: {
        visible: true,
        tone: 'running',
        badge: 'Berry T3',
      },
    });
    expect(ownerDock!.viewModel.text).toContain('T3 · EXECUTING');
    expect(ownerDock!.viewModel.text).not.toContain('\n');

    const store = host.getRetainedBucket().state.stores.get(repoRoot)!;
    const expectedDbPath = resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath;
    expect(store.dbPath).toBe(expectedDbPath);
    const dbSnapBeforeContention = snapshotSqliteReadOnly(store.dbPath, runAId);

    // 2) Session B (sess-contender): tries /berry "Conflicting T2" -> rejected cleanly, 0 tools, Dock=null, Session A untouched
    await assertContenderRejectedWithSessionConflict(host, contender, runAId, dshHome);

    // Verify Session A is completely untouched after Session B contention
    expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(host.getActiveService().getActiveRunSummary(owner.sessionId)).toMatchObject({
      runId: runAId,
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: 1,
    });
    expect(host.renderBrowserDock(owner.sessionId)?.viewModel.tone).toBe('running');
    expect(snapshotSqliteReadOnly(store.dbPath, runAId)).toEqual(dbSnapBeforeContention);

    // 3) Session C (sess-observer): T0 read-only Q&A + /berry status -> 0 B capsule, 0 tools, Dock=null, observes Run A without mutating DB
    const dbSnapBeforeObserver = snapshotSqliteReadOnly(store.dbPath, runAId);

    expect(host.visibleToolsFor(observer.agent)).toEqual(['berry_plan']);
    expect(host.renderPromptCapsule(observer.agent)).toBe('');
    expect(capsuleBytes(host.renderPromptCapsule(observer.agent))).toBe(0);
    expect(host.renderBrowserDock(observer.sessionId)).toBeNull();

    // T0 read-only Q&A tools pass cleanly without hitting Session A's lease or mutating DB
    const readRes = await host.dispatchReadOnlyTool(
      'read',
      { file_path: 'src/calculator.mjs' },
      observer,
      () => ({ isError: false, content: readFileSync(join(repoRoot, 'src/calculator.mjs'), 'utf8') }),
    );
    expect(readRes.isError).toBe(false);
    expect(readRes.content).toContain('computeOrderTotal');

    const grepRes = await host.dispatchReadOnlyTool(
      'grep',
      { pattern: 'computeOrderTotal', path: 'src' },
      observer,
      () => ({ isError: false, content: 'src/calculator.mjs:1:export function computeOrderTotal(items) {' }),
    );
    expect(grepRes.isError).toBe(false);

    // T0 usage event on observer session does NOT leak tokens into Session A's Run
    host.emit('session/event', {
      type: 'assistant/message',
      sessionId: observer.sessionId,
      usage: { uncachedInput: 500, output: 120 },
      payload: { messageId: 'obs-t0-qa-1', costUsd: 0.05 },
    });

    // Observer runs /berry status -> observes Session A's active Run read-only
    const statusReply = await host.runCommandHandler('berry', 'status', observer);
    expect(statusReply.ok).toBe(true);
    expect(statusReply.text).toContain(`run=${runAId}`);
    expect(statusReply.text).toContain('state=EXECUTING');
    expect(statusReply.text).toContain('tier=T3');
    expect(statusReply.text).toContain('rev=1');
    expect(statusReply.text).toContain('sentinel=OK');

    // Observer stays strictly T0 zero-footprint and DB is byte-for-byte unmutated
    expect(capsuleBytes(host.renderPromptCapsule(observer.agent))).toBe(0);
    expect(host.visibleToolsFor(observer.agent)).toEqual(['berry_plan']);
    expect(host.renderBrowserDock(observer.sessionId)).toBeNull();
    expect(host.getRetainedBucket().state.sessionToRun.has(observer.sessionId)).toBe(false);
    expect(snapshotSqliteReadOnly(store.dbPath, runAId)).toEqual(dbSnapBeforeObserver);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  }, Math.round(harnessBudget(20000)));

  it('Scenario 2 — Live Mid-Run HMR replacement Reload Under Active Contention', async () => {
    const { repoRoot, dshHome } = createSharedTempGitRepo();
    const hostModV1 = await importBuiltHost('s2-v1');
    const clientMod = await importBuiltClient('s2-client');
    const host = createMultiSessionCordisHost();
    const { owner, contender, observer } = makeThreeSessionContexts(repoRoot);
    host.registerAgent(owner.agent);
    host.registerAgent(contender.agent);
    host.registerAgent(observer.agent);

    const serviceV1 = await host.mountBuiltHost(hostModV1, { dshHome });
    host.mountBuiltClient(clientMod);

    const { runAId, clarReqId } = await startOwnerT3IntoExecuting(host, owner);
    await assertContenderRejectedWithSessionConflict(host, contender, runAId, dshHome);

    // Capture live pre-HMR handles & invariants
    const bucketBefore = host.getRetainedBucket();
    const storeBefore = bucketBefore.state.stores.get(repoRoot)!;
    const summaryBefore = serviceV1.getActiveRunSummary(owner.sessionId)!;
    const activeAbortController = new AbortController();
    bucketBefore.abortControllers.set('inflight-monitor', activeAbortController);

    expect(summaryBefore).toMatchObject({
      runId: runAId,
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: 1,
    });
    expect(storeBefore.assertIntegritySentinel()).toEqual({ ok: true });

    // Trigger Cordis HMR `replacement` unload + re-apply() of built packages/dsh-host/lib/index.js
    // Also verify cross-ESM-realm Symbol.for('dsh-berrycode.hmrRetainer') resolves the exact same retained bucket
    const crossRealmMod = await importBuiltHost('s2-cross-realm-check');
    expect(crossRealmMod.apply).not.toBe(hostModV1.apply);
    expect(crossRealmMod.HMR_RETAINER_SYMBOL).toBe(hostModV1.HMR_RETAINER_SYMBOL);
    expect(crossRealmMod.acquireRetainedState(crossRealmMod.name)).toBe(bucketBefore);

    const hmr = await host.triggerHmrReplacement(hostModV1, { dshHome });
    expect(hmr.unloadedToolCount).toBe(0);
    expect(hmr.unloadedCommandCount).toBe(0);
    expect(hmr.unloadedProjectionCount).toBe(0);
    expect(hmr.service).not.toBe(serviceV1);

    // Fresh module cleanly re-registered exactly 3 tools, 2 commands, 1 prompt context, 1 projection
    expect([...host.registeredTools.keys()]).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect([...host.registeredCommands.keys()]).toEqual(['berry', 'ultracode', 'superctx']);
    expect(host.promptContexts).toHaveLength(1);
    expect(host.registeredProjections.has('dsh-berrycode')).toBe(true);

    // Verify Session A retained exact 3 latched tools, active Run ID, objectiveRevision, same open SQLite store, RAM sentinel OK, un-aborted controller, and active Dock!
    const bucketAfter = host.getRetainedBucket();
    const storeAfter = bucketAfter.state.stores.get(repoRoot)!;
    expect(bucketAfter).toBe(bucketBefore);
    expect(storeAfter).toBe(storeBefore);
    expect(activeAbortController.signal.aborted).toBe(false);
    expect(storeAfter.assertIntegritySentinel()).toEqual({ ok: true });

    expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    const summaryAfter = hmr.service.getActiveRunSummary(owner.sessionId);
    expect(summaryAfter).toMatchObject({
      runId: runAId,
      tier: 3,
      state: 'EXECUTING',
      objectiveRevision: summaryBefore.objectiveRevision,
    });

    const ownerStatusPostHmr = await host.runCommandHandler('berry', 'status', owner);
    expect(ownerStatusPostHmr.ok).toBe(true);
    expect(ownerStatusPostHmr.text).toContain(`run=${runAId}`);
    expect(ownerStatusPostHmr.text).toContain('rev=1');
    expect(ownerStatusPostHmr.text).toContain('sentinel=OK');

    const ownerDockPostHmr = host.renderBrowserDock(owner.sessionId);
    expect(ownerDockPostHmr).not.toBeNull();
    expect(ownerDockPostHmr).toMatchObject({
      kind: 'berrycode-dock',
      slot: 'conversation.input.dock',
      runId: runAId,
      singleLine: true,
      viewModel: {
        visible: true,
        tone: 'running',
        badge: 'Berry T3',
      },
    });
    expect(ownerDockPostHmr!.viewModel.text).toContain('T3 · EXECUTING · r1/');
    // Compiled Browser Dock action wiring still dispatches exact slash command after HMR
    ownerDockPostHmr!.onAction('status');
    expect(host.dockSubmittedCommands).toEqual(['/berry status']);

    // Verify Session B STILL gets rejected with session conflict after HMR!
    await assertContenderRejectedWithSessionConflict(host, contender, runAId, dshHome);

    // Verify Session C STILL observes Run A read-only with 0 B capsule & null Dock after HMR
    expect(capsuleBytes(host.renderPromptCapsule(observer.agent))).toBe(0);
    expect(host.renderBrowserDock(observer.sessionId)).toBeNull();

    // Verify Session A finishes unit u-1 (real `node --test`), passes P1-P4 assess, and closes -> IDLE (Dock=null, 0 tools)
    await finishOwnerUnitAssessAndClose(host, owner, runAId, clarReqId);

    const closedRunA = storeAfter.runInShortTx((tx) => tx.getRun(runAId));
    expect(closedRunA).toMatchObject({ runId: runAId, state: 'IDLE', outcome: 'completed' });
    expect(storeAfter.getActiveRun(repoRoot)).toBeNull();
    expect(storeAfter.assertIntegritySentinel()).toEqual({ ok: true });
  }, Math.round(harnessBudget(25000)));

  it('Scenario 3 — Lawful Handoff to Session B After Session A Closes (Full Unbroken Lifecycle, Dual Valid Hash Chains, Zero Repo Pollution)', async () => {
    const { repoRoot, dshHome, headSha } = createSharedTempGitRepo();
    const expectedRepoFiles = listRepoFilesExcludingGit(repoRoot);
    const hostModV1 = await importBuiltHost('s3-v1');
    const clientMod = await importBuiltClient('s3-client');
    const host = createMultiSessionCordisHost();
    const { owner, contender, observer } = makeThreeSessionContexts(repoRoot);
    host.registerAgent(owner.agent);
    host.registerAgent(contender.agent);
    host.registerAgent(observer.agent);

    await host.mountBuiltHost(hostModV1, { dshHome });
    host.mountBuiltClient(clientMod);

    // Phase 1: Session A T3 run -> EXECUTING, Session B rejected, Session C observes read-only
    const { runAId, clarReqId } = await startOwnerT3IntoExecuting(host, owner);
    await assertContenderRejectedWithSessionConflict(host, contender, runAId, dshHome);

    const obsStatusA = await host.runCommandHandler('berry', 'status', observer);
    expect(obsStatusA.ok).toBe(true);
    expect(obsStatusA.text).toContain(`run=${runAId}`);
    expect(capsuleBytes(host.renderPromptCapsule(observer.agent))).toBe(0);
    expect(host.renderBrowserDock(observer.sessionId)).toBeNull();

    // Phase 2: Live mid-run Cordis HMR replacement -> Session B still rejected -> Session A completes u-1 + P1-P4 assess + close
    await host.triggerHmrReplacement(hostModV1, { dshHome });
    await assertContenderRejectedWithSessionConflict(host, contender, runAId, dshHome);
    await finishOwnerUnitAssessAndClose(host, owner, runAId, clarReqId);

    // Phase 3: Immediately after Session A closes, Session B starts `/berry "Follow-up T2 task"` -> succeeds cleanly!
    const startB = await host.runCommandHandler('berry', '"Follow-up T2 task"', contender);
    expect(startB.ok, startB.text).toBe(true);
    expect(startB.text).toContain('Started T2 run');
    expect(startB.text).toContain('SCOPING');

    const store = host.getRetainedBucket().state.stores.get(repoRoot)!;
    const activeRunB = store.getActiveRun(repoRoot);
    expect(activeRunB).not.toBeNull();
    const runBId = String(activeRunB!.runId);
    expect(runBId).not.toBe(runAId);
    expect(activeRunB).toMatchObject({
      runId: runBId,
      tier: 2,
      state: 'SCOPING',
      ownerSessionId: 'sess-contender',
    });

    // Session B gets exact 2 latched tools (no berry_recall for T2!) and compiled Browser Dock shows `T2 · SCOPING`
    expect(host.visibleToolsFor(contender.agent)).toEqual(['berry_plan', 'berry_step']);
    expect(host.getRetainedBucket().state.getLatchedTools(contender.sessionId)).toEqual(['berry_plan', 'berry_step']);
    const dockBScoping = host.renderBrowserDock(contender.sessionId);
    expect(dockBScoping).not.toBeNull();
    expect(dockBScoping).toMatchObject({
      kind: 'berrycode-dock',
      slot: 'conversation.input.dock',
      runId: runBId,
      singleLine: true,
      viewModel: {
        visible: true,
        tone: 'scoping',
        badge: 'Berry T2',
      },
    });
    expect(dockBScoping!.viewModel.text).toContain('T2 · SCOPING');
    expect(dockBScoping!.viewModel.text).not.toContain('\n');

    // Session A stays idle (0 tools, Dock=null) and is symmetrically blocked if it tries to preempt Session B; Session C observes Run B with 0 B capsule & Dock=null
    expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan']);
    expect(host.renderBrowserDock(owner.sessionId)).toBeNull();
    const ownerConflict = await host.runExecuteBerryCommand('/berry "Preempt Session B"', owner, { dshHome });
    expect(ownerConflict.ok).toBe(false);
    expect(ownerConflict.code).toBe('RUN_LOCKED_BY_OTHER_SESSION');
    expect(ownerConflict.text).toContain('Workspace locked by session sess-contender');
    expect(ownerConflict.text).toContain(runBId);
    expect(host.visibleToolsFor(owner.agent)).toEqual(['berry_plan']);
    expect(host.renderBrowserDock(owner.sessionId)).toBeNull();

    const obsStatusB = await host.runCommandHandler('berry', 'status', observer);
    expect(obsStatusB.ok).toBe(true);
    expect(obsStatusB.text).toContain(`run=${runBId}`);
    expect(obsStatusB.text).toContain('tier=T2');
    expect(capsuleBytes(host.renderPromptCapsule(observer.agent))).toBe(0);
    expect(host.renderBrowserDock(observer.sessionId)).toBeNull();

    const t2Preflight = await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['The invoice rendering fixture specifies its label and fixed currency amount'], blockingQuestions: [],
    }, contender);
    expect(t2Preflight.isError, String(t2Preflight.content)).toBe(false);
    expect(parseToolJson(t2Preflight)).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // Session B locks plan -> EXECUTING (Dock shows T2 · EXECUTING, tone: 'running')
    const lockBRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: 'REQ-B1',
            kind: 'REQ',
            statement: 'formatInvoiceLine formats label and 2-decimal USD amount in src/formatter.mjs',
          },
        ],
        units: [
          {
            unitId: 'u-b1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement formatInvoiceLine',
            reqIds: ['REQ-B1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/formatter.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-fmt',
            reqIds: ['REQ-B1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/formatter.test.mjs'],
            lockedTestPaths: ['tests/formatter.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      contender,
    );
    expect(lockBRes.isError, lockBRes.content).toBe(false);
    expect(parseToolJson(lockBRes)).toMatchObject({ ok: true, runId: runBId, state: 'EXECUTING' });

    const dockBExec = host.renderBrowserDock(contender.sessionId);
    expect(dockBExec).not.toBeNull();
    expect(dockBExec!.viewModel.tone).toBe('running');
    expect(dockBExec!.viewModel.text).toContain('T2 · EXECUTING');

    // Session B claims u-b1, implements src/formatter.mjs, submits u-b1 (real `node --test`), and closes cleanly
    const claimBRes = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-b1' }, contender);
    expect(claimBRes.isError, claimBRes.content).toBe(false);

    const writeBRes = await host.dispatchWriteTool(
      'src/formatter.mjs',
      [
        'export function formatInvoiceLine(label, amount) {',
        '  return `${label}: $${Number(amount).toFixed(2)}`;',
        '}',
        '',
      ].join('\n'),
      contender,
    );
    expect(writeBRes.isError, writeBRes.content).toBe(false);

    const submitBRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-b1', changedPaths: ['src/formatter.mjs'] },
      contender,
    );
    expect(submitBRes.isError, submitBRes.content).toBe(false);
    const submitBBody = parseToolJson(submitBRes);
    expect(submitBBody).toMatchObject({
      ok: true,
      runId: runBId,
      unitId: 'u-b1',
      unitStatus: 'done',
      state: 'VERIFYING',
    });
    const receiptsB = submitBBody.receipts as Array<{ readonly oracleId: string; readonly ok: boolean; readonly exitCode: number }>;
    expect(receiptsB).toHaveLength(1);
    expect(receiptsB[0]).toMatchObject({ oracleId: 'orc-fmt', ok: true, exitCode: 0 });

    const closeBRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed follow-up T2 formatter task with real node --test.' },
      contender,
    );
    expect(closeBRes.isError, closeBRes.content).toBe(false);
    expect(parseToolJson(closeBRes)).toMatchObject({
      ok: true,
      runId: runBId,
      state: 'IDLE',
      outcome: 'completed',
    });

    // Session B flips cleanly to IDLE / completed: Dock=null, 0 latched tools, 0 B capsule
    expect(host.getActiveService().getActiveRunSummary(contender.sessionId)).toBeNull();
    expect(host.renderBrowserDock(contender.sessionId)).toBeNull();
    expect(host.visibleToolsFor(contender.agent)).toEqual(['berry_plan']);
    expect(capsuleBytes(host.renderPromptCapsule(contender.agent))).toBe(0);

    // Verify BOTH Run A and Run B persist in the SAME external state.db with independent valid SHA-256 event hash chains
    const expectedDbPath = resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath;
    expect(store.dbPath).toBe(expectedDbPath);
    expect(existsSync(expectedDbPath)).toBe(true);
    expect(expectedDbPath.startsWith(repoRoot)).toBe(false);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    const finalRunA = store.runInShortTx((tx) => tx.getRun(runAId));
    const finalRunB = store.runInShortTx((tx) => tx.getRun(runBId));
    expect(finalRunA).toMatchObject({
      runId: runAId,
      tier: 3,
      state: 'IDLE',
      outcome: 'completed',
      ownerSessionId: 'sess-owner',
    });
    expect(finalRunB).toMatchObject({
      runId: runBId,
      tier: 2,
      state: 'IDLE',
      outcome: 'completed',
      ownerSessionId: 'sess-contender',
    });

    const eventsA = store.listEvents(runAId);
    const eventsB = store.listEvents(runBId);
    expect(eventsA.length).toBeGreaterThanOrEqual(5);
    expect(eventsB.length).toBeGreaterThanOrEqual(4);
    expect(eventsA.every((e) => e.runId === runAId && /^[0-9a-f]{64}$/.test(e.eventHash))).toBe(true);
    expect(eventsB.every((e) => e.runId === runBId && /^[0-9a-f]{64}$/.test(e.eventHash))).toBe(true);

    const chainA = verifyEventHashChain(eventsA);
    const chainB = verifyEventHashChain(eventsB);
    expect(chainA).toMatchObject({ ok: true, headHash: eventsA[eventsA.length - 1]!.eventHash });
    expect(chainB).toMatchObject({ ok: true, headHash: eventsB[eventsB.length - 1]!.eventHash });
    if (!chainA.ok || !chainB.ok) throw new Error('Expected both event hash chains to be valid');
    expect(chainA.headHash).not.toBe(GENESIS_HASH);
    expect(chainB.headHash).not.toBe(GENESIS_HASH);
    expect(chainA.headHash).not.toBe(chainB.headHash);

    // Cross-check directly against read-only SQLite file that exactly 2 independent runs exist
    const roDb = new DatabaseSync(expectedDbPath, { readOnly: true });
    try {
      const rows = roDb
        .prepare('SELECT run_id, tier, state, outcome, owner_session_id FROM runs ORDER BY started_at ASC')
        .all() as Array<{ run_id: string; tier: number; state: string; outcome: string; owner_session_id: string }>;
      expect(rows).toEqual([
        { run_id: runAId, tier: 3, state: 'IDLE', outcome: 'completed', owner_session_id: 'sess-owner' },
        { run_id: runBId, tier: 2, state: 'IDLE', outcome: 'completed', owner_session_id: 'sess-contender' },
      ]);
    } finally {
      roDb.close();
    }

    // Verify ZERO repo pollution: exact tracked file tree, no .berrycode / .dsh / state.db* / index.lock, HEAD intact
    expect(existsSync(join(repoRoot, '.berrycode'))).toBe(false);
    expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);
    expect(existsSync(join(repoRoot, 'state.db'))).toBe(false);
    expect(existsSync(join(repoRoot, '.git', 'index.lock'))).toBe(false);
    expect(listRepoFilesExcludingGit(repoRoot)).toEqual(expectedRepoFiles);
    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headSha);

    const porcelainLines = gitSync(repoRoot, ['status', '--porcelain'])
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
    expect(porcelainLines).toEqual(['M src/calculator.mjs', 'M src/formatter.mjs']);
  }, Math.round(harnessBudget(25000)));
});
