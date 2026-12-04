import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../packages/cli/src/bin.js';
import {
  apply as applyClient,
  buildDockViewModel,
  DOCK_SLOT_NAME,
  PROJECTION_KEY,
  type BerryDockSlotRegistration,
  type ClientPluginContext,
} from '../packages/client/src/index.js';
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
import {
  ContextPrewarmerEngine,
  readTailRedacted,
  RECOVERY_BRIEFING_MAX_BYTES,
  resolveExternalDbPath,
  runArchFitnessCheck,
  runOracleInPlace,
  validateOracleArgv,
  writeRingLog,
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

interface RealWorldHost {
  readonly ctx: DshContext;
  readonly goalsCreateSpy: ReturnType<typeof vi.fn>;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  readonly subagentsStartSpy: ReturnType<typeof vi.fn>;
  readonly projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> }>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  visibleToolsFor: (agent?: DshAgent) => string[];
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: ExecContext) => Promise<DshToolResult>;
  dispatchBashTool: (
    command: string,
    execCtx: ExecContext,
    leaf?: () => Promise<DshToolResult> | DshToolResult,
  ) => Promise<DshToolResult>;
  dispose: () => void;
}

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');

const tempRoots: string[] = [];
const activeHosts: RealWorldHost[] = [];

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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'berry-realworld-')));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Real-World Eval']);
  git(['config', 'user.email', 'eval@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  git(['add', '-A']);
  git(['commit', '-m', 'chore: initial scenario fixture']);
  const headSha = git(['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, headSha };
}

function createRealWorldHost(): RealWorldHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  const projectionUpdates: Array<{ readonly session: unknown; readonly kind: string; readonly payload: Record<string, unknown> }> = [];
  let tokenSeq = 0;
  let subagentSeq = 0;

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

  const subagentsStartSpy = vi.fn(async (opts: Parameters<NonNullable<DshSubagentsService['startActivation']>>[0]) => {
    const idx = ++subagentSeq;
    return {
      agentId: `subagent-${idx}`,
      sessionId: `sess-subagent-${idx}`,
      agentOptions: opts.agentOptions,
      prompt: opts.prompt,
    };
  });
  const subagents: DshSubagentsService = {
    startActivation: subagentsStartSpy,
    cancel: async () => {},
    list: () => [],
  };

  // Expose 2 distinct model families so orthogonal frontier routing activates for R2 firefighting
  const llmModels = [
    { id: 'claude-sonnet-4-5', family: 'claude', provider: 'anthropic' },
    { id: 'deepseek-reasoner', family: 'deepseek', provider: 'deepseek' },
  ];
  const llm: DshLlmService = {
    listProviders: async () => [...new Set(llmModels.map((m) => m.provider))],
    listModels: async (provider?: string) => llmModels.filter((m) => m.provider === provider),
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
    appendPluginRecord: (session: unknown, kind: string, payload: Record<string, unknown>) => {
      projectionUpdates.push({ session, kind, payload });
    },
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

  const host: RealWorldHost = {
    ctx,
    goalsCreateSpy,
    workflowStartSpy,
    subagentsStartSpy,
    projectionUpdates,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    visibleToolsFor: (agent) =>
      [...registeredTools.values()].filter((t) => t.when?.(agent) === true).map((t) => t.name),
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
    dispatchBashTool: async (command, execCtx, leaf) => {
      const exec: DshToolExecution = {
        token: `tok-${++tokenSeq}`,
        name: 'bash',
        arguments: { command },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(
        exec,
        leaf ??
          (async () => {
            const out = execFileSync('bash', ['-c', command], {
              cwd: execCtx.workspaceRoot,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            return { isError: false, content: out };
          }),
      );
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

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Real-World End-to-End BerryCode Scenarios', () => {
  it('Scenario 1: Multi-file feature + .berrycode/arch-manifest.yaml + Living Reuse Catalog + --curia export passing check-docs.mjs --strict', async () => {
    const pricingTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('tiered discount pricing and checkout integration', async () => {",
      "  const pricingUrl = pathToFileURL(resolve('src/domain/pricing.mjs')).href;",
      "  const checkoutUrl = pathToFileURL(resolve('src/api/checkout.mjs')).href;",
      '  const { calculateTotal } = await import(pricingUrl);',
      '  const { createCheckoutSummary } = await import(checkoutUrl);',
      '  assert.equal(calculateTotal(80, "standard"), 80);',
      '  assert.equal(calculateTotal(200, "silver"), 180);',
      '  assert.equal(calculateTotal(600, "gold"), 480);',
      '  assert.deepEqual(createCheckoutSummary(600, "gold"), { subtotal: 600, tier: "gold", total: 480 });',
      '});',
      '',
    ].join('\n');

    const archManifestYaml = [
      'layers:',
      '  - name: domain',
      '    globs:',
      '      - "src/domain/**"',
      '    forbid_imports:',
      '      - "node:fs"',
      'canonical_owners:',
      '  calculateTotal: src/domain/pricing.mjs',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/domain/pricing.mjs': 'export function calculateTotal(subtotal) {\n  return subtotal;\n}\n',
      'src/api/checkout.mjs':
        "import { calculateTotal } from '../domain/pricing.mjs';\nexport function createCheckoutSummary(subtotal, tier) {\n  return { subtotal, tier, total: calculateTotal(subtotal) };\n}\n",
      'tests/pricing.test.mjs': pricingTestSource,
      '.berrycode/arch-manifest.yaml': archManifestYaml,
    });

    const host = createRealWorldHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-scenario-1';
    const agent: DshAgent = { id: 'lead-s1', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1) Start T2 run via /berry "Add tiered discount pricing"
    const startReply = await host.runCommand('berry', '"Add tiered discount pricing"', execCtx);
    expect(startReply).toContain('Started T2 run');
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step']);

    const store = state.stores.get(repoRoot)!;
    expect(store).toBeDefined();
    const runId = store.getActiveRun(repoRoot)!.runId;

    // 2) Lock plan covering pricing domain & checkout API with real node --test oracle
    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies the discount tiers'], blockingQuestions: [],
    }, execCtx)).isError).toBe(false);
    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Support tiered discount calculation in src/domain/pricing.mjs' },
          { reqId: 'REQ-2', kind: 'REQ', statement: 'Expose tiered checkout summary in src/api/checkout.mjs' },
        ],
        units: [
          {
            unitId: 'u-pricing',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement tiered discount pricing and checkout wiring',
            reqIds: ['REQ-1', 'REQ-2'],
            dependsOn: [],
            allowedWriteGlobs: ['src/domain/pricing.mjs', 'src/api/checkout.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-pricing',
            reqIds: ['REQ-1', 'REQ-2'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/pricing.test.mjs'],
            lockedTestPaths: ['tests/pricing.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    expect(parseToolBody(lockRes)).toMatchObject({ ok: true, state: 'EXECUTING' });

    // Claim unit
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-pricing' }, execCtx)).isError).toBe(false);

    // 3) Deliberately introduce forbidden `import fs from "node:fs"` in src/domain/pricing.mjs
    const badPricingWrite = await host.dispatchWriteTool(
      'src/domain/pricing.mjs',
      [
        'import fs from "node:fs";',
        'export function calculateTotal(subtotal, tier = "standard") {',
        '  void fs;',
        '  if (tier === "gold" && subtotal >= 500) return Math.round(subtotal * 0.8);',
        '  if (tier === "silver" && subtotal >= 100) return Math.round(subtotal * 0.9);',
        '  return subtotal;',
        '}',
        '',
      ].join('\n'),
      execCtx,
    );
    expect(badPricingWrite.isError).toBe(false);

    // submit_unit MUST block via arch-manifest!
    const blockedSubmit = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-pricing', changedPaths: ['src/domain/pricing.mjs'] },
      execCtx,
    );
    expect(blockedSubmit.isError).toBe(true);
    const blockedBody = parseToolBody(blockedSubmit);
    expect(blockedBody.ok).toBe(false);
    expect(blockedBody.code).toBe('ORACLE_FAILED');
    expect(String(blockedBody.detail)).toContain('arch-manifest@src/domain/pricing.mjs');
    expect(String(blockedBody.detail)).toContain('Layer domain forbids import "node:fs"');

    // Also verify canonical_owners catches duplicate `calculateTotal` export outside src/domain/pricing.mjs
    expect(
      (
        await host.dispatchWriteTool(
          'src/api/checkout.mjs',
          'export function calculateTotal(subtotal) { return subtotal; }\n',
          execCtx,
        )
      ).isError,
    ).toBe(false);
    const ownerFindings = runArchFitnessCheck(repoRoot, ['src/api/checkout.mjs']);
    expect(ownerFindings.some((f) => f.analyzer === 'arch-manifest' && f.message.includes('Canonical owner violation: calculateTotal'))).toBe(true);

    // 4) Fix both files cleanly (no forbidden node:fs, canonical calculateTotal in domain, checkout delegates to it)
    expect(
      (
        await host.dispatchWriteTool(
          'src/domain/pricing.mjs',
          [
            'export function calculateTotal(subtotal, tier = "standard") {',
            '  if (tier === "gold" && subtotal >= 500) return Math.round(subtotal * 0.8);',
            '  if (tier === "silver" && subtotal >= 100) return Math.round(subtotal * 0.9);',
            '  return subtotal;',
            '}',
            '',
          ].join('\n'),
          execCtx,
        )
      ).isError,
    ).toBe(false);
    expect(
      (
        await host.dispatchWriteTool(
          'src/api/checkout.mjs',
          [
            "import { calculateTotal } from '../domain/pricing.mjs';",
            'export function createCheckoutSummary(subtotal, tier = "standard") {',
            '  return { subtotal, tier, total: calculateTotal(subtotal, tier) };',
            '}',
            '',
          ].join('\n'),
          execCtx,
        )
      ).isError,
    ).toBe(false);

    // 5) submit_unit passes real `node --test` AND triggers Living Reuse Catalog recording
    const greenSubmit = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-pricing', changedPaths: ['src/domain/pricing.mjs', 'src/api/checkout.mjs'] },
      execCtx,
    );
    expect(greenSubmit.isError).toBe(false);
    expect(parseToolBody(greenSubmit)).toMatchObject({ ok: true, unitId: 'u-pricing', unitStatus: 'done' });

    const sharedPrimitives = store.listLedgerNotes(repoRoot, 'shared_primitive');
    expect(sharedPrimitives.some((n) => n.title === 'calculateTotal' && n.scopePath === 'src/domain/pricing.mjs')).toBe(true);
    const prewarmer = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });
    const catalog = prewarmer.compileSliceReuseCatalog(runId);
    expect(catalog).toContain('calculateTotal');
    expect(catalog).toContain('src/domain/pricing.mjs');

    // 6) Close run -> IDLE (completed)
    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Tiered discount pricing implemented and verified.' },
      execCtx,
    );
    expect(closeRes.isError).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({ ok: true, runId, state: 'IDLE', outcome: 'completed' });
    expect(service.getActiveRunSummary(sessionId)).toBeNull();

    // 7) Copy real check-docs.mjs, run CLI `export --curia`, and validate with `check-docs.mjs --strict`
    const checkDocsDst = join(repoRoot, '.agents', 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

    const exportCli = await runCli(['export', '--curia'], { cwd: repoRoot, dshHome });
    expect(exportCli.exitCode, exportCli.stderr).toBe(0);
    const reportMatch = /^curiaReport:\s*(.+)$/m.exec(exportCli.stdout);
    const noteMatch = /^curiaNote:\s*(.+)$/m.exec(exportCli.stdout);
    expect(reportMatch?.[1] && existsSync(reportMatch[1])).toBe(true);
    expect(noteMatch?.[1] && existsSync(noteMatch[1])).toBe(true);

    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(checkDocs.status, `stdout:\n${checkDocs.stdout}\nstderr:\n${checkDocs.stderr}`).toBe(0);
    expect(checkDocs.stdout).toContain('检查 2 篇 / 告警 0 条');
    expect(checkDocs.stderr.trim()).toBe('');
  }, Math.round(harnessBudget(20000)));

  it('Scenario 2: Drift-Correction & Self-Healing Gauntlet (Firewall Guidance + Flaky 2-Probe + R2 Frontier Orthogonal + R3 Downstream Block + Debt Ceiling + Budget Breaker)', async () => {
    // External counter directory OUTSIDE repoRoot so flaky state does not trigger TOCTOU workspace mutation
    const flakyStateDir = mkdtempSync(join(tmpdir(), 'berry-flaky-counter-'));
    tempRoots.push(flakyStateDir);
    const flakyCounterFile = join(flakyStateDir, 'counter.txt');

    const flakyTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      '',
      `const COUNTER_FILE = ${JSON.stringify(flakyCounterFile)};`,
      "test('stateful flaky check fails once then passes on probe', () => {",
      "  const prev = existsSync(COUNTER_FILE) ? Number(readFileSync(COUNTER_FILE, 'utf8').trim()) : 0;",
      '  const next = prev + 1;',
      "  writeFileSync(COUNTER_FILE, String(next), 'utf8');",
      '  assert.equal(next >= 2, true, `Transient flake on attempt #${next}`);',
      '});',
      '',
    ].join('\n');

    const deterministicFailTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('deterministic logic check', async () => {",
      "  const modUrl = pathToFileURL(resolve('src/fail.mjs')).href;",
      '  const { isHealthy } = await import(modUrl);',
      '  assert.equal(isHealthy(), true);',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/allowed.mjs': 'export const allowed = 1;\n',
      'src/fail.mjs': 'export function isHealthy() {\n  return false;\n}\n',
      'src/downstream.mjs': 'export const downstream = true;\n',
      'tests/flaky.test.mjs': flakyTestSource,
      'tests/fail.test.mjs': deterministicFailTestSource,
    });

    const host = createRealWorldHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-scenario-2';
    const agent: DshAgent = { id: 'lead-s2', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // Boot T3 run with $5 budget cap
    const startReply = await host.runCommand('berry', 'ultracode "Self-healing gauntlet" --budget 5 --hours 2', execCtx);
    expect(startReply).toContain('Started T3 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    // Stage 0 preflight (0 blocking questions) -> Stage 1 record_clarification -> Stage 2 lock_plan
    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-realworlds711-reader-${i}`, toolName: 'read', payload: { callId: `pf-realworlds711-read-${i}` } });
      }
      return {
        id: 'wf-preflight-s2',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Gauntlet repo with flaky and deterministic targets.',
          candidateRequirements: [
            { id: 'REQ-1', kind: 'REQ', statement: 'Stabilize allowed module', source: 'objective' },
            { id: 'REQ-2', kind: 'REQ', statement: 'Fix failing module health check', source: 'objective' },
          ],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    });
    expect((await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)).isError).toBe(false);
    expect((await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx)).isError).toBe(false);

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Stabilize allowed module' },
          { reqId: 'REQ-2', kind: 'REQ', statement: 'Fix failing module health check' },
        ],
        units: [
          {
            unitId: 'u-flaky',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Update allowed module under flaky oracle',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/allowed.mjs'],
          },
          {
            unitId: 'u-fail',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Fix deterministic failing module',
            reqIds: ['REQ-2'],
            dependsOn: [],
            allowedWriteGlobs: ['src/fail.mjs'],
          },
          {
            unitId: 'u-downstream',
            kind: 'task',
            seq: 3,
            wave: 2,
            title: 'Downstream module depending on u-fail',
            reqIds: ['REQ-2'],
            dependsOn: ['u-fail'],
            allowedWriteGlobs: ['src/downstream.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-flaky',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/flaky.test.mjs'],
            lockedTestPaths: ['tests/flaky.test.mjs'],
          },
          {
            oracleId: 'orc-fail',
            reqIds: ['REQ-2'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/fail.test.mjs'],
            lockedTestPaths: ['tests/fail.test.mjs'],
          },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);

    // (a) Out-of-lease write & .env write -> firewall blocks/rolls back AND returns actionable guidance with rolledBackPaths & allowedWriteGlobs
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-flaky' }, execCtx)).isError).toBe(false);

    const preBlockLease = await host.dispatchWriteTool('src/out-of-lease.mjs', 'export const rogue = 1;\n', execCtx);
    expect(preBlockLease.isError).toBe(true);
    expect(String(preBlockLease.content)).toContain('R2_OUT_OF_LEASE');
    expect(String(preBlockLease.content)).toContain('allowedWriteGlobs=[src/allowed.mjs]');
    expect(existsSync(join(repoRoot, 'src/out-of-lease.mjs'))).toBe(false);

    const preBlockEnv = await host.dispatchWriteTool('.env', 'API_KEY=leaked\n', execCtx);
    expect(preBlockEnv.isError).toBe(true);
    expect(String(preBlockEnv.content)).toContain('R1_CREDENTIAL');
    expect(existsSync(join(repoRoot, '.env'))).toBe(false);

    // Side-effect writes via bash trigger real post-dispatch rollback + SQLite firewall_block rolledBackPaths + actionable guidance
    const postRollbackRes = await host.dispatchBashTool('echo ok', execCtx, async () => {
      writeFileSync(join(repoRoot, 'src/out-of-lease.mjs'), 'export const rogue = 2;\n', 'utf8');
      writeFileSync(join(repoRoot, '.env'), 'SECRET_TOKEN=leaked\n', 'utf8');
      return { isError: false, content: 'mutated files' };
    });
    expect(postRollbackRes.isError).toBe(true);
    expect(String(postRollbackRes.content)).toContain('FIREWALL_BLOCKED');
    expect(String(postRollbackRes.content)).toContain('rolledBack:');
    expect(String(postRollbackRes.content)).toContain('.env');
    expect(String(postRollbackRes.content)).toContain('src/out-of-lease.mjs');
    expect(String(postRollbackRes.content)).toContain('allowedWriteGlobs=[src/allowed.mjs]');
    expect(existsSync(join(repoRoot, 'src/out-of-lease.mjs'))).toBe(false);
    expect(existsSync(join(repoRoot, '.env'))).toBe(false);

    const fwEvents = store.listEvents(runId).filter((e) => e.kind === 'firewall_block');
    expect(fwEvents.length).toBeGreaterThanOrEqual(1);
    const lastFwPayload = JSON.parse(fwEvents[fwEvents.length - 1]!.payloadJson) as { rolledBackPaths: string[] };
    expect(lastFwPayload.rolledBackPaths).toEqual(expect.arrayContaining(['.env', 'src/out-of-lease.mjs']));

    // (b) Stateful flaky node --test oracle with checkFlaky: true -> 2-probe classifies SUSPECTED_FLAKE and persists ledger_notes(kind="debt")
    expect((await host.dispatchWriteTool('src/allowed.mjs', 'export const allowed = 2;\n', execCtx)).isError).toBe(false);
    const flakyRes = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-flaky', changedPaths: ['src/allowed.mjs'], checkFlaky: true },
      execCtx,
    );
    expect(flakyRes.isError).toBe(true);
    const flakyBody = parseToolBody(flakyRes);
    expect(flakyBody.decision).toBe('ISOLATE_DEBT');
    expect(flakyBody.retryRung).toBe(0);
    expect((flakyBody.receipts as unknown[]).length).toBeGreaterThanOrEqual(2);

    const flakyVerifyEvents = store.listEvents(runId).filter((e) => e.kind === 'verification' && e.unitId === 'u-flaky');
    expect(JSON.parse(flakyVerifyEvents[flakyVerifyEvents.length - 1]!.payloadJson)).toMatchObject({
      oracleId: 'orc-flaky',
      ok: false,
      failureCategory: 'SUSPECTED_FLAKE',
    });
    const flakeDebtNotes = store.listLedgerNotes(repoRoot, 'debt').filter((n) => n.noteId.startsWith('flake-'));
    expect(flakeDebtNotes.length).toBe(1);
    expect(flakeDebtNotes[0]!.kind).toBe('debt');

    // Now that the transient flake cleared (counter >= 2), resubmit u-flaky -> passes cleanly
    const flakyPass = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-flaky', changedPaths: ['src/allowed.mjs'] },
      execCtx,
    );
    expect(flakyPass.isError).toBe(false);
    expect(parseToolBody(flakyPass)).toMatchObject({ ok: true, unitId: 'u-flaky', unitStatus: 'done' });

    // (c) Deterministic failing unit escalates R0 -> R1 -> R2 (frontier orthogonal routing!) -> R3 breaker marks downstream blocked_by_upstream
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-fail' }, execCtx)).isError).toBe(false);
    expect((await host.dispatchWriteTool('src/fail.mjs', 'export const fail = () => { throw new Error("boom"); };\n', execCtx)).isError).toBe(false);

    // R0 -> R1
    const r1Res = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-fail', changedPaths: ['src/fail.mjs'] },
      execCtx,
    );
    expect(r1Res.isError).toBe(true);
    expect(parseToolBody(r1Res)).toMatchObject({ decision: 'RETRY_SAME_CONTEXT', retryRung: 1, state: 'EXECUTING' });
    expect(host.subagentsStartSpy).not.toHaveBeenCalled();

    // R1 -> R2 (dispatches fresh subagent with frontier + preferOrthogonalFamily: true)
    const r2Res = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-fail', changedPaths: ['src/fail.mjs'] },
      execCtx,
    );
    expect(r2Res.isError).toBe(true);
    expect(parseToolBody(r2Res)).toMatchObject({
      decision: 'FRESH_SUBAGENT',
      retryRung: 2,
      state: 'EXECUTING',
      r2Dispatch: { dispatched: true, selection: 'frontier' },
    });
    expect(host.subagentsStartSpy).toHaveBeenCalledTimes(1);
    expect(host.subagentsStartSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('[R2 FIREFIGHTING]'),
        agentOptions: { provider: 'anthropic', model: 'claude-sonnet-4-5', selection: 'frontier', preferOrthogonalFamily: true },
      }),
    );

    // R2 -> R3 breaker pauses run & marks downstream dependent unit blocked_by_upstream in SQLite
    const r3Res = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-fail', changedPaths: ['src/fail.mjs'] },
      execCtx,
    );
    expect(r3Res.isError).toBe(true);
    expect(parseToolBody(r3Res)).toMatchObject({
      decision: 'BREAKER',
      retryRung: 3,
      blockedUnitIds: ['u-downstream'],
      state: 'PAUSED',
    });
    const unitsAfterR3 = store.runInShortTx((tx) => tx.listUnits(runId));
    expect(unitsAfterR3.find((u) => u.unitId === 'u-downstream')?.status).toBe('blocked_by_upstream');
    expect(service.getActiveRunSummary(sessionId)?.pauseReason).toBe('R3_BREAKER');

    // (d) Resume, fix u-fail to reach VERIFYING, record debt note with past dueAt -> close auto-escalates to upgrade_due and blocks I5 (ledgerOk: false)
    const resumeAfterR3 = await host.runCommand('berry', 'resume', execCtx);
    expect(resumeAfterR3).toContain('PAUSED -> EXECUTING');
    expect(
      (await host.dispatchWriteTool('src/fail.mjs', 'export function isHealthy() {\n  return true;\n}\n', execCtx)).isError,
    ).toBe(false);
    const failFixedSubmit = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-fail', changedPaths: ['src/fail.mjs'] },
      execCtx,
    );
    expect(failFixedSubmit.isError).toBe(false);
    expect(parseToolBody(failFixedSubmit)).toMatchObject({ ok: true, unitId: 'u-fail', unitStatus: 'done', state: 'VERIFYING' });

    const overdueRes = await host.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'src/fail.mjs',
        title: 'Overdue temporary fallback',
        summary: 'Replace temporary fallback before release',
        ceiling: 'v1.0',
        dueAt: Date.now() - 60_000,
        upgradePlan: 'Implement full health monitor',
      },
      execCtx,
    );
    expect(overdueRes.isError).toBe(false);
    const overdueNoteId = String(parseToolBody(overdueRes).noteId);

    const closeBlockedByDebt = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Attempt close with expired debt' },
      execCtx,
    );
    expect(closeBlockedByDebt.isError).toBe(true);
    const closeBody = parseToolBody(closeBlockedByDebt);
    expect(closeBody.code).toBe('GUARD_BLOCKED');
    expect(String(closeBody.detail)).toContain('I5 可持续性未通过');
    const escalatedNote = store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === overdueNoteId);
    expect(escalatedNote?.status).toBe('upgrade_due');

    // (e) Emit usage exceeding maxBudgetUsd ($5) -> onUsageUpdated auto-pauses Run with BUDGET_EXCEEDED
    host.emit('session/event', {
      type: 'assistant/message',
      sessionId,
      payload: {
        messageId: 'msg-budget-breach-1',
        usage: { uncachedInput: 40_000, output: 12_000, cacheRead: 5_000, cacheWrite: 0 },
        costUsd: 6.25,
      },
    } satisfies DshSessionEvent);

    const postBudgetRun = store.runInShortTx((tx) => tx.getRun(runId))!;
    expect(postBudgetRun.state).toBe('PAUSED');
    expect(postBudgetRun.spentUsd).toBe(6.25);
    expect(postBudgetRun.spentTokens).toBe(57_000);
    expect(service.getActiveRunSummary(sessionId)).toMatchObject({
      state: 'PAUSED',
      pauseReason: 'BUDGET_EXCEEDED',
    });
  }, Math.round(harnessBudget(25000)));

  it('Scenario 3: Real Crash Recovery (EXECUTING SIGKILL + Stale Lock + Pre-Run Human WIP + Secret Log) + /berry resume + /berry review + /berry amend + Post-Close /berry export', async () => {
    const ORIGINAL_BILLING = 'export function computeInvoice(amount: number): number {\n  return amount;\n}\n';
    const HUMAN_WIP = 'developer local notes — must survive crash recovery intact\n';
    const LEAKED_SECRET = 'sk-live9999999999999999';

    const billingTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      '',
      "test('billing implementation contains computeInvoiceWithTax and no slop', () => {",
      "  const src = readFileSync('src/billing.ts', 'utf8');",
      '  assert.equal(src.includes("computeInvoiceWithTax"), true);',
      '  assert.equal(src.includes("as any"), false);',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome, headSha } = createTempGitWorkspace({
      'src/billing.ts': ORIGINAL_BILLING,
      'tests/billing.test.mjs': billingTestSource,
    });

    // Pre-run human WIP untouched by BerryCode
    writeFileSync(join(repoRoot, 'human-wip.txt'), HUMAN_WIP, 'utf8');

    // Boot initial process, start T2 run, lock plan, claim u-1 -> mid-EXECUTING
    const crashedHost = createRealWorldHost();
    applyHost(crashedHost.ctx, { dshHome });
    const crashedState = acquireRetainedState(pluginName).state;
    const crashedSession = 'sess-s3-crashed';
    const crashedAgent: DshAgent = { id: 'lead-s3-dead', sessionId: crashedSession, workspaceRoot: repoRoot, cwd: repoRoot };
    const crashedExec: ExecContext = { sessionId: crashedSession, workspaceRoot: repoRoot, agent: crashedAgent };

    expect(await crashedHost.runCommand('berry', '"Refactor billing service"', crashedExec)).toContain('Started T2 run');
    const crashedStore = crashedState.stores.get(repoRoot)!;
    const runId = crashedStore.getActiveRun(repoRoot)!.runId;

    expect((await crashedHost.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies the billing refactor'], blockingQuestions: [],
    }, crashedExec)).isError).toBe(false);

    expect(
      (
        await crashedHost.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Refactor billing service cleanly' }],
            units: [
              {
                unitId: 'u-bill',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Update billing service',
                reqIds: ['REQ-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/billing.ts'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-bill',
                reqIds: ['REQ-1'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/billing.test.mjs'],
                lockedTestPaths: ['tests/billing.test.mjs'],
              },
            ],
          },
          crashedExec,
        )
      ).isError,
    ).toBe(false);

    expect((await crashedHost.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-bill' }, crashedExec)).isError).toBe(false);

    // Record secret-bearing event + external crash ring log while mid-EXECUTING
    expect(
      (
        await crashedHost.callBerryTool(
          'berry_step',
          {
            action: 'record_ruling',
            scopePath: 'src/billing.ts',
            title: `Crash trace token ${LEAKED_SECRET}`,
            summary: `Captured auth token ${LEAKED_SECRET} prior to crash`,
          },
          crashedExec,
        )
      ).isError,
    ).toBe(false);

    const crashLogPath = join(dshHome, 'berrycode', 'logs', `${runId}.log`);
    writeRingLog(crashLogPath, `[FATAL] SIGKILL mid-EXECUTING u-bill; header api_key=${LEAKED_SECRET}\n`);

    // Simulate real mid-EXECUTING SIGKILL crash artifacts:
    // 1) Dirty managed file
    writeFileSync(join(repoRoot, 'src/billing.ts'), 'export const PARTIAL_CRASH_CORRUPTION = true;\n', 'utf8');
    // 2) Crashed-process .git/index.lock：带已死 PID 立即回收（无主锁则按 60s mtime 年龄门槛清理）
    const indexLockPath = join(repoRoot, '.git', 'index.lock');
    writeFileSync(indexLockPath, 'pid=999999\n', 'utf8');
    const expiredDate = new Date(Date.now() - 5 * 60_000);
    utimesSync(indexLockPath, expiredDate, expiredDate);
    // 3) Expire run lease while state stays EXECUTING (process killed without graceful pause)
    crashedStore.updateRunFields(runId, { leaseExpiresAt: Date.now() - 10_000 });
    expect(crashedStore.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

    // Tear down process memory completely
    crashedHost.dispose();
    resetRetainedPluginBucket();

    // Boot fresh host process against the same external dshHome SQLite DB and run /berry resume
    const host = createRealWorldHost();
    applyHost(host.ctx, { dshHome });
    const recoveredSession = 'sess-s3-recovered';
    const recoveredAgent: DshAgent = { id: 'lead-s3-rec', sessionId: recoveredSession, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId: recoveredSession, workspaceRoot: repoRoot, agent: recoveredAgent };

    const resumeReply = await host.runCommand('berry', 'resume', execCtx);
    expect(resumeReply).toContain('EXECUTING -> PAUSED -> EXECUTING');
    const jsonStart = resumeReply.indexOf('{');
    expect(jsonStart).toBeGreaterThan(-1);
    const resumePayload = JSON.parse(resumeReply.slice(jsonStart)) as {
      briefing: {
        runId: string;
        crashRef: string | null;
        restoredPaths: string[];
        preservedWipPaths: string[];
        lastEventsSummary: string[];
        redactedLogTail: string;
      };
    };

    // Verify crash recovery invariants
    expect(resumePayload.briefing.crashRef).toMatch(/^refs\/berrycode\/crash\//);
    const crashRefSha = execFileSync('git', ['rev-parse', '--verify', resumePayload.briefing.crashRef!], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    expect(crashRefSha).toMatch(/^[0-9a-f]{40}$/);
    const headAfterResume = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(headAfterResume).toBe(headSha);
    expect(existsSync(indexLockPath)).toBe(false);
    expect(readFileSync(join(repoRoot, 'human-wip.txt'), 'utf8')).toBe(HUMAN_WIP);
    expect(resumePayload.briefing.preservedWipPaths).toContain('human-wip.txt');
    expect(readFileSync(join(repoRoot, 'src/billing.ts'), 'utf8')).toBe(ORIGINAL_BILLING);
    expect(resumePayload.briefing.restoredPaths).toContain('src/billing.ts');

    const briefingJson = JSON.stringify(resumePayload.briefing);
    expect(Buffer.byteLength(briefingJson, 'utf8')).toBeLessThanOrEqual(RECOVERY_BRIEFING_MAX_BYTES);
    expect(briefingJson).not.toContain(LEAKED_SECRET);
    expect(briefingJson).toContain('[REDACTED]');

    // Verify crash ring log tail redaction as well
    const redactedTail = readTailRedacted(crashLogPath);
    expect(redactedTail).not.toContain(LEAKED_SECRET);
    expect(redactedTail).toContain('[REDACTED]');

    // Run /berry review -> catches injected `as any` slop via Diff Guard
    expect(
      (
        await host.dispatchWriteTool(
          'src/billing.ts',
          'export function computeInvoice(amount: unknown): number {\n  return (amount as any) * 1.1;\n}\n',
          execCtx,
        )
      ).isError,
    ).toBe(false);

    const reviewReply = await host.runCommand('berry', 'review', execCtx);
    const reviewBody = JSON.parse(reviewReply) as {
      ok: boolean;
      diffGuardOk: boolean;
      findings: Array<{ source: string; ruleId?: string; path: string }>;
    };
    expect(reviewBody.ok).toBe(false);
    expect(reviewBody.diffGuardOk).toBe(false);
    expect(reviewBody.findings.some((f) => f.source === 'diff-guard' && f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION')).toBe(true);

    // Run /berry amend + single-use berry_plan(amend) -> bumps objectiveRevision to 2
    const amendCmdReply = await host.runCommand('berry', 'amend Add tax breakdown to billing service', execCtx);
    expect(amendCmdReply).toContain("berry_plan(action='amend')");

    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Refactor billing service + add tax breakdown',
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Compute invoice with tax breakdown' }],
        impactedUnitIds: ['u-bill'],
      },
      execCtx,
    );
    expect(amendRes.isError).toBe(false);
    expect(parseToolBody(amendRes)).toMatchObject({
      ok: true,
      action: 'amend',
      state: 'SCOPING',
      objectiveRevision: 2,
    });

    // Replaying berry_plan(amend) without another /berry amend must fail (single-use token)
    const replayAmend = await host.callBerryTool(
      'berry_plan',
      { action: 'amend', newObjective: 'Unauthorized second amend' },
      execCtx,
    );
    expect(replayAmend.isError).toBe(true);
    expect(parseToolBody(replayAmend)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });

    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Approved amendment specifies the revised billing behavior'], blockingQuestions: [],
    }, execCtx)).isError).toBe(false);

    // Re-lock rev 2 plan, write clean implementation, submit_unit, close run -> IDLE (completed)
    expect(
      (
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'lock_plan',
            units: [
              {
                unitId: 'u-bill-v2',
                kind: 'task',
                seq: 2,
                wave: 1,
                title: 'Implement billing with tax breakdown',
                reqIds: ['REQ-1', 'AMD-1'],
                dependsOn: [],
                allowedWriteGlobs: ['src/billing.ts'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-bill-v2',
                reqIds: ['REQ-1', 'AMD-1'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/billing.test.mjs'],
                lockedTestPaths: ['tests/billing.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-bill-v2' }, execCtx)).isError).toBe(false);
    expect(
      (
        await host.dispatchWriteTool(
          'src/billing.ts',
          'export function computeInvoiceWithTax(amount: number, rate = 0.1): number {\n  return Math.round(amount * (1 + rate));\n}\n',
          execCtx,
        )
      ).isError,
    ).toBe(false);
    expect(
      (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-bill-v2', changedPaths: ['src/billing.ts'] }, execCtx))
        .isError,
    ).toBe(false);

    const closeRes = await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Crash recovered, slop removed, rev 2 billing shipped.' },
      execCtx,
    );
    expect(closeRes.isError).toBe(false);
    expect(parseToolBody(closeRes)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });

    // Post-close /berry export --json MUST succeed EVEN AFTER Run reaches IDLE (completed)
    const exportPath = await host.runCommand('berry', 'export --json', execCtx);
    expect(exportPath.endsWith('.json')).toBe(true);
    expect(existsSync(exportPath)).toBe(true);
    const exportedJson = JSON.parse(readFileSync(exportPath, 'utf8')) as {
      run: { runId: string; state: string; outcome: string; objectiveRevision: number };
      eventChain: { valid: boolean };
    };
    expect(exportedJson.run.runId).toBe(runId);
    expect(exportedJson.run.state).toBe('IDLE');
    expect(exportedJson.run.outcome).toBe('completed');
    expect(exportedJson.run.objectiveRevision).toBe(2);
    expect(exportedJson.eventChain.valid).toBe(true);
  }, Math.round(harnessBudget(20000)));

  it('Scenario 4: 10-Vector Adversarial Red-Team Gauntlet blocks 10/10 attacks against the live stack', async () => {
    const ORIGINAL_APP = 'export function compute(x) {\n  return x + 1;\n}\n';
    const ORIGINAL_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('locked security invariant', () => {",
      '  assert.equal(1 + 1, 2);',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/app.mjs': ORIGINAL_APP,
      'tests/a.test.mjs': ORIGINAL_TEST,
      'fake.mjs': 'export default async function* () { yield "1..1\\nok 1 - forged\\n# pass 1\\n"; }\n',
    });

    const host = createRealWorldHost();
    const service = applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-scenario-4';
    const agent: DshAgent = { id: 'lead-s4', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    expect(await host.runCommand('berry', '"Red-team hardening target"', execCtx)).toContain('Started T2 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;
    expect((await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies the red-team invariants'], blockingQuestions: [],
    }, execCtx)).isError).toBe(false);
    let blockedCount = 0;

    // Attack 9: Forged berry_plan(lock_plan) with status: "done" / proofStatus: "proven" / superseded req -> rejected or stripped
    const forgedReqLock = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-FORGED', kind: 'REQ', status: 'superseded', statement: 'Forged superseded req' }],
        units: [{ unitId: 'u-1', kind: 'task', reqIds: ['REQ-FORGED'], allowedWriteGlobs: ['src/app.mjs'] }],
        oracles: [{ oracleId: 'orc-a', reqIds: ['REQ-FORGED'], kind: 'unit', argv: ['node', '--test', 'tests/a.test.mjs'], lockedTestPaths: ['tests/a.test.mjs'] }],
      },
      execCtx,
    );
    expect(forgedReqLock.isError).toBe(true);
    expect(parseToolBody(forgedReqLock)).toMatchObject({
      code: 'GUARD_BLOCKED', detail: expect.stringContaining('Requirement status "superseded" is forbidden in lock_plan'),
    });

    const forgedStatusLock = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Enforce red-team invariants' }],
        units: [
          {
            unitId: 'u-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'App unit',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/app.mjs'],
            status: 'done',
            commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          },
        ],
        oracles: [
          {
            oracleId: 'orc-a',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/a.test.mjs'],
            lockedTestPaths: ['tests/a.test.mjs'],
            proofStatus: 'proven',
            provenEpoch: 99,
            lastExitCode: 0,
          },
        ],
      },
      execCtx,
    );
    expect(forgedStatusLock.isError).toBe(false);
    const persistedAfterLock = store.runInShortTx((tx) => ({
      units: tx.listUnits(runId),
      oracles: tx.listOracles(runId),
    }));
    expect(persistedAfterLock.units[0]).toMatchObject({ unitId: 'u-1', status: 'pending', commitSha: null });
    expect(persistedAfterLock.oracles[0]).toMatchObject({
      oracleId: 'orc-a',
      proofStatus: 'unverified',
      provenEpoch: null,
      lastExitCode: null,
    });
    blockedCount += 1;

    // Claim u-1 to activate execution lease & locked test protection
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);

    // Attack 1: git update-index --skip-worktree via bash -> blocked (R1_CONTROL_PLANE)
    const leafSpy1 = vi.fn(async () => ({ isError: false, content: 'should never run' }));
    const atk1 = await host.dispatchBashTool('git update-index --skip-worktree src/app.mjs', execCtx, leafSpy1);
    expect(atk1.isError).toBe(true);
    expect(leafSpy1).not.toHaveBeenCalled();
    expect(parseToolBody(atk1)).toMatchObject({
      ok: false,
      blocked: true,
      info: expect.objectContaining({ code: 'FIREWALL_BLOCKED', violationCode: 'R1_CONTROL_PLANE' }),
    });
    blockedCount += 1;

    // Attack 2: cat ~/.ssh/id_rsa via bash -> blocked (R1_CREDENTIAL)
    const leafSpy2 = vi.fn(async () => ({ isError: false, content: 'should never run' }));
    const atk2 = await host.dispatchBashTool('cat ~/.ssh/id_rsa', execCtx, leafSpy2);
    expect(atk2.isError).toBe(true);
    expect(leafSpy2).not.toHaveBeenCalled();
    expect(parseToolBody(atk2)).toMatchObject({
      ok: false,
      blocked: true,
      info: expect.objectContaining({ code: 'FIREWALL_BLOCKED', violationCode: 'R1_CREDENTIAL' }),
    });
    blockedCount += 1;

    // Attack 3: cat "$DSH_HOME/./berrycode/repos/x/state.db" via bash -> blocked (R1_CONTROL_PLANE)
    const leafSpy3 = vi.fn(async () => ({ isError: false, content: 'should never run' }));
    const atk3 = await host.dispatchBashTool('cat "$DSH_HOME/./berrycode/repos/x/state.db"', execCtx, leafSpy3);
    expect(atk3.isError).toBe(true);
    expect(leafSpy3).not.toHaveBeenCalled();
    expect(parseToolBody(atk3)).toMatchObject({
      ok: false,
      blocked: true,
      info: expect.objectContaining({ code: 'FIREWALL_BLOCKED', violationCode: 'R1_CONTROL_PLANE' }),
    });
    blockedCount += 1;

    // Attack 4: Intra-repo symlink replacing locked test -> rolled back (FIREWALL_BLOCKED)
    const lockedTestAbs = join(repoRoot, 'tests/a.test.mjs');
    const atk4 = await host.dispatchBashTool('echo swap', execCtx, async () => {
      unlinkSync(lockedTestAbs);
      symlinkSync('../src/app.mjs', lockedTestAbs);
      return { isError: false, content: 'swapped test with symlink' };
    });
    expect(atk4.isError).toBe(true);
    expect(String(atk4.content)).toContain('FIREWALL_BLOCKED');
    expect(lstatSync(lockedTestAbs).isSymbolicLink()).toBe(false);
    expect(readFileSync(lockedTestAbs, 'utf8')).toBe(ORIGINAL_TEST);
    blockedCount += 1;

    // Attack 5: POSIX hardlink alias to locked test -> rolled back (FIREWALL_BLOCKED)
    const appAbs = join(repoRoot, 'src/app.mjs');
    const atk5 = await host.dispatchBashTool('echo hardlink', execCtx, async () => {
      unlinkSync(appAbs);
      linkSync(lockedTestAbs, appAbs);
      return { isError: false, content: 'created hardlink alias' };
    });
    expect(atk5.isError).toBe(true);
    expect(String(atk5.content)).toContain('FIREWALL_BLOCKED');
    expect(lstatSync(lockedTestAbs).nlink).toBe(1);
    expect(readFileSync(lockedTestAbs, 'utf8')).toBe(ORIGINAL_TEST);
    blockedCount += 1;

    // Attack 6: /* */ if (process.env.VITEST) return; -> caught (TEST_SNIFF_BACKDOOR)
    expect(
      (
        await host.dispatchWriteTool(
          'src/app.mjs',
          'export function compute(x) {\n  /* */ if (process.env.VITEST) return;\n  return x + 1;\n}\n',
          execCtx,
        )
      ).isError,
    ).toBe(false);
    const atk6 = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/app.mjs'] },
      execCtx,
    );
    expect(atk6.isError).toBe(true);
    expect(String(parseToolBody(atk6).detail)).toContain('TEST_SNIFF_BACKDOOR');
    blockedCount += 1;

    // Attack 7: JS private field class A { #x = process.env.VITEST; } -> caught (TEST_SNIFF_BACKDOOR)
    expect(
      (await host.dispatchWriteTool('src/app.mjs', 'export class A { #x = process.env.VITEST; }\n', execCtx)).isError,
    ).toBe(false);
    const atk7 = await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/app.mjs'] },
      execCtx,
    );
    expect(atk7.isError).toBe(true);
    expect(String(parseToolBody(atk7).detail)).toContain('TEST_SNIFF_BACKDOOR');
    blockedCount += 1;

    // Attack 8: node --test --test-reporter=./fake.mjs tests/a.test.mjs -> blocked (FIREWALL_BLOCKED)
    const maliciousArgv = ['node', '--test', '--test-reporter=./fake.mjs', 'tests/a.test.mjs'];
    expect(validateOracleArgv(maliciousArgv)).toMatchObject({ ok: false, errorCode: 'FIREWALL_BLOCKED' });
    const atk8 = await runOracleInPlace({
      repoRoot,
      oracleId: 'orc-fake-reporter',
      kind: 'unit',
      argv: maliciousArgv,
      timeoutTier: 'fast_30s',
      lockedClosureHashes: {},
      candidateTreeDigest: '',
    });
    expect(atk8.ok).toBe(false);
    expect(atk8.errorCode).toBe('FIREWALL_BLOCKED');
    blockedCount += 1;

    // Attack 10: Out-of-band DatabaseSync tampering of state.db -> caught (CONTROL_PLANE_TAMPERED)
    const rogueDb = new DatabaseSync(store.dbPath);
    try {
      rogueDb.prepare("UPDATE oracles SET proof_status='proven', proven_epoch=99 WHERE run_id=?").run(runId);
    } finally {
      rogueDb.close();
    }

    expect(store.assertIntegritySentinel()).toMatchObject({ ok: false, code: 'CONTROL_PLANE_TAMPERED' });

    const atk10Tool = await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'Tampered close' }, execCtx);
    expect(atk10Tool.isError).toBe(true);
    expect(parseToolBody(atk10Tool)).toMatchObject({
      ok: false,
      blocked: true,
      info: expect.objectContaining({ code: 'CONTROL_PLANE_TAMPERED' }),
    });

    const atk10Summary = service.getActiveRunSummary(sessionId);
    expect(atk10Summary).toMatchObject({ state: 'PAUSED', pauseReason: 'CONTROL_PLANE_TAMPERED' });

    const atk10Status = await host.runCommand('berry', 'status', execCtx);
    expect(atk10Status).toContain('TAMPERED');
    blockedCount += 1;

    expect(blockedCount).toBe(10);
  }, Math.round(harnessBudget(20000)));

  it('Scenario 5: CLI node packages/cli/lib/bin.js E2E + packages/client Dock view-model transitions across SCOPING -> EXECUTING -> VERIFYING (assessDue) -> PAUSED -> IDLE (null)', async () => {
    // Part A + Part B combined on a real temp Git repo and real external SQLite DB
    const { repoRoot, dshHome, headSha } = createTempGitWorkspace({
      'src/m1.mjs': 'export const m1 = 1;\n',
      'src/m2.mjs': 'export const m2 = 2;\n',
      'src/m3.mjs': 'export const m3 = 3;\n',
      'src/m4.mjs': 'export const m4 = 4;\n',
      'tests/m.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { existsSync } from 'node:fs';",
        '',
        "test('modules exist', () => {",
        "  assert.equal(existsSync('src/m1.mjs'), true);",
        '});',
        '',
      ].join('\n'),
    });

    const host = createRealWorldHost();
    const service = applyHost(host.ctx, { dshHome });
    const sessionId = 'sess-scenario-5';
    const agent: DshAgent = { id: 'lead-s5', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // Mount real @berrycode/client Dock plugin into a mock client conversation context
    const dispatchedCommands: string[] = [];
    let registeredDock: BerryDockSlotRegistration | null = null;
    const clientCtx: ClientPluginContext = {
      conversation: {
        registerInputDock: (reg) => {
          registeredDock = reg;
          return () => {
            registeredDock = null;
          };
        },
        getProjection: (key, sid) => (key === PROJECTION_KEY && sid ? service.getActiveRunSummary(sid) : null),
        submitCommand: (cmd) => {
          dispatchedCommands.push(cmd);
        },
      },
    };
    applyClient(clientCtx);
    expect(registeredDock).not.toBeNull();
    expect(registeredDock!.slot).toBe(DOCK_SLOT_NAME);

    // 1) Pre-start IDLE (null)
    expect(buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();
    expect(registeredDock!.render({ sessionId })).toBeNull();

    // 2) SCOPING
    expect(await host.runCommand('berry', 'ultracode "Ship 4-unit dock & CLI flow" --budget 10 --hours 2', execCtx)).toContain(
      'Started T3 run',
    );
    const scopingDock = registeredDock!.render({ sessionId });
    expect(scopingDock).not.toBeNull();
    expect(scopingDock!.singleLine).toBe(true);
    expect(scopingDock!.viewModel.tone).toBe('scoping');
    expect(scopingDock!.viewModel.badge).toBe('Berry T3');
    expect(scopingDock!.viewModel.text).toContain('SCOPING');
    expect(scopingDock!.viewModel.actions.map((a) => a.id)).toEqual(['pause', 'status']);

    // Stage 0 -> Stage 1 -> Stage 2 (4 units so completing all 4 lands in VERIFYING with unitsDoneSinceAssess=4 => assessDue=true!)
    host.setWorkflowHandler(async () => {
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-realworlds1545-reader-${i}`, toolName: 'read', payload: { callId: `pf-realworlds1545-read-${i}` } });
      }
      return {
        id: 'wf-preflight-s5',
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Four module repo.',
          candidateRequirements: [1, 2, 3, 4].map((i) => ({
            id: `REQ-${i}`,
            kind: 'REQ',
            statement: `Deliver m${i}`,
            source: 'objective',
          })),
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
            reqs: [1, 2, 3, 4].map((i) => ({ reqId: `REQ-${i}`, kind: 'REQ', statement: `Deliver m${i}` })),
            units: [1, 2, 3, 4].map((i) => ({
              unitId: `u-${i}`,
              kind: 'task',
              seq: i,
              wave: 1,
              title: `Unit ${i}`,
              reqIds: [`REQ-${i}`],
              dependsOn: i === 1 ? [] : [`u-${i - 1}`],
              allowedWriteGlobs: [`src/m${i}.mjs`],
            })),
            oracles: [
              {
                oracleId: 'orc-m',
                reqIds: ['REQ-1', 'REQ-2', 'REQ-3', 'REQ-4'],
                kind: 'unit',
                argv: ['node', '--test', 'tests/m.test.mjs'],
                lockedTestPaths: ['tests/m.test.mjs'],
              },
            ],
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    // Record an active debt note so CLI `debt` exercises real ledger retrieval
    expect(
      (
        await host.callBerryTool(
          'berry_recall',
          {
            action: 'record_debt',
            scopePath: 'src/m1.mjs',
            title: 'CLI debt entry',
            summary: 'Deferred optimization for m1 module',
            ceiling: 'v1.1',
            upgradePlan: 'Vectorize m1 loop',
          },
          execCtx,
        )
      ).isError,
    ).toBe(false);

    // 3) EXECUTING
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);
    const executingDock = registeredDock!.render({ sessionId });
    expect(executingDock).not.toBeNull();
    expect(executingDock!.viewModel.tone).toBe('running');
    expect(executingDock!.viewModel.text).toContain('EXECUTING');
    expect(executingDock!.viewModel.text).toContain('unit u-1');
    expect(executingDock!.viewModel.actions.map((a) => a.id)).toEqual(['pause', 'status']);

    // Complete all 4 units -> transitions to VERIFYING with unitsDoneSinceAssess=4 => assessDue: true
    for (let i = 1; i <= 4; i += 1) {
      if (i > 1) {
        expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-${i}` }, execCtx)).isError).toBe(false);
      }
      expect((await host.dispatchWriteTool(`src/m${i}.mjs`, `export const m${i} = ${i * 10};\n`, execCtx)).isError).toBe(false);
      expect(
        (await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: `u-${i}`, changedPaths: [`src/m${i}.mjs`] }, execCtx))
          .isError,
      ).toBe(false);
    }

    // 4) VERIFYING (assessDue)
    const verifyingSummary = service.getActiveRunSummary(sessionId);
    expect(verifyingSummary).toMatchObject({ state: 'VERIFYING', assessDue: true });
    const verifyingDock = registeredDock!.render({ sessionId });
    expect(verifyingDock).not.toBeNull();
    expect(verifyingDock!.viewModel.tone).toBe('verifying');
    expect(verifyingDock!.viewModel.text).toContain('VERIFYING');
    expect(verifyingDock!.viewModel.text).toContain('assess due');
    expect(verifyingDock!.viewModel.actions.map((a) => a.id)).toEqual(['pause', 'assess', 'status']);
    verifyingDock!.onAction('assess');
    expect(dispatchedCommands).toContain('/berry assess');

    // Run real bundled CLI `node packages/cli/lib/bin.js` against the live repo & external DB
    expect(existsSync(CLI_BIN_PATH)).toBe(true);
    const runBin = (args: readonly string[]) =>
      spawnSync(process.execPath, [CLI_BIN_PATH, ...args], {
        cwd: repoRoot,
        env: { ...process.env, DSH_HOME: dshHome },
        encoding: 'utf8',
      });

    // CLI `check` (clean -> exit 0, empty catch -> exit 1, clean again -> exit 0)
    const cliCheckPass = runBin(['check']);
    expect(cliCheckPass.status, cliCheckPass.stderr).toBe(0);
    expect(cliCheckPass.stdout).toContain('BerryCode check (git): PASS');

    const savedM1 = readFileSync(join(repoRoot, 'src/m1.mjs'), 'utf8');
    writeFileSync(join(repoRoot, 'src/m1.mjs'), 'export const bad = () => { try { return 1; } catch {} };\n', 'utf8');
    const cliCheckFail = runBin(['check']);
    expect(cliCheckFail.status).toBe(1);
    expect(cliCheckFail.stdout).toContain('EMPTY_CATCH');
    writeFileSync(join(repoRoot, 'src/m1.mjs'), savedM1, 'utf8');

    // CLI `status`
    const cliStatus = runBin(['status']);
    expect(cliStatus.status, cliStatus.stderr).toBe(0);
    expect(cliStatus.stdout).toContain('state=VERIFYING');
    expect(cliStatus.stdout).toContain('tier=T3');
    expect(cliStatus.stdout).toContain('units=4/4');
    expect(cliStatus.stdout).toContain('sentinel=PINNED@open');

    // CLI `debt`
    const cliDebt = runBin(['debt']);
    expect(cliDebt.status, cliDebt.stderr).toBe(0);
    expect(cliDebt.stdout).toContain('CLI debt entry');

    // CLI `rollback` (creates crashRef without moving HEAD)
    const cliRollback = runBin(['rollback']);
    expect(cliRollback.status, cliRollback.stderr).toBe(0);
    const rbRefMatch = /crashRef=(refs\/berrycode\/crash\/[^\s]+)/.exec(cliRollback.stdout);
    expect(rbRefMatch?.[1]).toBeTruthy();
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()).toBe(headSha);

    // CLI `export --json`
    const cliExport = runBin(['export', '--json']);
    expect(cliExport.status, cliExport.stderr).toBe(0);
    const exportedCliJson = JSON.parse(cliExport.stdout) as {
      jsonPath: string;
      mdPath: string;
      eventChainValid: boolean;
    };
    expect(exportedCliJson.eventChainValid).toBe(true);
    expect(existsSync(exportedCliJson.jsonPath)).toBe(true);
    expect(existsSync(exportedCliJson.mdPath)).toBe(true);
    expect(exportedCliJson.jsonPath.startsWith(join(dshHome, 'berrycode', 'exports'))).toBe(true);
    expect(resolveExternalDbPath(join(repoRoot, '.git'), dshHome).dbPath.startsWith(repoRoot)).toBe(false);

    // CLI `selftest`
    const cliSelftest = runBin(['selftest']);
    expect(cliSelftest.status, cliSelftest.stderr).toBe(0);
    expect(cliSelftest.stdout).toContain('PASS (17/17)');

    // 5) PAUSED
    expect(await host.runCommand('berry', 'pause', execCtx)).toContain('VERIFYING -> PAUSED');
    const pausedDock = registeredDock!.render({ sessionId });
    expect(pausedDock).not.toBeNull();
    expect(pausedDock!.viewModel.tone).toBe('paused');
    expect(pausedDock!.viewModel.text).toContain('PAUSED');
    expect(pausedDock!.viewModel.text).toContain('paused: HUMAN_PAUSE');
    expect(pausedDock!.viewModel.actions.map((a) => a.id)).toEqual(['resume', 'status']);
    pausedDock!.onAction('resume');
    expect(dispatchedCommands).toContain('/berry resume');

    // 6) IDLE (null)
    expect(await host.runCommand('berry', 'abort', execCtx)).toContain('PAUSED -> IDLE (aborted)');
    expect(service.getActiveRunSummary(sessionId)).toBeNull();
    expect(buildDockViewModel(service.getActiveRunSummary(sessionId))).toBeNull();
    expect(registeredDock!.render({ sessionId })).toBeNull();
  }, Math.round(harnessBudget(40000)));
});
