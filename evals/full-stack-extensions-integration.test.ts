import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harnessBudget } from '../examples/perf-budget.mjs';
import * as cockpitPlugin from '../extensions/dsh-berrycode-cockpit/src/index.js';
import * as mutatorPlugin from '../extensions/dsh-berrycode-mutator/src/index.js';
import * as parallelPlugin from '../extensions/dsh-berrycode-parallel/src/index.js';
import type {
  BerrycodeService,
  BerrycodeVerifierExt,
  InPlaceOracleInput,
  OracleExecutionReceipt,
  WorkspaceSlotPort,
} from '../packages/core/src/ports.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BUILT_HOST_BUNDLE = join(REPO_ROOT, 'packages', 'dsh-host', 'lib', 'index.js');

interface LiveAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface LiveExecCtx {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: LiveAgent;
}

interface LiveToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface LiveToolDef {
  readonly name: string;
  readonly when?: (agent?: LiveAgent) => boolean;
  readonly execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<LiveToolResult>;
}

interface LiveCommandDef {
  readonly name: string;
  readonly execute: (execCtx: LiveExecCtx, args: string) => Promise<string>;
}

interface WorkflowStartOpts {
  readonly script: string;
  readonly meta: { readonly name: string; readonly description: string };
  readonly args?: Record<string, unknown>;
  readonly parent?: LiveAgent;
}

interface WorkflowRunHandle {
  readonly id: string;
  readonly agentsStarted?: number;
  readonly result: Promise<unknown>;
}

interface BuiltBerrycodeService extends BerrycodeService {
  readonly getVerifiers: () => readonly BerrycodeVerifierExt[];
  readonly getWorkspaceSlot: () => WorkspaceSlotPort | null;
}

interface BuiltHostBundleModule {
  readonly name: string;
  readonly inject: readonly string[];
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly PREFLIGHT_WORKFLOW_META: { readonly name: string; readonly description: string };
  readonly PREFLIGHT_WORKFLOW_SCRIPT: string;
  readonly ASSESSMENT_WORKFLOW_META: { readonly name: string; readonly description: string };
  readonly ASSESSMENT_WORKFLOW_SCRIPT: string;
  readonly apply: (ctx: Record<string, unknown>, config?: Record<string, unknown>) => BuiltBerrycodeService;
  readonly acquireRetainedState: (pluginName: string) => {
    readonly state: {
      readonly stores: Map<string, { readonly dbPath: string; readonly close: () => void }>;
      readonly disposeAllStores: () => void;
    };
  };
  readonly isHostAttestedWorkflowId: (state: unknown, runId: string, workflowId: string) => boolean;
}

interface CordisPluginLike<TResult = unknown, TConfig = Record<string, unknown>> {
  readonly name: string;
  readonly inject?: readonly string[];
  readonly provide?: readonly string[];
  readonly apply: (ctx: Record<string, unknown>, config: TConfig) => TResult;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function listWorktrees(repoRoot: string): string[] {
  const out = gitSync(repoRoot, ['worktree', 'list', '--porcelain']);
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => realpathSync(line.slice('worktree '.length).trim()));
}

function parseToolJson(res: LiveToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content) as Record<string, unknown>;
}

function buildRawQueryObject(searchParams: URLSearchParams): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    Object.defineProperty(query, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return query;
}

