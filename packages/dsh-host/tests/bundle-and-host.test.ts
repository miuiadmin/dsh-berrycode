import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BerrycodeServiceImpl,
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  apply,
  inject,
  name,
  provide,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshSessionEvent,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshToolExecution,
  type HmrRetainedBucket,
} from '../src/index.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(PKG_ROOT, '../..');

interface CapturedPromptContext {
  readonly name: string;
  readonly order?: number;
  readonly interpolate?: boolean;
  readonly text: (agent?: DshAgent) => string;
}

interface MockDshHost {
  readonly ctx: DshContext;
  readonly provided: Map<string, unknown>;
  readonly eventListeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  readonly registeredTools: DshToolDefinition[];
  readonly toolGuards: Array<(exec: DshToolExecution) => unknown>;
  readonly promptContexts: CapturedPromptContext[];
  readonly registeredCommands: string[];
  readonly registeredCommandDefs: Array<Record<string, unknown>>;
  readonly registeredToolOptions: Array<Record<string, unknown> | undefined>;
  readonly injectCalls: string[][];
  readonly emit: (event: string, ...args: unknown[]) => void;
  readonly runEffectCleanups: () => void;
}

function createMockDshHost(opts: { readonly includeProvide?: boolean } = {}): MockDshHost {
  const provided = new Map<string, unknown>();
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools: DshToolDefinition[] = [];
  const toolGuards: Array<(exec: DshToolExecution) => unknown> = [];
  const promptContexts: CapturedPromptContext[] = [];
  const registeredCommands: string[] = [];
  const registeredCommandDefs: Array<Record<string, unknown>> = [];
  const registeredToolOptions: Array<Record<string, unknown> | undefined> = [];
  const injectCalls: string[][] = [];
  const effectCleanups: Array<() => void> = [];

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
      registeredCommands.push(def.name);
      registeredCommandDefs.push(def as unknown as Record<string, unknown>);
      return () => {
        const idx = registeredCommands.indexOf(def.name);
        if (idx >= 0) registeredCommands.splice(idx, 1);
      };
    },
  };

  const tools = {
    register: (def: DshToolDefinition, options?: Record<string, unknown>) => {
      registeredTools.push(def);
      registeredToolOptions.push(options);
      return () => {
        const idx = registeredTools.indexOf(def);
        if (idx >= 0) registeredTools.splice(idx, 1);
      };
    },
    guard: (fn: (exec: DshToolExecution) => unknown) => {
      toolGuards.push(fn);
      return () => {
        const idx = toolGuards.indexOf(fn);
        if (idx >= 0) toolGuards.splice(idx, 1);
      };
    },
    get: () => undefined,
  };

  const agents = {
    get: () => undefined,
    list: () => [],
    bySession: () => undefined,
  };

  const services: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
  };

  const rawCtx: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
    get: <T = unknown>(svcName: string): T | undefined => services[svcName] as T | undefined,
    inject: (deps: readonly string[], callback: (subCtx: DshContext) => void | Promise<void>) => {
      injectCalls.push([...deps]);
      if (deps.every((d) => d in services)) {
        void callback(ctx);
      }
      return () => {};
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = eventListeners.get(event) ?? [];
      list.push(listener);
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
  };

  if (opts.includeProvide !== false) {
    rawCtx.provide = vi.fn((svcName: string, value?: unknown) => {
      provided.set(svcName, value);
    });
  }

  const ctx = rawCtx as unknown as DshContext;

  return {
    ctx,
    provided,
    eventListeners,
    registeredTools,
    toolGuards,
    promptContexts,
    registeredCommands,
    registeredCommandDefs,
    registeredToolOptions,
    injectCalls,
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    runEffectCleanups: () => {
      for (const cleanup of [...effectCleanups]) cleanup();
    },
  };
}

function collectSkillMarkdownFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) results.push(...collectSkillMarkdownFiles(full));
    else if (entry.isFile() && entry.name === 'SKILL.md') results.push(full);
  }
  return results.sort();
}

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(name);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(name);
  }
}

afterEach(() => {
  resetRetainedPluginBucket();
});

