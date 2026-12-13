import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteStateStore } from '@berrycode/engines';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedClosedClarification } from './clarification-fixture.js';
import {
  BerrycodeServiceImpl,
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  apply,
  clearRunGoalRef,
  ensureRunGoalDriver,
  inject,
  name,
  provide,
  releaseRunGoal,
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

function createMockDshHost(opts: { readonly includeProvide?: boolean; readonly extraServices?: Record<string, unknown>; readonly bySession?: (sid: string) => DshAgent | undefined } = {}): MockDshHost {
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
    bySession: opts.bySession ?? (() => undefined),
  };

  const services: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
    ...(opts.extraServices ?? {}),
  };

  const rawCtx: Record<string, unknown> = {
    agents,
    tools,
    systemPrompt,
    commands,
    ...(opts.extraServices ?? {}),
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

const tempDirs: string[] = [];
function makeTmpGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const git = (argv: readonly string[]) => execFileSync('git', [...argv], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  return dir;
}

afterEach(() => {
  resetRetainedPluginBucket();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
    expect(host.eventListeners.get('agent/created')?.length).toBeGreaterThanOrEqual(2);
    expect(host.eventListeners.get('internal/plugin')?.length).toBe(1);

    // systemPrompt.context registered with interpolate: false
    expect(host.promptContexts).toHaveLength(1);
    expect(host.promptContexts[0]?.name).toBe('berrycode-capsule');
    expect(host.promptContexts[0]?.interpolate).toBe(false);

    // /berry, /ultracode (T3 without amplification) and /superctx (amplified T3).
    expect(host.registeredCommands).toEqual(['berry', 'ultracode', 'superctx']);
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
    host.emit('session/event', { type: 'job/settled', sessionId: 'root-sess', jobId: 'job-99', status: 'completed' } satisfies DshSessionEvent);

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
      expect(tool.output?.render({}, { content: 'ok' })).toEqual([{ type: 'text', text: 'ok' }]);
      expect(typeof mockHost.registeredToolOptions[idx]?.when).toBe('function');
    }
    expect(mockHost.registeredCommandDefs.length).toBe(3);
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

    let loadedClient: { readonly id: string; readonly factory: (req: (id: string) => unknown) => { readonly name?: string; readonly apply?: unknown } } | undefined;
    new Function('window', readFileSync(libClientPath, 'utf8'))({
      __ModuleLoader__: { load(entry: typeof loadedClient) { loadedClient = entry; } },
    });
    expect(loadedClient?.id).toBe('dsh-berrycode');
    const bundledClient = loadedClient!.factory(() => { throw new Error('unexpected external require'); });
    expect(typeof bundledClient.apply).toBe('function');
  });
});