async function createLiveCordisHost() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { readonly def: LiveToolDef; readonly when?: (agent?: LiveAgent) => boolean }>();
  const commandsMap = new Map<string, LiveCommandDef>();
  const routes = new Map<string, cockpitPlugin.CockpitRouteHandler>();
  const guards: Array<(exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined> = [];
  const scopeDisposers: Array<() => void> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };

  const server: Server = createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const handler = routes.get(parsed.pathname);
    if (!handler) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ok: false, error: 'ROUTE_NOT_FOUND' }));
      return;
    }
    const reply = handler({
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: buildRawQueryObject(parsed.searchParams),
    });
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    systemPrompt: {
      context: () => () => {},
    },
    goals: {
      create: async (opts: { readonly objective: string }) => ({
        id: `goal-fullstack-${Date.now()}`,
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: {
      start: (opts: WorkflowStartOpts) => workflowHandler(opts),
    },
    sessionProjections: {
      register: () => () => {},
      appendPluginRecord: () => {},
    },
    http: {
      get: (path: string, handler: cockpitPlugin.CockpitRouteHandler) => {
        routes.set(path, handler);
        return () => {
          if (routes.get(path) === handler) routes.delete(path);
        };
      },
    },
    commands: {
      register: (def: LiveCommandDef) => {
        commandsMap.set(def.name, def);
        return () => {
          if (commandsMap.get(def.name) === def) commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def: LiveToolDef, options?: { readonly when?: (agent?: LiveAgent) => boolean }) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => {
          if (toolsMap.get(def.name)?.def === def) toolsMap.delete(def.name);
        };
      },
      guard: (fn: (exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      get: (toolName: string) => toolsMap.get(toolName)?.def,
    },
  };

  function createScopedContext(): { readonly ctx: Record<string, unknown>; readonly disposeScope: () => void } {
    const cleanups: Array<() => void> = [];
    let scopeDisposed = false;

    const scopedCtx: Record<string, unknown> = {
      get: <T = unknown>(svcName: string): T | undefined => services[svcName] as T | undefined,
      provide: (svcName: string, val: unknown) => {
        services[svcName] = val;
        scopedCtx[svcName] = val;
      },
      inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void) => {
        if (deps.every((d) => d in services)) {
          void cb(scopedCtx);
        }
        return () => {};
      },
      on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
        const list = listeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(fn);
        else list.push(fn);
        listeners.set(event, list);
        const off = () => {
          const cur = listeners.get(event);
          const idx = cur ? cur.indexOf(fn) : -1;
          if (idx >= 0) cur!.splice(idx, 1);
        };
        cleanups.push(off);
        return off;
      },
      plugin: () => undefined,
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
          return () => {
            const idx = cleanups.indexOf(cleanup);
            if (idx >= 0) cleanups.splice(idx, 1);
            cleanup();
          };
        }
        return () => {};
      },
    };

    for (const [k, v] of Object.entries(services)) {
      scopedCtx[k] = v;
    }

    const proxyCtx = new Proxy(scopedCtx, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target) && prop in services) {
          return services[prop];
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const disposeScope = (): void => {
      if (scopeDisposed) return;
      scopeDisposed = true;
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    };
    scopeDisposers.push(disposeScope);
    return { ctx: proxyCtx, disposeScope };
  }

  function mountPlugin<TResult, TConfig>(
    plugin: CordisPluginLike<TResult, TConfig>,
    config: TConfig,
  ): { readonly result: TResult; readonly disposeScope: () => void } {
    for (const dep of plugin.inject ?? []) {
      if (!(dep in services) || services[dep] === undefined) {
        throw new Error(`Cordis host: plugin "${plugin.name}" requires missing service "${dep}"`);
      }
    }
    const { ctx, disposeScope } = createScopedContext();
    const result = plugin.apply(ctx, config);
    return { result, disposeScope };
  }

  async function dispatch(
    exec: Record<string, unknown>,
    leaf: () => Promise<LiveToolResult>,
  ): Promise<LiveToolResult> {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = (await fn(exec)) as { kind?: string; reason?: string; info?: unknown } | undefined;
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async (): Promise<LiveToolResult> => {
      if (idx < middlewares.length) {
        return (await middlewares[idx++]!(exec, next)) as LiveToolResult;
      }
      return leaf();
    };
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) {
      await fn(exec, result);
    }
    return result;
  }

  return {
    baseUrl,
    routes,
    services,
    mountPlugin,
    setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle) => {
      workflowHandler = fn;
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    visibleToolsFor: (agent: LiveAgent): string[] =>
      [...toolsMap.values()].filter((entry) => entry.when?.(agent) === true).map((entry) => entry.def.name),
    runCommand: async (cmdName: string, args: string, execCtx: LiveExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    callTool: async (
      toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
      args: Record<string, unknown>,
      execCtx: LiveExecCtx,
    ): Promise<LiveToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispose: async (): Promise<void> => {
      while (scopeDisposers.length > 0) {
        scopeDisposers.pop()?.();
      }
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

// `shuffle: false`: this suite is ONE live-host lifecycle (boot → mutate/commit →
// closeout → unload). Stages 2→3→4 are inherently ordered and share the same host
// and run, so reordering them is not a meaningful perturbation — making each stage
// standalone would require booting a fresh Cordis host per stage and would break the
// suite's "ONE live Cordis host" contract. The genuine defect (a test that performed
// global setup) is fixed by hoisting that setup into `beforeAll` below, so every
// stage can also be run on its own (e.g. `-t 'Test 2'`).
describe('Full-Stack Extensions Integration (built dsh-berrycode + mutator + cockpit + parallel on ONE live Cordis host)', { shuffle: false }, () => {
  const sessionId = 'sess-fullstack-e2e';

  let tmpRoot = '';
  let repoRoot = '';
  let dshHome = '';
  let slotsBaseDir = '';
  let hostMod: BuiltHostBundleModule | undefined;
  let host: Awaited<ReturnType<typeof createLiveCordisHost>> | undefined;
  let service: BuiltBerrycodeService | undefined;
  let runtimeState: ReturnType<BuiltHostBundleModule['acquireRetainedState']>['state'] | undefined;
  let disposeMutator: (() => void) | undefined;
  let cockpitHandle: cockpitPlugin.CockpitHandle | undefined;
  let disposeParallel: (() => void) | undefined;
  let runId = '';
  let leadAgent: LiveAgent;
  let execCtx: LiveExecCtx;
  let beforeMutatorTmpDirs: Set<string>;
  let beforeSlotTmpDirs: Set<string>;
  let origTmpDir: string | undefined;

  afterAll(async () => {
    try {
      disposeMutator?.();
      cockpitHandle?.dispose();
      disposeParallel?.();
    } finally {
      await host?.dispose();
      if (hostMod) {
        const retainerMap = (
          globalThis as Record<symbol, Map<string, { state?: { disposeAllStores?: () => void } }> | undefined>
        )[hostMod.HMR_RETAINER_SYMBOL];
        const bucket = retainerMap?.get(hostMod.name);
        bucket?.state?.disposeAllStores?.();
        retainerMap?.delete(hostMod.name);
      }
      if (origTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = origTmpDir;
      if (tmpRoot && existsSync(tmpRoot)) {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  });

  // Boot-time facts captured by `beforeAll` and asserted by Test 1. They are
  // captured rather than asserted inline because later stages mutate the run.
  let startReply = '';
  let visibleToolsAtStart: string[] = [];
  let t1Status:
    | { status: number; headers: Record<string, string>; json: Record<string, unknown> }
    | undefined;
  let t1Wiring: { verifierIds: string[]; cockpitRoute: boolean; slotPresent: boolean } | undefined;
  let t1Store:
    | { defined: boolean; underDshHome: boolean; outsideRepo: boolean; repoDshAbsent: boolean }
    | undefined;

  beforeAll(async () => {
    expect(existsSync(BUILT_HOST_BUNDLE), `Missing built host bundle at ${BUILT_HOST_BUNDLE}`).toBe(true);

    // Seed isolated temp Git repo + external $DSH_HOME + parallel slot base dir + isolated TMPDIR
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-fullstack-ext-')));
    const isolatedTmp = join(tmpRoot, 'tmp');
    mkdirSync(isolatedTmp, { recursive: true });
    origTmpDir = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmp;
    beforeMutatorTmpDirs = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-')));
    beforeSlotTmpDirs = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith('berry-slot-')));
    repoRoot = join(tmpRoot, 'repo');
    dshHome = join(tmpRoot, 'dsh-home');
    slotsBaseDir = join(tmpRoot, 'slots');
    mkdirSync(join(repoRoot, 'src'), { recursive: true });
    mkdirSync(join(repoRoot, 'tests'), { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(slotsBaseDir, { recursive: true });

    writeFileSync(join(repoRoot, 'README.md'), '# Full-Stack Extensions E2E Fixture\n', 'utf8');
    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Berry FullStack E2E']);
    gitSync(repoRoot, ['config', 'user.email', 'fullstack@berrycode.local']);
    gitSync(repoRoot, ['add', '-A']);
    gitSync(repoRoot, ['commit', '-m', 'chore: seed full-stack extensions fixture']);

    leadAgent = { id: 'lead-fullstack', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    execCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

    // Load the REAL built packages/dsh-host/lib/index.js bundle
    hostMod = (await import(
      `${pathToFileURL(BUILT_HOST_BUNDLE).href}?fullstack-ext=${Date.now()}`
    )) as BuiltHostBundleModule;

    // Boot ONE live Cordis host and mount dsh-berrycode + all 3 optional extensions simultaneously
    host = await createLiveCordisHost();
    service = host.mountPlugin(hostMod, { dshHome }).result;
    runtimeState = hostMod.acquireRetainedState(hostMod.name).state;

    disposeMutator = host.mountPlugin(mutatorPlugin, {}).result;
    cockpitHandle = host.mountPlugin(cockpitPlugin, {}).result;
    disposeParallel = host.mountPlugin(parallelPlugin, { repoRoot, baseDir: slotsBaseDir }).result;

    // Snapshot the live wiring at boot time; Test 1 asserts it. Captured here so the
    // assertion keeps its meaning even though Test 4 later unloads the extensions.
    t1Wiring = {
      verifierIds: service.getVerifiers().map((v) => v.id),
      cockpitRoute: host.routes.has(cockpitPlugin.COCKPIT_STATUS_ROUTE),
      slotPresent: service.getWorkspaceSlot() !== null,
    };

    // Start T3 UltraCode run via real built /berry ultracode command
    startReply = await host.runCommand(
      'berry',
      'ultracode "Implement threshold boundary guard with mutation-proof tests" --budget 15 --hours 2',
      execCtx,
    );
    visibleToolsAtStart = host.visibleToolsFor(leadAgent);

    const store = runtimeState.stores.get(repoRoot);
    t1Store = {
      defined: store !== undefined,
      underDshHome: Boolean(store?.dbPath.startsWith(dshHome)),
      outsideRepo: Boolean(store && !store.dbPath.startsWith(repoRoot)),
      repoDshAbsent: !existsSync(join(repoRoot, '.dsh')),
    };

    // 1) GET /api/berrycode.v1/status?sessionId=... -> 200, active: true, state: "SCOPING", security headers
    const statusRes = await fetch(
      `${host.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
    );
    const statusJson = (await statusRes.json()) as Record<string, unknown>;
    t1Status = {
      status: statusRes.status,
      headers: Object.fromEntries(statusRes.headers) as Record<string, string>,
      json: statusJson,
    };
    runId = String((statusJson.summary as { runId?: string } | null | undefined)?.runId ?? '');
  }, Math.round(harnessBudget(30_000)));

  it('Test 1 — Live 4-Plugin Boot & cockpit Real-Time HTTP Telemetry', async () => {
    expect(hostMod!.name).toBe('dsh-berrycode');
    expect(hostMod!.inject).toEqual(['agents', 'tools']);
    expect(hostMod!.provide).toEqual(['berrycode']);

    // Verify all 3 optional extensions declare Cordis inject = ['berrycode']
    expect(mutatorPlugin.name).toBe('dsh-berrycode-mutator');
    expect(mutatorPlugin.inject).toEqual(['berrycode']);
    expect(cockpitPlugin.name).toBe('dsh-berrycode-cockpit');
    expect(cockpitPlugin.inject).toEqual(['berrycode']);
    expect(parallelPlugin.name).toBe('dsh-berrycode-parallel');
    expect(parallelPlugin.inject).toEqual(['berrycode']);

    expect(host!.services.berrycode).toBe(service);

    // Confirm all 3 optional extensions are simultaneously wired onto the live service
    expect(t1Wiring!.verifierIds).toEqual(['dsh-berrycode-mutator']);
    expect(t1Wiring!.cockpitRoute).toBe(true);
    expect(t1Wiring!.slotPresent).toBe(true);

    // The built /berry ultracode command really started a T3 run in SCOPING
    expect(startReply).toContain('Started T3 run');
    expect(startReply).toContain('(SCOPING)');
    expect(visibleToolsAtStart).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    // Store lives outside the repo, under $DSH_HOME
    expect(t1Store).toEqual({ defined: true, underDshHome: true, outsideRepo: true, repoDshAbsent: true });

    expect(t1Status!.status).toBe(200);
    expect(t1Status!.headers['cache-control']).toBe('no-store');
    expect(t1Status!.headers['x-content-type-options']).toBe('nosniff');
    expect(t1Status!.headers['content-type']).toContain('application/json');

    const statusJson = t1Status!.json as unknown as {
      ok: boolean;
      apiVersion: string;
      readOnly: boolean;
      sessionId: string;
      active: boolean;
      summary: { runId: string; tier: number; state: string } | null;
      drawer: cockpitPlugin.SidebarDrawerPayload;
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.apiVersion).toBe('berrycode.v1');
    expect(statusJson.readOnly).toBe(true);
    expect(statusJson.sessionId).toBe(sessionId);
    expect(statusJson.active).toBe(true);
    expect(statusJson.summary).not.toBeNull();
    expect(statusJson.summary!.tier).toBe(3);
    expect(statusJson.summary!.state).toBe('SCOPING');
    expect(statusJson.drawer.visible).toBe(true);
    expect(statusJson.drawer.badge).toBe('T3 · SCOPING');
    expect(runId).toMatch(/^run-/);

    // 2) POST /api/berrycode.v1/status?sessionId=... -> 405 with Allow: GET
    const postRes = await fetch(
      `${host!.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
      { method: 'POST' },
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('allow')).toBe('GET');
    expect(postRes.headers.get('cache-control')).toBe('no-store');
    expect(postRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await postRes.json()).toEqual({ ok: false, error: 'METHOD_NOT_ALLOWED' });

    // 3) GET /api/berrycode.v1/status?sessionId=__proto__ -> 400
    const protoRes = await fetch(
      `${host!.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=__proto__`,
    );
    expect(protoRes.status).toBe(400);
    expect(protoRes.headers.get('cache-control')).toBe('no-store');
    expect(protoRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await protoRes.json()).toEqual({ ok: false, error: 'INVALID_SESSION_ID' });
  });

  it('Test 2 — parallel Isolated Worktree Slot + mutator Rung-5 Survival Catch -> Fix -> Clean --only Commit Integration', async () => {
    expect(service).toBeDefined();
    expect(runId).toMatch(/^run-/);

    const slotPort = service!.getWorkspaceSlot();
    const mutatorVerifier = service!.getVerifiers().find((v) => v.id === 'dsh-berrycode-mutator');
    expect(slotPort).not.toBeNull();
    expect(mutatorVerifier).toBeDefined();

    // Pre-stage an unrelated file in repoRoot BEFORE slot integration to prove --only commit isolation
    const unrelatedRel = 'notes/unrelated-staged.txt';
    const unrelatedContent = 'human pre-staged draft: must stay staged and uncommitted\n';
    mkdirSync(join(repoRoot, 'notes'), { recursive: true });
    writeFileSync(join(repoRoot, unrelatedRel), unrelatedContent, 'utf8');
    gitSync(repoRoot, ['add', unrelatedRel]);
    expect(gitSync(repoRoot, ['diff', '--cached', '--name-only'])).toBe(unrelatedRel);

    const headBefore = gitSync(repoRoot, ['rev-parse', 'HEAD']);

    // Acquire isolated worktree slot via parallel extension
    const slot = await slotPort!.acquireSlot(runId, 'u-threshold');
    expect(slot.slotPath).not.toBe(repoRoot);
    expect(existsSync(slot.slotPath)).toBe(true);
    expect(listWorktrees(repoRoot)).toHaveLength(2);

    // Write boundary implementation (x >= 10) + weak test (skips exact x === 10 boundary) inside isolated slot
    const boundaryImpl = [
      'export function meetsThreshold(x) {',
      '  return x >= 10;',
      '}',
      '',
    ].join('\n');
    const weakTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { meetsThreshold } from '../src/threshold.mjs';",
      '',
      "test('weak threshold check skips exact boundary x === 10', () => {",
      '  assert.equal(meetsThreshold(15), true);',
      '  assert.equal(meetsThreshold(5), false);',
      '});',
      '',
    ].join('\n');

    mkdirSync(join(slot.slotPath, 'src'), { recursive: true });
    mkdirSync(join(slot.slotPath, 'tests'), { recursive: true });
    writeFileSync(join(slot.slotPath, 'src', 'threshold.mjs'), boundaryImpl, 'utf8');
    writeFileSync(join(slot.slotPath, 'tests', 'threshold.test.mjs'), weakTest, 'utf8');

    // Live repoRoot remains completely untouched before verified integration
    expect(existsSync(join(repoRoot, 'src', 'threshold.mjs'))).toBe(false);
    expect(existsSync(join(repoRoot, 'tests', 'threshold.test.mjs'))).toBe(false);

    const makeOracleInput = (cwd: string, digest: string): InPlaceOracleInput => ({
      repoRoot: cwd,
      oracleId: 'orc-threshold',
      kind: 'unit',
      argv: [process.execPath, '--test', 'tests/threshold.test.mjs'],
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: digest,
    });

    // Run mutator Rung-5 verifier inside slot via parallel.integrateSlot verify() -> catches surviving mutant (>= -> >)
    let weakReceipt: OracleExecutionReceipt | undefined;
    const rejectedIntegration = await slotPort!.integrateSlot(slot.slotPath, async (cwd) => {
      expect(cwd).toBe(slot.slotPath);
      weakReceipt = await mutatorVerifier!.verify(makeOracleInput(cwd, 'slot-weak-v1'));
      return weakReceipt.ok;
    });

    expect(weakReceipt).toBeDefined();
    expect(weakReceipt!.ok).toBe(false);
    expect(weakReceipt!.exitCode).toBe(1);
    expect(weakReceipt!.passedCount).toBe(0);
    expect(weakReceipt!.failedCount).toBe(1);
    expect(weakReceipt!.errorCode).toBe('ORACLE_FAILED');
    expect(weakReceipt!.failureCategory).toBe('DETERMINISTIC_CODE_DEFECT');
    expect(weakReceipt!.summary).toContain('src/threshold.mjs:2(>= -> >)');
    expect(rejectedIntegration).toEqual({ ok: false });

    // Confirm mutator never mutated the live slot file and failed integration left repoRoot untouched
    expect(readFileSync(join(slot.slotPath, 'src', 'threshold.mjs'), 'utf8')).toBe(boundaryImpl);
    expect(existsSync(join(repoRoot, 'src', 'threshold.mjs'))).toBe(false);
    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // Strengthen test to pin exact boundary x === 10 (and x === 9)
    const strongTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { meetsThreshold } from '../src/threshold.mjs';",
      '',
      "test('meetsThreshold pins exact x === 10 boundary', () => {",
      '  assert.equal(meetsThreshold(15), true);',
      '  assert.equal(meetsThreshold(10), true);',
      '  assert.equal(meetsThreshold(9), false);',
      '  assert.equal(meetsThreshold(5), false);',
      '});',
      '',
    ].join('\n');
    writeFileSync(join(slot.slotPath, 'tests', 'threshold.test.mjs'), strongTest, 'utf8');

    // Re-run integration: mutator kills 100% mutants (ok: true) -> parallel commits --only to repoRoot
    let strongReceipt: OracleExecutionReceipt | undefined;
    const acceptedIntegration = await slotPort!.integrateSlot(slot.slotPath, async (cwd) => {
      expect(cwd).toBe(slot.slotPath);
      strongReceipt = await mutatorVerifier!.verify(makeOracleInput(cwd, 'slot-strong-v2'));
      return strongReceipt.ok;
    });

    expect(strongReceipt).toBeDefined();
    expect(strongReceipt!.ok).toBe(true);
    expect(strongReceipt!.exitCode).toBe(0);
    expect(strongReceipt!.passedCount).toBe(1);
    expect(strongReceipt!.failedCount).toBe(0);
    expect(strongReceipt!.summary).toContain('killed 1/1 mutants (0 survived)');

    expect(acceptedIntegration.ok).toBe(true);
    expect(acceptedIntegration.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(acceptedIntegration.commitSha).not.toBe(headBefore);
    expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(acceptedIntegration.commitSha);

    // Verify --only commit included ONLY slot files and did NOT touch the unrelated pre-staged file
    const committedFiles = gitSync(repoRoot, ['show', '--name-only', '--pretty=', 'HEAD'])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    expect(committedFiles).toEqual(['src/threshold.mjs', 'tests/threshold.test.mjs']);
    expect(gitSync(repoRoot, ['diff', '--cached', '--name-only'])).toBe(unrelatedRel);
    expect(readFileSync(join(repoRoot, unrelatedRel), 'utf8')).toBe(unrelatedContent);
    expect(readFileSync(join(repoRoot, 'src', 'threshold.mjs'), 'utf8')).toBe(boundaryImpl);
    expect(readFileSync(join(repoRoot, 'tests', 'threshold.test.mjs'), 'utf8')).toBe(strongTest);

    // Release isolated slot -> leaves git worktree list completely clean
    await slot.release();
    expect(existsSync(slot.slotPath)).toBe(false);
    expect(listWorktrees(repoRoot)).toEqual([realpathSync(repoRoot)]);
  });

  it('Test 3 — Full Host Closeout (berry_step(submit_unit) -> P1-P4 assess -> close) & cockpit Post-Close IDLE Telemetry', async () => {
    expect(host).toBeDefined();
    expect(hostMod).toBeDefined();
    expect(cockpitHandle).toBeDefined();
    expect(runtimeState).toBeDefined();

    // 1) T3 Preflight (host-direct 3-agent workflow) + record_clarification
    host!.setWorkflowHandler(async (opts) => {
      expect(opts.script).toBe(hostMod!.PREFLIGHT_WORKFLOW_SCRIPT);
      expect(opts.meta).toEqual(hostMod!.PREFLIGHT_WORKFLOW_META);
      return {
        id: 'wf-fullstack-preflight',
        agentsStarted: 3,
        result: Promise.resolve({
          codebaseSummary: 'Threshold guard module in src/threshold.mjs verified by tests/threshold.test.mjs.',
          candidateRequirements: [
            {
              id: 'REQ-THRESH-1',
              kind: 'REQ',
              statement: 'Implement meetsThreshold(x) returning x >= 10 with exact boundary test',
              source: 'objective',
            },
          ],
          autoResolvedDecisions: [
            { topic: 'Test runner', decision: 'node --test', evidence: 'tests/threshold.test.mjs:1' },
          ],
          blockingQuestions: [],
        }),
      };
    });

    const preflightRes = await host!.callTool('berry_plan', { action: 'preflight' }, execCtx);
    expect(preflightRes.isError).toBe(false);
    expect(parseToolJson(preflightRes)).toMatchObject({ ok: true, workflowId: 'wf-fullstack-preflight' });

    const clarRes = await host!.callTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx);
    expect(clarRes.isError).toBe(false);
    expect(parseToolJson(clarRes)).toMatchObject({ ok: true, ultracodeClarified: true });

    // 2) lock_plan -> transitions SCOPING -> EXECUTING
    const lockRes = await host!.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: 'REQ-THRESH-1',
            kind: 'REQ',
            statement: 'Implement meetsThreshold(x) returning x >= 10 with boundary unit test',
          },
        ],
        units: [
          {
            unitId: 'u-threshold',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Verify meetsThreshold boundary guard',
            reqIds: ['REQ-THRESH-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/threshold.mjs', 'tests/threshold.test.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-threshold',
            reqIds: ['REQ-THRESH-1'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/threshold.test.mjs'],
            lockedTestPaths: ['tests/threshold.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    expect(parseToolJson(lockRes)).toMatchObject({ ok: true, state: 'EXECUTING' });

    // 3) claim_unit -> submit_unit (executes live mounted mutator Rung-5 verifier through real built host)
    const claimRes = await host!.callTool('berry_step', { action: 'claim_unit', unitId: 'u-threshold' }, execCtx);
    expect(claimRes.isError).toBe(false);
    expect(parseToolJson(claimRes)).toMatchObject({ ok: true, status: 'in_progress' });

    const submitRes = await host!.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-threshold', changedPaths: ['src/threshold.mjs'] },
      execCtx,
    );
    expect(submitRes.isError).toBe(false);
    const submitBody = parseToolJson(submitRes) as {
      ok: boolean;
      unitStatus: string;
      state: string;
      receipts: Array<{ ok: boolean; passedCount: number; failedCount: number; summary: string }>;
    };
    expect(submitBody).toMatchObject({ ok: true, unitStatus: 'done', state: 'VERIFYING' });
    expect(submitBody.receipts).toHaveLength(1);
    expect(submitBody.receipts[0]).toMatchObject({ ok: true, passedCount: 1, failedCount: 0 });
    expect(submitBody.receipts[0]!.summary).toContain('Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)');

    // Cockpit live HTTP telemetry tracks VERIFYING + 100% requirement coverage before close
    const verifyingHttp = await fetch(
      `${host!.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(verifyingHttp.status).toBe(200);
    const verifyingJson = (await verifyingHttp.json()) as {
      active: boolean;
      summary: { state: string; provenReqs: number; totalReqs: number };
      drawer: cockpitPlugin.SidebarDrawerPayload;
    };
    expect(verifyingJson.active).toBe(true);
    expect(verifyingJson.summary).toMatchObject({ state: 'VERIFYING', provenReqs: 1, totalReqs: 1 });
    expect(verifyingJson.drawer.progress.percent).toBe(100);

    // 4) Host-direct P1-P4 final_100pct assessment
    host!.setWorkflowHandler(async (opts) => {
      expect(opts.script).toBe(hostMod!.ASSESSMENT_WORKFLOW_SCRIPT);
      expect(opts.meta).toEqual(hostMod!.ASSESSMENT_WORKFLOW_META);
      host!.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-req',
        toolName: 'read',
        payload: { callId: 'fullstack-p2-1' },
      });
      host!.emit('session/event', {
        type: 'tool/executed',
        agentId: 'aud-ev',
        toolName: 'grep',
        payload: { callId: 'fullstack-p2-2' },
      });
      return {
        id: 'wf-fullstack-final-100pct',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'REQ-THRESH-1', status: 'VERIFIED_100', evidenceRef: 'src/threshold.mjs:2', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const assessRes = await host!.callTool(
      'berry_step',
      { action: 'assess', checkpoint: 'final_100pct' },
      execCtx,
    );
    expect(assessRes.isError).toBe(false);
    expect(parseToolJson(assessRes)).toMatchObject({
      ok: true,
      checkpoint: 'final_100pct',
      verdict: 'READY_FOR_100PCT_CLOSEOUT',
      workflowId: 'wf-fullstack-final-100pct',
    });
    expect(hostMod!.isHostAttestedWorkflowId(runtimeState, runId, 'wf-fullstack-final-100pct')).toBe(true);

    // 5) Close run -> IDLE / completed
    const closeRes = await host!.callTool(
      'berry_step',
      { action: 'close', finalSummary: 'Full-stack extensions T3 run completed with 100% mutation & P1-P4 proof.' },
      execCtx,
    );
    expect(closeRes.isError).toBe(false);
    expect(parseToolJson(closeRes)).toMatchObject({
      ok: true,
      runId,
      state: 'IDLE',
      outcome: 'completed',
    });
    expect(host!.visibleToolsFor(leadAgent)).toEqual(['berry_plan']);

    // 6) Verify cockpit HTTP GET immediately flips to active: false, summary: null and getSidebarDrawer returns IDLE
    const postCloseHttp = await fetch(
      `${host!.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(postCloseHttp.status).toBe(200);
    expect(postCloseHttp.headers.get('cache-control')).toBe('no-store');
    expect(postCloseHttp.headers.get('x-content-type-options')).toBe('nosniff');
    const postCloseJson = (await postCloseHttp.json()) as {
      ok: boolean;
      active: boolean;
      summary: unknown;
      drawer: cockpitPlugin.SidebarDrawerPayload;
    };
    expect(postCloseJson.ok).toBe(true);
    expect(postCloseJson.active).toBe(false);
    expect(postCloseJson.summary).toBeNull();
    expect(postCloseJson.drawer.visible).toBe(false);
    expect(postCloseJson.drawer.badge).toBe('IDLE');

    const drawer = cockpitHandle!.getSidebarDrawer(sessionId);
    expect(drawer).toEqual({
      visible: false,
      endpoint: cockpitPlugin.COCKPIT_STATUS_ROUTE,
      sessionId,
      badge: 'IDLE',
      progress: { provenReqs: 0, totalReqs: 0, percent: 0, staleOracles: 0 },
      run: null,
      alerts: [],
    });
  });

  it('Test 4 — Clean Unload of All 3 Optional Extensions Without Disturbing Core Host', async () => {
    expect(host).toBeDefined();
    expect(service).toBeDefined();
    expect(cockpitHandle).toBeDefined();

    // Acquire a live worktree slot right before unloading parallel to verify cleanupAll() detaches & prunes it cleanly
    const slotPortBeforeUnload = service!.getWorkspaceSlot();
    expect(slotPortBeforeUnload).not.toBeNull();
    const activeSlot = await slotPortBeforeUnload!.acquireSlot('run-unload-check', 'u-unload');
    expect(existsSync(activeSlot.slotPath)).toBe(true);
    expect(listWorktrees(repoRoot)).toHaveLength(2);

    // Dispose all 3 optional extensions (idempotent double-dispose verified as well)
    disposeMutator!();
    disposeMutator!();
    cockpitHandle!.dispose();
    cockpitHandle!.dispose();
    disposeParallel!();
    disposeParallel!();

    // 1) mutator verifier removed from core service
    expect(service!.getVerifiers()).toEqual([]);

    // 2) cockpit HTTP route unregistered from live HTTP host + direct handle returns 503
    expect(host!.routes.has(cockpitPlugin.COCKPIT_STATUS_ROUTE)).toBe(false);
    const unregisteredRes = await fetch(
      `${host!.baseUrl}${cockpitPlugin.COCKPIT_STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`,
    );
    expect(unregisteredRes.status).toBe(404);
    expect(
      cockpitHandle!.handleStatusRequest({
        method: 'GET',
        path: cockpitPlugin.COCKPIT_STATUS_ROUTE,
        query: { sessionId },
      }).status,
    ).toBe(503);

    // 3) parallel workspace slot detached & git worktree list completely clean
    expect(service!.getWorkspaceSlot()).toBeNull();
    expect(existsSync(activeSlot.slotPath)).toBe(false);
    expect(listWorktrees(repoRoot)).toEqual([realpathSync(repoRoot)]);
    expect(readdirSync(slotsBaseDir)).toEqual([]);

    // 4) Core berrycode /berry status remains 100% functional after unloading all 3 optional extensions
    const statusReply = await host!.runCommand('berry', 'status', execCtx);
    expect(statusReply).toContain('BerryCode status: IDLE (no active run)');
    expect(statusReply).toContain('sentinel=OK');
    expect(service!.getActiveRunSummary(sessionId)).toBeNull();

    // Zero leaked mutator or slot temp directories in OS tmpdir
    const leakedMutator = readdirSync(tmpdir()).filter(
      (f) => f.startsWith('berry-mutator-') && !beforeMutatorTmpDirs.has(f),
    );
    const leakedSlots = readdirSync(tmpdir()).filter(
      (f) => f.startsWith('berry-slot-') && !beforeSlotTmpDirs.has(f),
    );
    expect(leakedMutator).toEqual([]);
    expect(leakedSlots).toEqual([]);
  });
});