describe('packages/dsh-host self-contained DSH bundle manifest', () => {
  it('declares valid DSH engines, exports, dsh.bundle, dsh.client object, zero workspace:* deps, cordis.patch.yml, and 4 bounded skills', () => {
    const pkgPath = resolve(PKG_ROOT, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      readonly name?: string;
      readonly engines?: Record<string, string>;
      readonly exports?: Record<string, unknown>;
      readonly dsh?: {
        readonly bundle?: { readonly patch?: string };
        readonly client?: unknown;
      };
      readonly dependencies?: Record<string, string>;
    };

    expect(pkg.name).toBe('dsh-berrycode');
    expect(pkg.engines?.dsh).toBeTypeOf('string');
    expect(pkg.engines?.dsh?.length).toBeGreaterThan(0);

    expect(pkg.exports?.['.']).toBe('./lib/index.js');
    expect(pkg.exports?.['./client']).toBe('./lib/client.js');

    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');

    const client = pkg.dsh?.client;
    expect(typeof client).toBe('object');
    expect(client).not.toBeNull();
    expect(Array.isArray(client)).toBe(false);
    const clientObj = client as { readonly platform?: unknown; readonly inject?: unknown };
    expect(clientObj.platform).toBe('web');
    expect(Array.isArray(clientObj.inject)).toBe(true);
    expect((clientObj.inject as unknown[]).length).toBeGreaterThan(0);
    for (const dep of clientObj.inject as unknown[]) {
      expect(typeof dep).toBe('string');
      expect((dep as string).length).toBeGreaterThan(0);
    }

    const runtimeWorkspaceDeps = Object.entries(pkg.dependencies ?? {}).filter(([, spec]) =>
      spec.startsWith('workspace:'),
    );
    expect(runtimeWorkspaceDeps).toEqual([]);

    const patchPath = resolve(PKG_ROOT, 'cordis.patch.yml');
    expect(existsSync(patchPath)).toBe(true);
    expect(readFileSync(patchPath, 'utf8')).toContain('dsh-berrycode');

    const skillFiles = collectSkillMarkdownFiles(resolve(PKG_ROOT, 'skills'));
    expect(skillFiles).toHaveLength(4);
    for (const skillFile of skillFiles) {
      const content = readFileSync(skillFile, 'utf8');
      const lineCount = content.replace(/\r\n/g, '\n').trimEnd().split('\n').length;
      expect(lineCount, `${skillFile} exceeds 120 lines`).toBeLessThanOrEqual(120);
    }
  });
});