describe('DC-03/11/12 & AUD2-02/03/04/10/12 host wiring regressions', () => {
  it('DC-11 & DC-12: settles raw/bg:/pty:/token background writers and pauses active runs on BUDGET_EXCEEDED (usd & hours)', () => {
    const host = createMockDshHost();
    apply(host.ctx, {});
    const bucket = acquireRetainedState(name);
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set('/tmp/ws-dc11', store);
    bucket.state.latchSessionRun('s-dc11', 'run-dc11', '/tmp/ws-dc11', 2);
    bucket.state.activeBackgroundWriters.set('run-dc11', new Set(['j1', 'bg:j1', 'pty:j1', 'bg:tok-7']));
    store.createRun({
      runId: 'run-dc11', workspaceRoot: '/tmp/ws-dc11', ownerSessionId: 's-dc11', ownerPid: process.pid,
      leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'Budget test', baseCommitSha: '0'.repeat(40),
      maxBudgetUsd: 5, maxHours: 1,
    });

    // DC-11: single job/settled clears j1, bg:j1, pty:j1, and bg:tok-7
    host.emit('session/event', { type: 'job/settled', sessionId: 's-dc11', jobId: 'j1', payload: { token: 'tok-7' } } satisfies DshSessionEvent);
    expect(bucket.state.activeBackgroundWriters.get('run-dc11')?.size).toBe(0);

    // DC-12: costUsd >= maxBudgetUsd pauses run with BUDGET_EXCEEDED
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-dc11', usage: { uncachedInput: 50, output: 10 }, payload: { messageId: 'm-1', costUsd: 5.5 } } satisfies DshSessionEvent);
    expect(store.getActiveRun('/tmp/ws-dc11')?.state).toBe('PAUSED');
    expect(bucket.state.pauseReasons.get('run-dc11')).toBe('BUDGET_EXCEEDED');

    // DC-12: elapsedHours >= maxHours pauses run with BUDGET_EXCEEDED
    const storeH = SqliteStateStore.open({ dbPath: ':memory:', now: () => Date.now() - 7_200_000 });
    bucket.state.stores.set('/tmp/ws-hrs', storeH);
    bucket.state.latchSessionRun('s-hrs', 'run-hrs', '/tmp/ws-hrs', 2);
    storeH.createRun({
      runId: 'run-hrs', workspaceRoot: '/tmp/ws-hrs', ownerSessionId: 's-hrs', ownerPid: process.pid,
      leaseMs: 60_000, tier: 2, state: 'SCOPING', originalObjective: 'Hours test', baseCommitSha: '0'.repeat(40),
      maxHours: 1,
    });
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-hrs', usage: { uncachedInput: 10, output: 5 }, payload: { messageId: 'm-h' } } satisfies DshSessionEvent);
    expect(storeH.getActiveRun('/tmp/ws-hrs')?.state).toBe('PAUSED');
    expect(bucket.state.pauseReasons.get('run-hrs')).toBe('BUDGET_EXCEEDED');
  });

  it('DC-03, AUD2-10, AUD2-12: preserves SHELL_WORKFLOW_REJECTED on preflight, caches reuseCatalog into assess with config.maxRemediationRounds, and dispatches R2 subagent', async () => {
    const startedSubagents: unknown[] = [];
    const seenWfArgs: Record<string, unknown>[] = [];
    let wfMode: 'fail_preflight' | 'rem_assess' = 'fail_preflight';
    const host = createMockDshHost({
      extraServices: {
        subagents: { startActivation: vi.fn(async (opts: unknown) => { startedSubagents.push(opts); return { agentId: 'sub-r2', sessionId: 'sess-r2' }; }) },
        workflowEngine: {
          start: vi.fn(async (opts: { args?: Record<string, unknown> }) => {
            if (opts.args) seenWfArgs.push(opts.args);
            if (wfMode === 'fail_preflight') return { id: 'wf-pre-shell', agentsStarted: 1, result: Promise.resolve({}) };
            host.emit('agent/created', { id: 'aud-1', sessionId: 's-aud-1' });
            host.emit('agent/created', { id: 'aud-2', sessionId: 's-aud-2' });
            host.emit('session/event', { type: 'tool/completed', agentId: 'aud-1', toolName: 'read', payload: { callId: `c1-${seenWfArgs.length}` } });
            host.emit('session/event', { type: 'tool/completed', agentId: 'aud-2', toolName: 'grep', payload: { callId: `c2-${seenWfArgs.length}` } });
            return {
              id: `wf-assess-${seenWfArgs.length}`, agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: '', gap: `gap-${seenWfArgs.length}` }],
                remediationTasks: [{ title: `Fix #${seenWfArgs.length}`, reqIds: ['REQ-1'] }],
              }),
            };
          }),
        },
      },
    });
    const service = apply(host.ctx, { maxRemediationRounds: 2 });
    const bucket = acquireRetainedState(name);
    const ws = makeTmpGitRepo('berry-host-dc03-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src/util.ts'), 'export function helper(): number { return 1; }\n');
    writeFileSync(join(ws, 'u.test.mjs'), 'export {};\n');

    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set(ws, store);
    bucket.state.latchSessionRun('s-main', 'run-w', ws, 3);
    store.createRun({ runId: 'run-w', workspaceRoot: ws, ownerSessionId: 's-main', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'Wire all', baseCommitSha: '0'.repeat(40) });
    const callTool = async (toolName: string, args: Record<string, unknown>) => {
      const def = host.registeredTools.find((t) => t.name === toolName)!;
      return JSON.parse(String((await def.execute(args, { token: 't', name: toolName, arguments: args, sessionId: 's-main', agent: { id: 'a-main', sessionId: 's-main', workspaceRoot: ws } })).content)) as Record<string, unknown>;
    };

    // AUD2-12: preflight rejection returns SHELL_WORKFLOW_REJECTED (not GUARD_BLOCKED)
    expect(await callTool('berry_plan', { action: 'preflight' })).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED' });

    // Lock plan + refine_sketch caches reuseCatalog (AUD2-10)
    seedClosedClarification(store, 'run-w');
    store.upsertLedgerNote(ws, { noteId: 'sp-1', kind: 'shared_primitive', scopePath: 'src/util.ts', title: 'helper', summary: 'export function helper(): number', status: 'active' });
    expect((await callTool('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'One' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'Two' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/util.ts'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'u.test.mjs'], lockedTestPaths: ['u.test.mjs'] }],
    })).ok).toBe(true);
    store.updateRunFields('run-w', { state: 'SCOPING' });
    const s1Unit = store.runInShortTx((tx) => tx.listUnits('run-w')).find((u) => u.unitId === 'S-1')!;
    store.upsertUnits('run-w', [{ ...s1Unit, status: 'done' }]);
    expect((await callTool('berry_plan', { action: 'refine_sketch', sliceId: 'S-2', tasks: [{ unitId: 'U-2', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/**'] }], oracles: [] })).ok).toBe(true);
    expect(bucket.state.reuseCatalogs.get('run-w')).toContain('helper');

    // AUD2-10 & AUD2-12 & DC-08: assess passes cached reuseCatalog, propagates remediationTasks, and pauses at config.maxRemediationRounds=2
    store.updateRunFields('run-w', { state: 'EXECUTING' });
    wfMode = 'rem_assess';
    const a1 = await callTool('berry_step', { action: 'assess', checkpoint: 'manual' });
    expect(a1).toMatchObject({ ok: true, verdict: 'REMEDIATION_REQUIRED', paused: false, remediationTasks: [{ title: 'Fix #2', reqIds: ['REQ-1'] }] });
    expect(String(seenWfArgs[seenWfArgs.length - 1]?.reuseCatalog ?? '')).toContain('helper');
    const a2 = await callTool('berry_step', { action: 'assess', checkpoint: 'manual' });
    expect(a2).toMatchObject({ ok: true, verdict: 'PAUSE_FOR_HUMAN', paused: true, pauseReason: 'REMEDIATION_LIMIT_REACHED' });

    // DC-03: R2 failure dispatches firefighting Fresh Subagent
    store.updateRunFields('run-w', { state: 'EXECUTING' });
    let f = 0;
    service.registerVerifier({ id: 'fv', verify: async (i) => ({ oracleId: i.oracleId, ok: false, exitCode: 1, durationMs: 2, passedCount: 0, failedCount: 1, skippedCount: 0, failureCategory: 'DETERMINISTIC_CODE_DEFECT', errorCode: 'ORACLE_FAILED', coveredPaths: [], v8DiffCoverage: null, summary: `err-${++f}` }) });
    await callTool('berry_step', { action: 'claim_unit', unitId: 'U-1' });
    await callTool('berry_step', { action: 'submit_unit', unitId: 'U-1' }); // R1
    const r2 = await callTool('berry_step', { action: 'submit_unit', unitId: 'U-1', changedPaths: ['src/util.ts'] }); // R2
    expect(r2).toMatchObject({ decision: 'FRESH_SUBAGENT', r2Dispatch: { dispatched: true } });
    expect(startedSubagents).toHaveLength(1);
  });

  it('AUD2-02, AUD2-03, AUD2-04: wires /ultracode, /berry review, /berry resume (briefing + A4), and /berry abort with bySession agent resolution', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-home-'));
    tempDirs.push(dshHome);
    const repo = makeTmpGitRepo('berry-cmd-repo-');
    mkdirSync(join(repo, '.berrycode'), { recursive: true });
    mkdirSync(join(repo, 'src/core'), { recursive: true });
    mkdirSync(join(repo, 'src/host'), { recursive: true });
    writeFileSync(join(repo, '.berrycode/arch-manifest.yaml'), 'layers:\n  core:\n    globs: ["src/core/**"]\n    forbid_imports: ["../host/*"]\n');
    writeFileSync(join(repo, 'src/host/h.ts'), 'export const h = 1;\n');
    writeFileSync(join(repo, 'src/core/c.ts'), 'export const c = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const goalCreates: unknown[] = [];
    const goalUpdates: unknown[] = [];
    const resolvedAgent: DshAgent = { id: 'agent-sess', sessionId: 'sess-cmd', workspaceRoot: repo };
    const host = createMockDshHost({
      bySession: (sid) => (sid === 'sess-cmd' ? resolvedAgent : undefined),
      extraServices: {
        goals: {
          create: vi.fn(async (opts: unknown) => { goalCreates.push(opts); return { id: 'goal-1', revision: 1 }; }),
          update: vi.fn(async (opts: unknown) => { goalUpdates.push(opts); }),
        },
      },
    });
    apply(host.ctx, { dshHome });
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    const ultraCmd = host.registeredCommandDefs.find((c) => c.name === 'ultracode') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };

    // Starting the command must not keep auto-driving while the user may be deciding.
    const startOut = await ultraCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'Ship feature');
    expect(startOut).toContain('Started T3 run');
    expect(goalCreates).toEqual([]);

    // AUD2-02: /berry review catches diff-guard empty catch + arch-manifest layer violation
    writeFileSync(join(repo, 'src/core/c.ts'), "import { h } from '../host/h.js';\nexport const c = () => { try { return h; } catch {} };\n");
    const reviewJson = JSON.parse(await berryCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'review')) as { ok: boolean; diffGuardOk: boolean; nativeAnalyzersOk: boolean; findings: Array<{ source: string }> };
    expect(reviewJson.ok).toBe(false);
    expect(reviewJson.diffGuardOk).toBe(false);
    expect(reviewJson.nativeAnalyzersOk).toBe(false);
    expect(reviewJson.findings.some((f) => f.source === 'diff-guard')).toBe(true);
    expect(reviewJson.findings.some((f) => f.source === 'arch-manifest')).toBe(true);

    // AUD2-03: /berry pause -> /berry resume runs recoverCrashNonDestructively + A4 recovery assessment & preserves WIP
    writeFileSync(join(repo, 'src/core/c.ts'), 'export const c = 1;\n');
    writeFileSync(join(repo, 'goal.test.mjs'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { c } from './src/core/c.ts';",
      "test('value c', () => assert.equal(c, 1));",
      '',
    ].join('\n'));
    const bucket = acquireRetainedState(name);
    const binding = bucket.state.sessionToRun.get('sess-cmd')!;
    seedClosedClarification(bucket.state.stores.get(repo)!, binding.runId);
    const plan = host.registeredTools.find((tool) => tool.name === 'berry_plan')!;
    const args = {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Ship feature' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/core/c.ts'] },
      ],
      oracles: [{ oracleId: 'O-1', kind: 'unit', reqIds: ['REQ-1'], argv: ['node', '--test', 'goal.test.mjs'], lockedTestPaths: ['goal.test.mjs'] }],
    };
    const locked = await plan.execute(args, { token: 't', name: 'berry_plan', arguments: args, sessionId: 'sess-cmd' });
    expect(locked.isError, String(locked.content)).toBe(false);
    expect(goalCreates).toEqual([{ objective: 'Ship feature', sessionId: 'sess-cmd' }]);
    writeFileSync(join(repo, 'wip.txt'), 'human wip\n');
    expect(await berryCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'pause')).toContain('PAUSED');
    const resumeOut = await berryCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'resume');
    expect(resumeOut).toContain('Resumed run');
    const resumePayload = JSON.parse(resumeOut.slice(resumeOut.indexOf('\n') + 1)) as { briefing: { preservedWipPaths: string[] }; assessment: { ok: boolean; mode: string } };
    expect(resumePayload.briefing.preservedWipPaths).toContain('wip.txt');
    expect(resumePayload.assessment).toMatchObject({ ok: true, mode: 'deterministic_fast_path' });

    // AUD2-04: /berry pause -> /berry abort calls releaseRunGoal using resolved agent
    await berryCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'pause');
    expect(await berryCmd.execute({ sessionId: 'sess-cmd', workspaceRoot: repo }, 'abort')).toContain('aborted');
    expect(goalUpdates).toEqual([{ goalId: 'goal-1', revision: 1, action: 'pause' }]);
  });

  it('W7-01 & W9-02: onResume matches wildcard allowedWriteGlobs via globMatches(g, p), restores pendingIntegrationTreeSha, and escalates A4 on recoveryDrift', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-w701-home-'));
    tempDirs.push(dshHome);
    const repo = makeTmpGitRepo('berry-w701-repo-');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repo, stdio: 'pipe' });

    // Create a reachable verified commit on a ref whose tree has a = 2, while HEAD stays at a = 1
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 2;\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    const verifiedTreeSha = execFileSync('git', ['write-tree'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const verifiedCommit = execFileSync('git', ['commit-tree', verifiedTreeSha, '-p', headSha, '-m', 'verified'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    execFileSync('git', ['update-ref', 'refs/berrycode/verified', verifiedCommit], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'pipe' });

    let wfStarted = 0;
    const host = createMockDshHost({
      extraServices: {
        workflowEngine: {
          start: vi.fn(async () => {
            wfStarted += 1;
            host.emit('agent/created', { id: 'a4-1', sessionId: 's-a4-1' });
            host.emit('agent/created', { id: 'a4-2', sessionId: 's-a4-2' });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a4-1', toolName: 'read', payload: { callId: 'c1' } });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a4-2', toolName: 'grep', payload: { callId: 'c2' } });
            return {
              id: 'wf-a4-drift', agentsStarted: 2,
              result: Promise.resolve({ verdict: 'CONTINUE', requirementAudit: [{ reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/a.ts:1', evidenceSymbol: 'export const a', gap: '' }] }),
            };
          }),
        },
      },
    });
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    const ultraCmd = host.registeredCommandDefs.find((c) => c.name === 'ultracode') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    await ultraCmd.execute({ sessionId: 'sess-w701', workspaceRoot: repo }, 'Wildcard recovery');
    const binding = bucket.state.sessionToRun.get('sess-w701')!;
    const store = bucket.state.stores.get(repo)!;
    store.upsertRequirements(binding.runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'A', revisionIntroduced: 1 }]);
    store.upsertUnits(binding.runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit src', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
    store.upsertOracles(binding.runId, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    store.updateRunFields(binding.runId, { state: 'EXECUTING', activeUnitId: 'U-1', pendingIntegrationTreeSha: verifiedTreeSha });

    // Dirty src/a.ts under wildcard lease src/**
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 999;\n');
    expect(await berryCmd.execute({ sessionId: 'sess-w701', workspaceRoot: repo }, 'pause')).toContain('PAUSED');
    const resumeOut = await berryCmd.execute({ sessionId: 'sess-w701', workspaceRoot: repo }, 'resume');
    const payload = JSON.parse(resumeOut.slice(resumeOut.indexOf('\n') + 1)) as { briefing: { restoredPaths: string[] }; assessment: { ok: boolean; mode: string } };

    expect(payload.briefing.restoredPaths).toContain('src/a.ts');
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(wfStarted).toBe(1);
    expect(payload.assessment).toMatchObject({ ok: true, mode: 'workflow' });
  });

  it('W7-06: preserves persisted spentTokens/spentUsd across restarts and prevents unpriced events from poisoning BUDGET_EXCEEDED', () => {
    const host = createMockDshHost();
    apply(host.ctx, {});
    const bucket = acquireRetainedState(name);
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set('/tmp/ws-w706', store);
    bucket.state.latchSessionRun('s-w706', 'run-w706', '/tmp/ws-w706', 2);
    store.createRun({
      runId: 'run-w706', workspaceRoot: '/tmp/ws-w706', ownerSessionId: 's-w706', ownerPid: process.pid,
      leaseMs: 60_000, tier: 2, state: 'EXECUTING', originalObjective: 'Restart budget', baseCommitSha: '0'.repeat(40),
      maxBudgetUsd: 5,
    });
    // Simulate prior spend persisted before process restart
    store.updateRunFields('run-w706', { spentTokens: 400, spentUsd: 4.0 });

    // 1. Unpriced attempt without costUsd must accumulate tokens on top of 400, preserve spentUsd=4.0, and NOT poison pricingUnavailable
    host.emit('session/event', { type: 'assistant/attempt', sessionId: 's-w706', usage: { uncachedInput: 50, output: 0 }, payload: { messageId: 'm-1' } } satisfies DshSessionEvent);
    const mid = store.getActiveRun('/tmp/ws-w706')!;
    expect(mid.spentTokens).toBe(450);
    expect(mid.spentUsd).toBeCloseTo(4.0, 6);
    expect(mid.state).toBe('EXECUTING');

    // 2. Subsequent priced message adds 1.2 on top of persisted 4.0 -> 5.2 >= 5.0 -> PAUSED(BUDGET_EXCEEDED)
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-w706', usage: { uncachedInput: 50, output: 10 }, payload: { messageId: 'm-1', costUsd: 1.2 } } satisfies DshSessionEvent);
    const after = store.getActiveRun('/tmp/ws-w706')!;
    expect(after.spentTokens).toBe(460);
    expect(after.spentUsd).toBeCloseTo(5.2, 6);
    expect(after.state).toBe('PAUSED');
    expect(bucket.state.pauseReasons.get('run-w706')).toBe('BUDGET_EXCEEDED');
  });

  it('W7-07: handles non-git workspaces in onReview/onResume without crashing and scans untracked files in onReview diff-guard', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-w707-home-'));
    const nonGit = mkdtempSync(join(tmpdir(), 'berry-w707-nongit-'));
    tempDirs.push(dshHome, nonGit);
    const host = createMockDshHost();
    apply(host.ctx, { dshHome });
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };

    // Non-git workspace: /berry review and /berry start -> pause -> resume do not throw git status 128
    const nonGitReview = JSON.parse(await berryCmd.execute({ sessionId: 's-ng', workspaceRoot: nonGit }, 'review')) as { ok: boolean; changedPaths: string[] };
    expect(nonGitReview).toMatchObject({ ok: true, changedPaths: [] });
    await berryCmd.execute({ sessionId: 's-ng', workspaceRoot: nonGit }, 'start Non-git task');
    expect(await berryCmd.execute({ sessionId: 's-ng', workspaceRoot: nonGit }, 'pause')).toContain('PAUSED');
    const nonGitResume = await berryCmd.execute({ sessionId: 's-ng', workspaceRoot: nonGit }, 'resume');
    expect(nonGitResume).toContain('Resumed run');
    expect(JSON.parse(nonGitResume.slice(nonGitResume.indexOf('\n') + 1))).toMatchObject({ briefing: null });

    // Git workspace: untracked new file with empty catch is caught by onReview diff-guard
    const repo = makeTmpGitRepo('berry-w707-git-');
    writeFileSync(join(repo, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/untracked.ts'), 'export const bad = () => { try { return 1; } catch {} };\n');
    const gitReview = JSON.parse(await berryCmd.execute({ sessionId: 's-g', workspaceRoot: repo }, 'review')) as { ok: boolean; diffGuardOk: boolean; findings: Array<{ source: string; path: string }> };
    expect(gitReview.ok).toBe(false);
    expect(gitReview.diffGuardOk).toBe(false);
    expect(gitReview.findings.some((f) => f.source === 'diff-guard' && f.path === 'src/untracked.ts')).toBe(true);
  });

  it('W10-01 & W11-AUD-01: onResume excludes gitignored (!) under ./ wildcard globs while restoring renamed tracked origins (R_ORIG) and removing dest', async () => {
    const repo = makeTmpGitRepo('berry-w1001-');
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-w1001-home-'));
    tempDirs.push(dshHome);
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, '.gitignore'), 'src/.env.local\n');
    writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    let wfStarted = 0;
    const host = createMockDshHost({ extraServices: { workflowEngine: { start: vi.fn(async () => { wfStarted += 1; return { id: 'wf-unexpected', agentsStarted: 2, result: Promise.resolve({}) }; }) } } });
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    const ultraCmd = host.registeredCommandDefs.find((c) => c.name === 'ultracode') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    await ultraCmd.execute({ sessionId: 'sess-w1001', workspaceRoot: repo }, 'Ignored preservation');
    const binding = bucket.state.sessionToRun.get('sess-w1001')!;
    const store = bucket.state.stores.get(repo)!;
    store.upsertRequirements(binding.runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'A', revisionIntroduced: 1 }]);
    store.upsertUnits(binding.runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'Edit src', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['./src/**'], retryRung: 0, status: 'in_progress', commitSha: null }]);
    store.upsertOracles(binding.runId, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '-e', '1'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    store.updateRunFields(binding.runId, { state: 'EXECUTING', activeUnitId: 'U-1' });

    // Create gitignored file under ./src/** and pause/resume: must NOT be deleted and must NOT trigger recoveryDrift
    writeFileSync(join(repo, 'src/.env.local'), 'SECRET=keep-me\n');
    expect(await berryCmd.execute({ sessionId: 'sess-w1001', workspaceRoot: repo }, 'pause')).toContain('PAUSED');
    const resumeOut = await berryCmd.execute({ sessionId: 'sess-w1001', workspaceRoot: repo }, 'resume');
    const payload = JSON.parse(resumeOut.slice(resumeOut.indexOf('\n') + 1)) as { briefing: { restoredPaths: string[] }; assessment: { ok: boolean; mode: string } };

    expect(existsSync(join(repo, 'src/.env.local'))).toBe(true);
    expect(readFileSync(join(repo, 'src/.env.local'), 'utf8')).toBe('SECRET=keep-me\n');
    expect(payload.briefing.restoredPaths).toEqual([]);
    expect(payload.assessment).toMatchObject({ ok: true, mode: 'deterministic_fast_path' });
    expect(wfStarted).toBe(0);

    // Tracked file renamed under ./src/** restores src/a.ts from HEAD, removes src/b.ts, clears staged D, and keeps gitignored file intact
    execFileSync('git', ['mv', 'src/a.ts', 'src/b.ts'], { cwd: repo, stdio: 'pipe' });
    expect(await berryCmd.execute({ sessionId: 'sess-w1001', workspaceRoot: repo }, 'pause')).toContain('PAUSED');
    const resumeOut2 = await berryCmd.execute({ sessionId: 'sess-w1001', workspaceRoot: repo }, 'resume');
    const payload2 = JSON.parse(resumeOut2.slice(resumeOut2.indexOf('\n') + 1)) as { briefing: { restoredPaths: string[] }; deletedPaths: string[] };
    expect(existsSync(join(repo, 'src/.env.local'))).toBe(true);
    expect(existsSync(join(repo, 'src/a.ts'))).toBe(true);
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(join(repo, 'src/b.ts'))).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
    expect(payload2.briefing.restoredPaths).not.toContain('src/.env.local');
    expect(payload2.briefing.restoredPaths).toContain('src/a.ts');
    expect(payload2.deletedPaths).toContain('src/b.ts');
  });

  it('W10-04 & W10-05: preserves billed cost across priced attempt -> unpriced message and re-seeds usageBaselines from SQLite on resume', async () => {
    const repo = makeTmpGitRepo('berry-w1004-');
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-w1004-home-'));
    tempDirs.push(dshHome);
    writeFileSync(join(repo, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const host = createMockDshHost();
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    const ultraCmd = host.registeredCommandDefs.find((c) => c.name === 'ultracode') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    await ultraCmd.execute({ sessionId: 's-w1004', workspaceRoot: repo }, 'Budget monotonicity --budget 5');
    const binding = bucket.state.sessionToRun.get('s-w1004')!;
    const store = bucket.state.stores.get(repo)!;
    store.updateRunFields(binding.runId, { state: 'EXECUTING' });

    // W10-04 keyed: priced attempt (1.2) -> unpriced message must NOT erase 1.2
    host.emit('session/event', { type: 'assistant/attempt', sessionId: 's-w1004', usage: { uncachedInput: 50, output: 10 }, payload: { messageId: 'm-k1', costUsd: 1.2 } } satisfies DshSessionEvent);
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-w1004', usage: { uncachedInput: 50, output: 15 }, payload: { messageId: 'm-k1' } } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(1.2, 6);
    expect(store.getActiveRun(repo)!.spentTokens).toBe(65);

    // W10-04 anonymous: priced attempt (0.8) -> unpriced message must NOT erase 0.8
    host.emit('session/event', { type: 'assistant/attempt', sessionId: 's-w1004', usage: { uncachedInput: 20, output: 5 }, payload: { costUsd: 0.8 } } satisfies DshSessionEvent);
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-w1004', usage: { uncachedInput: 20, output: 10 }, payload: {} } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(2.0, 6);
    expect(store.getActiveRun(repo)!.spentTokens).toBe(95);

    // W10-05: Process A pauses, Process B accrues +2.5 USD / +200 tokens in SQLite, Process A resumes and emits +0.6 USD -> 5.1 >= 5.0 -> PAUSED(BUDGET_EXCEEDED)
    expect(await berryCmd.execute({ sessionId: 's-w1004', workspaceRoot: repo }, 'pause')).toContain('PAUSED');
    store.updateRunFields(binding.runId, { spentTokens: 295, spentUsd: 4.5 });
    expect(await berryCmd.execute({ sessionId: 's-w1004', workspaceRoot: repo }, 'resume')).toContain('Resumed run');
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-w1004', usage: { uncachedInput: 10, output: 5 }, payload: { messageId: 'm-post', costUsd: 0.6 } } satisfies DshSessionEvent);
    const after = store.getActiveRun(repo)!;
    expect(after.spentTokens).toBe(310);
    expect(after.spentUsd).toBeCloseTo(5.1, 6);
    expect(after.state).toBe('PAUSED');
    expect(bucket.state.pauseReasons.get(binding.runId)).toBe('BUDGET_EXCEEDED');
  });

  it('W11-AUD-03: /berry cancel resets meter dedup state and usageBaselines so subsequent run on same session records reused dedupId', async () => {
    const repo = makeTmpGitRepo('berry-w1103-');
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-w1103-home-'));
    tempDirs.push(dshHome);
    writeFileSync(join(repo, 'README.md'), '# init\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const host = createMockDshHost();
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    expect(await berryCmd.execute({ sessionId: 's-cancel', workspaceRoot: repo }, 'First run')).toContain('Started T2 run');
    const store = bucket.state.stores.get(repo)!;
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-cancel', usage: { uncachedInput: 40, output: 10 }, payload: { messageId: 'm-reuse', costUsd: 1.5 } } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)!.spentTokens).toBe(50);
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(1.5, 6);

    expect(await berryCmd.execute({ sessionId: 's-cancel', workspaceRoot: repo }, 'cancel')).toContain('SCOPING -> IDLE');
    expect(await berryCmd.execute({ sessionId: 's-cancel', workspaceRoot: repo }, 'Second run')).toContain('Started T2 run');
    host.emit('session/event', { type: 'assistant/message', sessionId: 's-cancel', usage: { uncachedInput: 30, output: 5 }, payload: { messageId: 'm-reuse', costUsd: 0.75 } } satisfies DshSessionEvent);
    const second = store.getActiveRun(repo)!;
    expect(second.spentTokens).toBe(35);
    expect(second.spentUsd).toBeCloseTo(0.75, 6);
  });

  it('AUD2-12(4): apply() wires onAmended to cancel run child subagents and run T3 A3 amendment assessment gate', async () => {
    const cancelled: Array<{ readonly id: string; readonly reason?: string }> = [];
    const seenCheckpoints: string[] = [];
    const host = createMockDshHost({
      extraServices: {
        subagents: { cancel: vi.fn(async (id: string, reason?: string) => { cancelled.push({ id, reason }); }) },
        workflowEngine: {
          start: vi.fn(async (opts: { args?: Record<string, unknown> }) => {
            seenCheckpoints.push(String(opts.args?.checkpoint ?? ''));
            host.emit('agent/created', { id: 'a3-aud-1', sessionId: 's-a3-1' });
            host.emit('agent/created', { id: 'a3-aud-2', sessionId: 's-a3-2' });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a3-aud-1', toolName: 'read', payload: { callId: `a3-r-${seenCheckpoints.length}` } });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a3-aud-2', toolName: 'grep', payload: { callId: `a3-g-${seenCheckpoints.length}` } });
            return {
              id: `wf-a3-${seenCheckpoints.length}`, agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'CONTINUE',
                requirementAudit: [{ reqId: 'AMD-1', status: 'PARTIAL', evidenceRef: '', gap: 'pending impl' }],
              }),
            };
          }),
        },
      },
    });
    apply(host.ctx);
    const bucket = acquireRetainedState(name);
    const ws = makeTmpGitRepo('berry-aud2-12-4-');
    writeFileSync(join(ws, 't.test.mjs'), 'export {};\n');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set(ws, store);
    bucket.state.latchSessionRun('s-a3', 'run-a3', ws, 3);
    store.createRun({ runId: 'run-a3', workspaceRoot: ws, ownerSessionId: 's-a3', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'SCOPING', originalObjective: 'A3', baseCommitSha: '0'.repeat(40) });
    seedClosedClarification(store, 'run-a3');
    const callTool = async (toolName: string, args: Record<string, unknown>) => {
      const def = host.registeredTools.find((t) => t.name === toolName)!;
      return JSON.parse(String((await def.execute(args, { token: 't', name: toolName, arguments: args, sessionId: 's-a3', agent: { id: 'a-main', sessionId: 's-a3', workspaceRoot: ws } })).content)) as Record<string, unknown>;
    };
    expect((await callTool('berry_plan', {
      action: 'lock_plan',
      reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'S1' }, { reqId: 'REQ-2', kind: 'REQ', statement: 'S2' }],
      units: [
        { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, reqIds: ['REQ-1'] },
        { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
        { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, reqIds: ['REQ-2'] },
      ],
      oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'] }],
    })).ok).toBe(true);

    // Single-slice amendment (affectedSlices = 1) with no child subagents takes 0-token A3 fast-path
    bucket.state.issueHumanAmendToken('run-a3', 'single-slice');
    const fastAmended = await callTool('berry_plan', {
      action: 'amend',
      newObjective: 'Amended single-slice',
      supersededReqIds: [],
      addedReqs: [],
      impactedUnitIds: ['U-1'],
    });
    expect(fastAmended).toMatchObject({ ok: true, state: 'SCOPING', cancelledSubagents: 0, a3Verdict: 'CONTINUE' });
    expect(seenCheckpoints).toEqual([]);

    // Register 2 children on s-a3 and 1 unrelated child on s-other
    bucket.state.childToRootSession.set('child-1', 's-a3');
    bucket.state.childToRootSession.set('child-2', 's-a3');
    bucket.state.childToRootSession.set('child-other', 's-other');

    // Cross-slice amendment (affectedSlices = 2: S-1 & S-2) cancels s-a3 children and escalates A3 workflow
    bucket.state.issueHumanAmendToken('run-a3', 'cross-slice');
    const amended = await callTool('berry_plan', {
      action: 'amend',
      newObjective: 'Amended multi-slice',
      supersededReqIds: ['REQ-1'],
      addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'New' }],
      impactedUnitIds: ['U-1', 'S-2'],
    });
    expect(amended).toMatchObject({ ok: true, state: 'SCOPING', cancelledSubagents: 2, a3Verdict: 'REMEDIATION_REQUIRED' });
    expect(cancelled).toEqual([
      { id: 'child-1', reason: 'superseded_by_amendment' },
      { id: 'child-2', reason: 'superseded_by_amendment' },
    ]);
    expect(bucket.state.childToRootSession.has('child-1')).toBe(false);
    expect(bucket.state.childToRootSession.get('child-other')).toBe('s-other');
    expect(seenCheckpoints).toEqual(['amendment']);
  });

  it('W13-01 & W13-02: /berry amend recovers PAUSED(REMEDIATION_LIMIT_REACHED), propagates A3 failure, cancels unique multi-hop agent IDs, and keeps surviving guard chains', async () => {
    const cancelled: Array<{ readonly id: string; readonly reason?: string }> = [];
    let failA3 = false;
    const agents = [
      { id: 'a-main', sessionId: 's-w13' },
      { id: 'ag-c1', sessionId: 'sess-c1', parentId: 'a-main' },
      { id: 'ag-gc1', sessionId: 'sess-gc1', parentId: 'ag-c1' },
      { id: 'ag-gc-fail', sessionId: 'sess-gc-fail', parentId: 'ag-c1' },
    ];
    const host = createMockDshHost({
      bySession: (sid) => agents.find((a) => a.sessionId === sid),
      extraServices: {
        agents: { list: () => agents, get: (id: string) => agents.find((a) => a.id === id), bySession: (sid: string) => agents.find((a) => a.sessionId === sid) },
        subagents: {
          cancel: vi.fn(async (id: string, reason?: string) => {
            cancelled.push({ id, reason });
            if (id === 'ag-gc-fail') throw new Error('still running');
          }),
        },
        workflowEngine: {
          start: vi.fn(async () => {
            if (failA3) return { id: 'wf-w13-shell', agentsStarted: 0, result: Promise.resolve({ verdict: 'CONTINUE', requirementAudit: [] }) };
            host.emit('agent/created', { id: 'a3-w13-1', sessionId: 's-a3-w13-1' });
            host.emit('agent/created', { id: 'a3-w13-2', sessionId: 's-a3-w13-2' });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a3-w13-1', toolName: 'read', payload: { callId: 'w13-r1' } });
            host.emit('session/event', { type: 'tool/completed', agentId: 'a3-w13-2', toolName: 'grep', payload: { callId: 'w13-g1' } });
            return {
              id: 'wf-w13-ok', agentsStarted: 2,
              result: Promise.resolve({
                verdict: 'REMEDIATION_REQUIRED',
                requirementAudit: [{ reqId: 'AMD-W13', status: 'MISSING', evidenceRef: '', gap: 'not yet planned' }],
                remediationTasks: [{ title: 'Should stay advisory in SCOPING', reqIds: ['AMD-W13'] }],
              }),
            };
          }),
        },
      },
    });
    apply(host.ctx, { maxRemediationRounds: 2 });
    const bucket = acquireRetainedState(name);
    const ws = makeTmpGitRepo('berry-w13-01-02-');
    writeFileSync(join(ws, 't.test.mjs'), 'export {};\n');
    const store = SqliteStateStore.open({ dbPath: ':memory:' });
    bucket.state.stores.set(ws, store);
    bucket.state.latchSessionRun('s-w13', 'run-w13', ws, 3);
    store.createRun({ runId: 'run-w13', workspaceRoot: ws, ownerSessionId: 's-w13', ownerPid: process.pid, leaseMs: 60_000, tier: 3, state: 'PAUSED', originalObjective: 'W13', baseCommitSha: '0'.repeat(40) });
    store.updateRunFields('run-w13', { ultracodeClarified: true, remediationRounds: 2 });
    store.upsertRequirements('run-w13', [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'R1', revisionIntroduced: 1 }]);
    store.upsertUnits('run-w13', [
      { unitId: 'S-1', parentId: null, kind: 'slice', seq: 1, wave: 1, isSketch: false, title: 'S1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'pending', commitSha: null },
      { unitId: 'S-2', parentId: null, kind: 'slice', seq: 2, wave: 1, isSketch: true, title: 'S2', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'sketch', commitSha: null },
    ]);
    store.upsertOracles('run-w13', [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'], proofStatus: 'unverified', dirtyEpoch: 0, provenEpoch: null, lastExitCode: null }]);

    // Register paired agent+session entries + multi-hop grandchildren (grandchild -> child session -> root)
    bucket.state.childToRootSession.set('ag-c1', 's-w13');
    bucket.state.childToRootSession.set('sess-c1', 's-w13');
    bucket.state.childAgentToSession.set('ag-c1', 'sess-c1');
    bucket.state.childPolicies.set('ag-c1', 'r1_r4');
    bucket.state.childPolicies.set('sess-c1', 'r1_r4');
    bucket.state.childToRootSession.set('ag-gc1', 'sess-c1');
    bucket.state.childToRootSession.set('sess-gc1', 'sess-c1');
    bucket.state.childAgentToSession.set('ag-gc1', 'sess-gc1');
    bucket.state.childPolicies.set('ag-gc1', 'readonly');
    bucket.state.childPolicies.set('sess-gc1', 'readonly');
    bucket.state.childToRootSession.set('sess-gc-fail', 'sess-c1'); // only sessionId tracked; resolved via agents.bySession
    bucket.state.childPolicies.set('ag-gc-fail', 'readonly');
    bucket.state.childPolicies.set('sess-gc-fail', 'readonly');

    const callTool = async (toolName: string, args: Record<string, unknown>) => {
      const def = host.registeredTools.find((t) => t.name === toolName)!;
      const res = await def.execute(args, { token: 't', name: toolName, arguments: args, sessionId: 's-w13', agent: { id: 'a-main', sessionId: 's-w13', workspaceRoot: ws } });
      return { isError: Boolean(res.isError), body: JSON.parse(String(res.content)) as Record<string, unknown> };
    };

    // 1) Recover PAUSED(remediationRounds=2) via cross-slice amend: stays SCOPING, resets rounds=0, 0 rem-* units, cancels unique agent IDs once
    bucket.state.issueHumanAmendToken('run-w13', 'recover paused run');
    const r1 = await callTool('berry_plan', {
      action: 'amend', newObjective: 'Recovered objective', supersededReqIds: [],
      addedReqs: [{ reqId: 'AMD-W13', kind: 'AMD', statement: 'Added during recovery' }],
      impactedUnitIds: ['S-1', 'S-2'],
    });
    expect(r1.isError).toBe(false);
    expect(r1.body).toMatchObject({ ok: true, state: 'SCOPING', cancelledSubagents: 2, a3Verdict: 'REMEDIATION_REQUIRED' });
    expect(store.runInShortTx((tx) => tx.getRun('run-w13'))).toMatchObject({ state: 'SCOPING', remediationRounds: 0 });
    expect(store.runInShortTx((tx) => tx.listUnits('run-w13')).filter((u) => u.unitId.startsWith('rem-'))).toHaveLength(0);
    // W13-02: sub.cancel called once per unique agentId (never sessionIds)
    expect(cancelled.map((c) => c.id)).toEqual(['ag-c1', 'ag-gc1', 'ag-gc-fail']);
    expect(bucket.state.childToRootSession.has('ag-c1')).toBe(false);
    expect(bucket.state.childToRootSession.has('sess-c1')).toBe(false);
    expect(bucket.state.childPolicies.has('ag-gc1')).toBe(false);
    expect(bucket.state.childPolicies.has('sess-gc1')).toBe(false);
    // Surviving failed-cancel grandchild retains guard chain to rootSession despite parent deletion
    expect(bucket.state.resolveRootSession('sess-gc-fail')).toBe('s-w13');
    expect(bucket.state.childPolicies.get('ag-gc-fail')).toBe('readonly');
    expect(bucket.state.childPolicies.get('sess-gc-fail')).toBe('readonly');

    // 2) W13-01: A3 failure (SHELL_WORKFLOW_REJECTED) propagates ok: false + errorCode instead of silently returning ok
    failA3 = true;
    bucket.state.issueHumanAmendToken('run-w13', 'a3 failure propagation');
    const r2 = await callTool('berry_plan', {
      action: 'amend', newObjective: 'A3 shell fail', supersededReqIds: [], addedReqs: [], impactedUnitIds: ['S-1', 'S-2'],
    });
    expect(r2.isError).toBe(true);
    expect(r2.body).toMatchObject({ ok: false, code: 'SHELL_WORKFLOW_REJECTED' });
  });

  async function setupConcludeTurnHost(sid: string) {
    const repo = makeTmpGitRepo('berry-conclude-');
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-conclude-home-'));
    tempDirs.push(dshHome);
    writeFileSync(join(repo, 't.test.mjs'), 'export {};\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
    const order: string[] = [];
    const host = createMockDshHost({
      extraServices: {
        goals: {
          create: vi.fn(async () => ({ id: `goal-${sid}`, revision: 1 })),
          update: vi.fn(async () => { order.push('releaseRunGoal'); }),
        },
      },
    });
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    expect(await berryCmd.execute({ sessionId: sid, workspaceRoot: repo }, 'Conclude turn run')).toContain('Started T2 run');
    const runId = bucket.state.sessionToRun.get(sid)!.runId;
    const store = bucket.state.stores.get(repo)!;
    const makeClosable = () => {
      store.upsertRequirements(runId, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Ship', revisionIntroduced: 1 }]);
      store.upsertUnits(runId, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/**'], retryRung: 0, status: 'done', commitSha: null }]);
      store.upsertOracles(runId, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
      store.updateRunFields(runId, { state: 'VERIFYING' });
    };
    // concludeTurn is a method on the DSH tool-run context: it must be invoked with its receiver intact.
    const receivers: unknown[] = [];
    const close = async (finalSummary: string) => {
      const def = host.registeredTools.find((t) => t.name === 'berry_step')!;
      const args = { action: 'close', finalSummary };
      const exec = {
        token: 't', name: 'berry_step', sessionId: sid, arguments: args,
        agent: { id: `a-${sid}`, sessionId: sid, workspaceRoot: repo },
        concludeTurn(this: unknown) {
          receivers.push(this === exec ? 'exec' : this);
          order.push(bucket.state.sessionToRun.has(sid) ? 'concludeTurn(run-still-bound)' : 'concludeTurn');
        },
      };
      const res = await def.execute(args, exec as unknown as Parameters<typeof def.execute>[1]);
      return { isError: Boolean(res.isError), body: JSON.parse(String(res.content)) as Record<string, unknown> };
    };
    const emitSession = (e: DshSessionEvent) => host.emit('session/event', e);
    return { order, receivers, close, makeClosable, runId, emitSession };
  }

  it('M5 concludeTurn: a successful close calls exec.concludeTurn() once, as a method, after releaseRunGoal and clearSessionRun', async () => {
    const h = await setupConcludeTurnHost('s-ct-ok');
    h.makeClosable();
    const res = await h.close('All green');
    expect(res.body).toMatchObject({ ok: true, runId: h.runId, state: 'IDLE' });
    // Receiver must be preserved: `this` inside concludeTurn is the exec object DSH passed in.
    expect(h.receivers).toEqual(['exec']);
    expect(h.order).toEqual(['releaseRunGoal', 'concludeTurn']);
  });

  it('M5 concludeTurn: not called when the close transition fails', async () => {
    const h = await setupConcludeTurnHost('s-ct-fail');
    const res = await h.close('Too early');
    expect(res.isError).toBe(true);
    expect(h.order).not.toContain('concludeTurn');
    expect(h.order.some((e) => e.startsWith('concludeTurn'))).toBe(false);
  });

  it('M5 concludeTurn: not called when the closing summary is empty', async () => {
    const h = await setupConcludeTurnHost('s-ct-empty');
    h.makeClosable();
    const res = await h.close('   ');
    expect(res.body).toMatchObject({ ok: true, state: 'IDLE' });
    expect(h.order).toEqual(['releaseRunGoal']);
  });

  it('M5 re-anchor wiring: session compaction/end marks the run once, an error payload does not, clearing the run drops the mark', async () => {
    const h = await setupConcludeTurnHost('s-compact');
    const bucket = acquireRetainedState(name);
    const ev = (payload: Record<string, unknown>) =>
      ({ type: 'compaction/end', sessionId: 's-compact', payload }) as unknown as DshSessionEvent;
    h.emitSession(ev({ error: 'summarizer failed' }));
    expect(bucket.state.compactionReanchorRuns.has(h.runId)).toBe(false);
    h.emitSession(ev({}));
    expect(bucket.state.compactionReanchorRuns.has(h.runId)).toBe(true);
    expect(bucket.state.clearSessionRun('s-compact')).toBe(true);
    expect(bucket.state.compactionReanchorRuns.has(h.runId)).toBe(false);
  });

  it('zero-leak cleanup: berry_step(close) & clearSessionRun reclaim meter dedup/usageBaselines and clearRunGoalRef frees stale goal refs', async () => {
    const repo = makeTmpGitRepo('berry-zero-leak-');
    const dshHome = mkdtempSync(join(tmpdir(), 'berry-zero-leak-home-'));
    tempDirs.push(dshHome);
    writeFileSync(join(repo, 't.test.mjs'), 'export {};\n');
    execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    let goalSeq = 0;
    const goalUpdates: unknown[] = [];
    const host = createMockDshHost({
      extraServices: {
        goals: {
          create: vi.fn(async () => ({ id: `goal-zl-${++goalSeq}`, revision: goalSeq })),
          update: vi.fn(async (opts: unknown) => { goalUpdates.push(opts); }),
        },
      },
    });
    apply(host.ctx, { dshHome });
    const bucket = acquireRetainedState(name);
    const berryCmd = host.registeredCommandDefs.find((c) => c.name === 'berry') as { execute: (ctx: Record<string, unknown>, args: string) => Promise<string> };
    const callTool = async (toolName: string, args: Record<string, unknown>) => {
      const def = host.registeredTools.find((t) => t.name === toolName)!;
      const res = await def.execute(args, { token: 't', name: toolName, arguments: args, sessionId: 's-zl', agent: { id: 'a-zl', sessionId: 's-zl', workspaceRoot: repo } });
      return { isError: Boolean(res.isError), body: JSON.parse(String(res.content)) as Record<string, unknown> };
    };

    // Run 1: start T2, register goal ref, meter dedupId="turn-shared-1", then close via berry_step(close)
    expect(await berryCmd.execute({ sessionId: 's-zl', workspaceRoot: repo }, 'Run 1 close cleanup')).toContain('Started T2 run');
    const store = bucket.state.stores.get(repo)!;
    const run1Id = bucket.state.sessionToRun.get('s-zl')!.runId;
    await ensureRunGoalDriver(host.ctx, { id: 'a-zl', sessionId: 's-zl' }, { runId: run1Id, objective: 'Run 1 goal', sessionId: 's-zl' });
    host.emit('session/event', {
      type: 'assistant/message', sessionId: 's-zl',
      usage: { uncachedInput: 80, output: 20 },
      payload: { messageId: 'turn-shared-1', costUsd: 1.25 },
    } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)).toMatchObject({ runId: run1Id, spentTokens: 100 });
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(1.25, 6);

    store.upsertRequirements(run1Id, [{ reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'Ship', revisionIntroduced: 1 }]);
    store.upsertUnits(run1Id, [{ unitId: 'U-1', parentId: null, kind: 'task', seq: 1, wave: 1, isSketch: false, title: 'T1', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: [], retryRung: 0, status: 'done', commitSha: null }]);
    store.upsertOracles(run1Id, [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 't.test.mjs'], lockedTestPaths: ['t.test.mjs'], proofStatus: 'proven', dirtyEpoch: 0, provenEpoch: 0, lastExitCode: 0 }]);
    store.updateRunFields(run1Id, { state: 'VERIFYING' });

    const closeRes = await callTool('berry_step', { action: 'close', finalSummary: 'Run 1 closed cleanly' });
    expect(closeRes.isError).toBe(false);
    expect(closeRes.body).toMatchObject({ ok: true, runId: run1Id, state: 'IDLE', outcome: 'completed' });

    // Stale goal ref for Run 1 was freed on close (releaseRunGoal no longer sees cached goal-zl-1/revision 1)
    expect(await releaseRunGoal(host.ctx, undefined, run1Id, 'post-close')).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: run1Id, action: 'pause' });

    // Run 2 on the SAME session reusing dedupId="turn-shared-1" accurately records usage (proving meter.resetRun & usageBaselines.delete ran on close)
    expect(await berryCmd.execute({ sessionId: 's-zl', workspaceRoot: repo }, 'Run 2 reused dedupId')).toContain('Started T2 run');
    const run2Id = bucket.state.sessionToRun.get('s-zl')!.runId;
    expect(run2Id).not.toBe(run1Id);
    host.emit('session/event', {
      type: 'assistant/message', sessionId: 's-zl',
      usage: { uncachedInput: 25, output: 15 },
      payload: { messageId: 'turn-shared-1', costUsd: 0.4 },
    } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)).toMatchObject({ runId: run2Id, spentTokens: 40 });
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(0.4, 6);

    // Direct clearSessionRun also triggers onRunCleared cleanup (meter + usageBaselines + runGoals)
    await ensureRunGoalDriver(host.ctx, { id: 'a-zl', sessionId: 's-zl' }, { runId: run2Id, objective: 'Run 2 goal', sessionId: 's-zl' });
    expect(bucket.state.clearSessionRun('s-zl')).toBe(true);
    await Promise.resolve();
    expect(await releaseRunGoal(host.ctx, undefined, run2Id, 'post-clear')).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: run2Id, action: 'pause' });
    // Re-latching same run2Id after out-of-band SQLite spend re-seeds usageBaselines (proving usageBaselines.delete ran) and accepts reused dedupId
    store.updateRunFields(run2Id, { spentTokens: 140, spentUsd: 1.4 });
    bucket.state.latchSessionRun('s-zl', run2Id, repo, 2);
    host.emit('session/event', {
      type: 'assistant/message', sessionId: 's-zl',
      usage: { uncachedInput: 6, output: 4 },
      payload: { messageId: 'turn-shared-1', costUsd: 0.2 },
    } satisfies DshSessionEvent);
    expect(store.getActiveRun(repo)).toMatchObject({ runId: run2Id, spentTokens: 150 });
    expect(store.getActiveRun(repo)!.spentUsd).toBeCloseTo(1.6, 6);

    // Direct clearRunGoalRef synchronously frees a cached stale goal ref
    await ensureRunGoalDriver(host.ctx, undefined, { runId: 'run-direct-clear', objective: 'Direct clear', sessionId: 's-direct' });
    clearRunGoalRef('run-direct-clear');
    expect(await releaseRunGoal(host.ctx, undefined, 'run-direct-clear', 'direct')).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: 'run-direct-clear', action: 'pause' });

    // /berry abort captures cached goalId/revision synchronously before onRunCleared microtask frees runGoals
    store.updateRunFields(run2Id, { state: 'PAUSED' });
    await ensureRunGoalDriver(host.ctx, { id: 'a-zl', sessionId: 's-zl' }, { runId: run2Id, objective: 'Run 2 abort goal', sessionId: 's-zl' });
    const abortGoalSeq = goalSeq;
    expect(await berryCmd.execute({ sessionId: 's-zl', workspaceRoot: repo }, 'abort')).toContain('IDLE (aborted)');
    expect(goalUpdates.at(-1)).toEqual({ goalId: `goal-zl-${abortGoalSeq}`, revision: abortGoalSeq, action: 'pause' });
    expect(await releaseRunGoal(host.ctx, undefined, run2Id, 'post-abort')).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: run2Id, action: 'pause' });

    // HMR removal also frees active runs' cached goal refs in runGoals
    expect(await berryCmd.execute({ sessionId: 's-zl', workspaceRoot: repo }, 'Run 3 removal cleanup')).toContain('Started T2 run');
    const run3Id = bucket.state.sessionToRun.get('s-zl')!.runId;
    await ensureRunGoalDriver(host.ctx, { id: 'a-zl', sessionId: 's-zl' }, { runId: run3Id, objective: 'Run 3 goal', sessionId: 's-zl' });
    host.emit('internal/plugin', { uid: null, callback: apply, reason: 'removal' });
    expect(await releaseRunGoal(host.ctx, undefined, run3Id, 'post-removal')).toBe(true);
    expect(goalUpdates.at(-1)).toEqual({ goalId: run3Id, action: 'pause' });
  });
});