describe('Cordis host plugin entrypoint (apply)', () => {
  it('exports Cordis metadata and wires service, single session/event meter, 3 tools, commands, and all runtime bridges', () => {
    expect(name).toBe('dsh-berrycode');
    expect(inject).toEqual(['agents', 'tools']);
    expect(provide).toEqual(['berrycode']);

    const host = createMockDshHost();
    const service = apply(host.ctx, {});

    expect(service).toBeInstanceOf(BerrycodeServiceImpl);
    expect(host.ctx.provide).toHaveBeenCalledWith('berrycode', service);
    expect(host.provided.get('berrycode')).toBe(service);

    // Exactly one global session/event listener
    expect(host.eventListeners.get('session/event')?.length).toBe(1);

    // 3 latched tools registered
    expect(host.registeredTools.map((t) => t.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(host.toolGuards.length).toBeGreaterThanOrEqual(1);

    // All required runtime hooks wired
    expect(host.eventListeners.get('tools/pre-execute')?.length).toBeGreaterThanOrEqual(2);
    expect(host.eventListeners.get('tools/execute')?.length).toBe(1);
    expect(host.eventListeners.get('agent/turn-stopping')?.length).toBe(1);
    expect(host.eventListeners.get('agent/created')?.length).toBe(1);
    expect(host.eventListeners.get('internal/plugin')?.length).toBe(1);

    // systemPrompt.context registered with interpolate: false
    expect(host.promptContexts).toHaveLength(1);
    expect(host.promptContexts[0]?.name).toBe('berrycode-capsule');
    expect(host.promptContexts[0]?.interpolate).toBe(false);

    // /berry and /ultracode commands registered and skills inject requested
    expect(host.registeredCommands).toEqual(['berry', 'ultracode']);
    expect(host.injectCalls.some((deps) => deps.includes('skills'))).toBe(true);
  });

  it('sets ctx.berrycode fallback when ctx.provide is absent, honors config.ablated, and meters spent_tokens into active SQLite store', () => {
    const host = createMockDshHost({ includeProvide: false });
    const service = apply(host.ctx, { ablated: true });

    expect((host.ctx as unknown as Record<string, unknown>).berrycode).toBe(service);
    const bucket = acquireRetainedState(name);
    expect(bucket.state.ablated).toBe(true);

    // Seed an active run and verify session/event meter updates runs.spent_tokens and clears settled jobs
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set('/tmp/ws-meter', store);
    bucket.state.latchSessionRun('root-sess', 'run-meter', '/tmp/ws-meter', 2);
    bucket.state.childToRootSession.set('child-sess', 'root-sess');
    bucket.state.activeBackgroundWriters.set('run-meter', new Set(['job-99']));
    store.createRun({
      runId: 'run-meter',
      workspaceRoot: '/tmp/ws-meter',
      ownerSessionId: 'root-sess',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      state: 'EXECUTING',
      originalObjective: 'Meter tokens accurately',
      baseCommitSha: '0123456789abcdef',
    });

    const msgRoot: DshSessionEvent = {
      type: 'assistant/message',
      sessionId: 'root-sess',
      usage: { uncachedInput: 120, output: 30, cacheRead: 10, cacheWrite: 5, reasoningTokens: 999 },
      payload: { messageId: 'm-root' },
    };
    const msgChild: DshSessionEvent = {
      type: 'assistant/message',
      sessionId: 'child-sess',
      usage: { uncachedInput: 40, output: 15 },
      payload: { messageId: 'm-child' },
    };
    host.emit('session/event', msgRoot);
    host.emit('session/event', msgChild);
    host.emit('session/event', { type: 'job/settled', jobId: 'job-99', status: 'completed' } satisfies DshSessionEvent);

    const updatedRun = store.getActiveRun('/tmp/ws-meter');
    expect(updatedRun?.spentTokens).toBe(220);
    expect(bucket.state.activeBackgroundWriters.get('run-meter')?.size).toBe(0);
  });
});

describe('Built self-contained bundle (lib/index.js & lib/client.js)', () => {
  it('bundles cleanly with zero unresolved @berrycode/* imports and dynamically imports in Node', async () => {
    const libIndexPath = resolve(PKG_ROOT, 'lib/index.js');
    const libClientPath = resolve(PKG_ROOT, 'lib/client.js');

    if (!existsSync(libIndexPath) || !existsSync(libClientPath)) {
      execFileSync('pnpm', ['--filter', 'dsh-berrycode', 'run', 'build'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    }

    expect(existsSync(libIndexPath)).toBe(true);
    expect(existsSync(libClientPath)).toBe(true);

    const indexCode = readFileSync(libIndexPath, 'utf8');
    const clientCode = readFileSync(libClientPath, 'utf8');
    const unresolvedWorkspaceRe = /(?:from|import|require)\s*\(?["']@berrycode\/[^"']+["']\)?/g;
    expect(indexCode.match(unresolvedWorkspaceRe)).toBeNull();
    expect(clientCode.match(unresolvedWorkspaceRe)).toBeNull();

    const bundledHost = (await import(`${pathToFileURL(libIndexPath).href}?t=${Date.now()}`)) as {
      readonly name: string;
      readonly inject: readonly string[];
      readonly provide: readonly string[];
      readonly apply: (ctx: DshContext, config?: Record<string, unknown>) => unknown;
    };
    expect(bundledHost.name).toBe('dsh-berrycode');
    expect(bundledHost.inject).toEqual(['agents', 'tools']);
    expect(bundledHost.provide).toEqual(['berrycode']);
    expect(typeof bundledHost.apply).toBe('function');

    const mockHost = createMockDshHost();
    const svc = bundledHost.apply(mockHost.ctx, {});
    expect(mockHost.provided.get('berrycode')).toBe(svc);
    expect(mockHost.eventListeners.get('session/event')?.length).toBe(1);
    expect(mockHost.registeredTools.map((t) => t.name)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    for (const [idx, tool] of mockHost.registeredTools.entries()) {
      expect(tool.output).toBeDefined();
      expect(typeof tool.output?.render).toBe('function');
      expect(tool.output?.schema).toMatchObject({ type: 'object' });
      expect(tool.output?.render({}, { content: 'ok' })).toBe('ok');
      expect(typeof mockHost.registeredToolOptions[idx]?.when).toBe('function');
    }
    expect(mockHost.registeredCommandDefs.length).toBe(2);
    for (const cmd of mockHost.registeredCommandDefs) {
      expect(typeof cmd.definitionId).toBe('string');
      expect(typeof cmd.handler).toBe('function');
    }
    const preExecListeners = mockHost.eventListeners.get('tools/pre-execute') ?? [];
    expect(preExecListeners.length).toBeGreaterThanOrEqual(2);
    for (const listener of preExecListeners) {
      let forwarded = false;
      const decision = await listener({ token: 'tok-wf', name: 'read', arguments: { file_path: 'README.md' } }, () => {
        forwarded = true;
        return undefined;
      });
      expect(decision).toBeUndefined();
      expect(forwarded).toBe(true);
    }

    const bundledClient = (await import(`${pathToFileURL(libClientPath).href}?t=${Date.now()}`)) as {
      readonly name?: string;
      readonly apply?: unknown;
    };
    expect(typeof bundledClient.apply).toBe('function');
  });
});
