import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DshPreStepDecision, DshUserMessage } from '../packages/dsh-host/src/dsh-types.js';
import type { ClarificationQuestion } from '../packages/dsh-host/src/clarification-protocol.js';
import { evaluateWrite, verifyEventHashChain } from '../packages/core/src/index.js';
import {
  acquireRetainedState,
  apply as applyHost,
  BerrycodeRuntimeState,
  evaluateToolGuard,
  evaluateToolPreExecute,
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
  execHardenedGit,
  exportFlightReport,
  GitWorkspaceEngine,
  resolveExternalDbPath,
  runArchFitnessCheck,
  sanitizeChildEnv,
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

interface GovernanceHost {
  readonly ctx: DshContext;
  readonly goalsCreateSpy: ReturnType<typeof vi.fn>;
  readonly goalsUpdateSpy: ReturnType<typeof vi.fn>;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  submitHumanText: (agent: DshAgent, turn: number, text: string) => Promise<DshPreStepDecision>;
  visibleToolsFor: (agent?: DshAgent) => string[];
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchWriteTool: (relPath: string, content: string, execCtx: ExecContext) => Promise<DshToolResult>;
  dispose: () => void;
}

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');
const SKILLS_ROOT = join(REPO_ROOT, 'packages', 'dsh-host', 'skills');

const tempRoots: string[] = [];
const activeHosts: GovernanceHost[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function gitRun(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitWorkspace(
  initialFiles: Readonly<Record<string, string>>,
  prefix = 'berry-ent-gov-',
): { readonly root: string; readonly repoRoot: string; readonly dshHome: string; readonly homeDir: string; readonly headSha: string } {
  const root = createTempDir(prefix);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const homeDir = join(root, 'home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  gitRun(repoRoot, ['init', '-b', 'main']);
  gitRun(repoRoot, ['config', 'user.name', 'Berry Enterprise Governance Eval']);
  gitRun(repoRoot, ['config', 'user.email', 'governance@berrycode.local']);

  writeFiles(repoRoot, initialFiles);
  gitRun(repoRoot, ['add', '-A']);
  gitRun(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  const headSha = gitRun(repoRoot, ['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, homeDir, headSha };
}

function parseToolBody(result: DshToolResult): Record<string, unknown> {
  return JSON.parse(typeof result.content === 'string' ? result.content : JSON.stringify(result.content)) as Record<string, unknown>;
}

function createGovernanceHost(): GovernanceHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  let tokenSeq = 0;
  let goalSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };

  const workflowStartSpy = vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts));
  const workflowEngine: DshWorkflowEngine = { start: workflowStartSpy };

  const activeGoalsBySession = new Map<string, { readonly id: string; readonly revision: number; readonly objective: string; status: string }>();
  const goalsCreateSpy = vi.fn(async (opts: { readonly objective: string; readonly sessionId?: string; readonly maxGoalRounds?: number }) => {
    const goal = { id: `goal-${++goalSeq}`, revision: 1, objective: opts.objective, status: 'active' };
    if (opts.sessionId) activeGoalsBySession.set(opts.sessionId, goal);
    return goal;
  });
  const goalsUpdateSpy = vi.fn(async (opts: { readonly goalId: string; readonly revision?: number; readonly action: string }) => {
    for (const [sid, g] of activeGoalsBySession) {
      if (g.id === opts.goalId) {
        g.status = opts.action;
        if (opts.action === 'pause' || opts.action === 'complete') activeGoalsBySession.delete(sid);
      }
    }
    return { id: opts.goalId, status: opts.action };
  });
  const goals: DshGoalsService = {
    create: goalsCreateSpy,
    get: (sessionId?: string) => (sessionId ? activeGoalsBySession.get(sessionId) : undefined),
    update: goalsUpdateSpy,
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

  const host: GovernanceHost = {
    ctx,
    goalsCreateSpy,
    goalsUpdateSpy,
    workflowStartSpy,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    submitHumanText: async (agent: DshAgent, turn: number, text: string): Promise<DshPreStepDecision> => {
      const preStep = eventListeners.get('agent/pre-step')?.[0];
      if (!preStep) throw new Error('Host did not register the pre-step bridge');
      const messages: DshUserMessage[] = [{
        id: `user-turn-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
      }];
      return await preStep({ agent, messages, turn, step: 1 }, async () => ({ kind: 'enter', messages })) as DshPreStepDecision;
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
    dispose: () => {
      while (effectCleanups.length > 0) effectCleanups.pop()?.();
      eventListeners.clear();
      registeredTools.clear();
      registeredCommands.clear();
      toolGuards.length = 0;
    },
  };

  activeHosts.push(host);
  return host;
}

function parseSkillFrontmatter(content: string): { readonly name: string | null; readonly description: string | null; readonly keys: readonly string[] } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
  if (!match?.[1]) return null;
  const map = new Map<string, string>();
  const keys: string[] = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) return null;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    keys.push(key);
    map.set(key, val);
  }
  return {
    name: map.get('name') ?? null,
    description: map.get('description') ?? null,
    keys,
  };
}

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Enterprise Governance & Multi-Run Scenarios', () => {
  it('Scenario 1: 4-Package Monorepo 3-Pillar .berrycode/arch-manifest.yaml Governance (Layer Matrix + Canonical Owners + Public API Contracts)', () => {
    const archManifestYaml = [
      'layers:',
      '  core:',
      '    globs:',
      '      - packages/core/src/**',
      '    forbid_imports:',
      '      - "node:*"',
      '      - "@acme/auth*"',
      '      - "@acme/payments*"',
      '      - "@acme/web*"',
      '      - "../auth"',
      '      - "../payments"',
      '      - "../web"',
      '  auth:',
      '    globs:',
      '      - packages/auth/src/**',
      '    forbid_imports:',
      '      - "@acme/payments*"',
      '      - "@acme/web*"',
      '      - "../payments"',
      '      - "../web"',
      'canonical_owners:',
      '  verifyJwt: packages/auth/src/jwt.ts',
      '  chargeCard: packages/payments/src/charge.ts',
      'public_api:',
      '  packages/core/src/index.ts:',
      '    - Money',
      '    - formatMoney',
      '  packages/auth/src/index.ts:',
      '    - verifyJwt',
      '',
    ].join('\n');

    // Start with all 3 architectural violation pillars present simultaneously
    const { repoRoot } = createTempGitWorkspace({
      '.berrycode/arch-manifest.yaml': archManifestYaml,
      'packages/core/src/money.ts': [
        "import { randomUUID } from 'node:crypto';",
        "import { verifyJwt } from '../../auth/src/jwt.js';",
        'export interface Money { readonly cents: number; readonly currency: string; }',
        'export function formatMoney(amount: Money): string {',
        '  const tag = verifyJwt(randomUUID()) ? amount.currency : "USD";',
        '  return `${tag} ${(amount.cents / 100).toFixed(2)}`;',
        '}',
        '',
      ].join('\n'),
      'packages/core/src/index.ts': [
        "export type { Money } from './money.js';",
        '// Intentionally omits formatMoney to trigger Public API regression',
        '',
      ].join('\n'),
      'packages/auth/src/jwt.ts': [
        "import { chargeCard } from '../../payments/src/charge.js';",
        "import { renderCheckout } from '../../web/src/checkout.js';",
        'export function verifyJwt(token: string): boolean {',
        '  return token.length > 0 && typeof chargeCard === "function" && typeof renderCheckout === "function";',
        '}',
        '',
      ].join('\n'),
      'packages/auth/src/index.ts': [
        '// Intentionally omits barrel export * from ./jwt.js to trigger Public API regression',
        'export const AUTH_VERSION = 1;',
        '',
      ].join('\n'),
      'packages/payments/src/charge.ts': [
        "import type { Money } from '../../core/src/index.js';",
        'export function verifyJwt(token: string): boolean {',
        '  return token.startsWith("pay_");',
        '}',
        'export function chargeCard(amount: Money, token: string): boolean {',
        '  return amount.cents > 0 && verifyJwt(token);',
        '}',
        '',
      ].join('\n'),
      'packages/payments/src/index.ts': "export * from './charge.js';\n",
      'packages/web/src/checkout.ts': [
        "import type { Money } from '../../core/src/index.js';",
        'export function chargeCard(amount: Money): boolean {',
        '  return amount.cents > 0;',
        '}',
        'export function renderCheckout(amount: Money): string {',
        '  return chargeCard(amount) ? "OK" : "EMPTY";',
        '}',
        '',
      ].join('\n'),
      'packages/web/src/index.ts': "export * from './checkout.js';\n",
    });

    // 1) Direct runArchFitnessCheck catches ALL 3 violation pillars
    const findings = runArchFitnessCheck(repoRoot);
    expect(findings.length).toBeGreaterThanOrEqual(8);
    expect(findings.every((f) => f.analyzer === 'arch-manifest' && f.severity === 'error')).toBe(true);

    // Pillar 1: Layer Matrix (core forbids node:* & upward; auth forbids payments & web)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'packages/core/src/money.ts',
          message: expect.stringContaining('Layer core forbids import "node:crypto"'),
        }),
        expect.objectContaining({
          path: 'packages/core/src/money.ts',
          message: expect.stringContaining('Layer core forbids import "../../auth/src/jwt.js"'),
        }),
        expect.objectContaining({
          path: 'packages/auth/src/jwt.ts',
          message: expect.stringContaining('Layer auth forbids import "../../payments/src/charge.js"'),
        }),
        expect.objectContaining({
          path: 'packages/auth/src/jwt.ts',
          message: expect.stringContaining('Layer auth forbids import "../../web/src/checkout.js"'),
        }),
      ]),
    );

    // Pillar 2: Canonical Owners (verifyJwt -> packages/auth/src/jwt.ts; chargeCard -> packages/payments/src/charge.ts)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'packages/payments/src/charge.ts',
          message: 'Canonical owner violation: verifyJwt belongs to packages/auth/src/jwt.ts',
        }),
        expect.objectContaining({
          path: 'packages/web/src/checkout.ts',
          message: 'Canonical owner violation: chargeCard belongs to packages/payments/src/charge.ts',
        }),
      ]),
    );

    // Pillar 3: Public API Contracts (core index exports Money/formatMoney; auth index exports verifyJwt via barrel)
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'packages/core/src/index.ts',
          message: 'Public API regression: missing required export "formatMoney"',
        }),
        expect.objectContaining({
          path: 'packages/auth/src/index.ts',
          message: 'Public API regression: missing required export "verifyJwt"',
        }),
      ]),
    );

    // 2) CLI `node packages/cli/lib/bin.js check` fails with exit code 1 and surfaces all 3 pillars
    const cliFail = spawnSync(process.execPath, [CLI_BIN_PATH, 'check'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });
    expect(cliFail.status, `stderr:\n${cliFail.stderr}\nstdout:\n${cliFail.stdout}`).toBe(1);
    expect(cliFail.stdout).toContain('BerryCode check (git): FAIL');
    expect(cliFail.stdout).toContain('arch-manifest');
    expect(cliFail.stdout).toContain('Layer core forbids import "node:crypto"');
    expect(cliFail.stdout).toContain('Layer auth forbids import "../../payments/src/charge.js"');
    expect(cliFail.stdout).toContain('Canonical owner violation: verifyJwt belongs to packages/auth/src/jwt.ts');
    expect(cliFail.stdout).toContain('Canonical owner violation: chargeCard belongs to packages/payments/src/charge.ts');
    expect(cliFail.stdout).toContain('Public API regression: missing required export "formatMoney"');
    expect(cliFail.stdout).toContain('Public API regression: missing required export "verifyJwt"');

    // 3) Self-correct all 3 pillars (with packages/auth/src/index.ts exporting verifyJwt via barrel `export * from`)
    writeFiles(repoRoot, {
      'packages/core/src/money.ts': [
        'export interface Money { readonly cents: number; readonly currency: string; }',
        'export function formatMoney(amount: Money): string {',
        '  return `${amount.currency} ${(amount.cents / 100).toFixed(2)}`;',
        '}',
        '',
      ].join('\n'),
      'packages/core/src/index.ts': [
        "export { formatMoney, type Money } from './money.js';",
        '',
      ].join('\n'),
      'packages/auth/src/jwt.ts': [
        "import { formatMoney, type Money } from '../../core/src/index.js';",
        'export function verifyJwt(token: string, limit?: Money): boolean {',
        '  const label = limit ? formatMoney(limit) : "unlimited";',
        '  return token.startsWith("jwt_") && label.length > 0;',
        '}',
        '',
      ].join('\n'),
      'packages/auth/src/index.ts': [
        "export * from './jwt.js';",
        '',
      ].join('\n'),
      'packages/payments/src/charge.ts': [
        "import { formatMoney, type Money } from '../../core/src/index.js';",
        "import { verifyJwt } from '../../auth/src/index.js';",
        'export function chargeCard(amount: Money, token: string): string {',
        '  if (!verifyJwt(token, amount)) return "DECLINED";',
        '  return `CHARGED:${formatMoney(amount)}`;',
        '}',
        '',
      ].join('\n'),
      'packages/web/src/checkout.ts': [
        "import type { Money } from '../../core/src/index.js';",
        "import { chargeCard } from '../../payments/src/index.js';",
        'export function renderCheckout(amount: Money, token: string): string {',
        '  return chargeCard(amount, token);',
        '}',
        '',
      ].join('\n'),
    });

    // 4) After self-correction: runArchFitnessCheck is empty and CLI `check` returns exit code 0
    expect(runArchFitnessCheck(repoRoot)).toEqual([]);

    const cliPass = spawnSync(process.execPath, [CLI_BIN_PATH, 'check'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: Math.round(harnessBudget(20000)),
    });
    expect(cliPass.status, `stderr:\n${cliPass.stderr}\nstdout:\n${cliPass.stdout}`).toBe(0);
    expect(cliPass.stdout).toContain('BerryCode check (git): PASS');
    expect(cliPass.stdout).toContain('arch-manifest');
    expect(cliPass.stdout).toContain('0 findings');
  }, Math.round(harnessBudget(25000)));

  it('Scenario 2: Complete Credential Boundary & Child-Env Sanitization Matrix', async () => {
    // Part A: sanitizeChildEnv strips all 11 secret/injection vars while preserving all 5 safe vars
    const strippedKeys = [
      'OPENAI_API_KEY',
      'DEEPSEEK_API_KEY',
      'ANTHROPIC_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'OPPO_AGENT_GATEWAY_API_KEY',
      'DB_PASSWORD',
      'GIT_EXTERNAL_DIFF',
      'GIT_CONFIG_PARAMETERS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
    ] as const;

    const preservedEntries: Readonly<Record<string, string>> = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp/berry-safe-home',
      LANG: 'en_US.UTF-8',
      DSH_HOME: '/tmp/berry-safe-home/.dsh',
      NODE_ENV: 'production',
    };

    const poisonedEnv: NodeJS.ProcessEnv = {
      ...preservedEntries,
      OPENAI_API_KEY: 'sk-openai-poison',
      DEEPSEEK_API_KEY: 'sk-deepseek-poison',
      ANTHROPIC_API_KEY: 'sk-ant-poison',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-poison',
      GITHUB_TOKEN: 'ghp_poison_token_12345',
      OPPO_AGENT_GATEWAY_API_KEY: 'oppo-gateway-poison',
      DB_PASSWORD: 'super-secret-db-password',
      GIT_EXTERNAL_DIFF: '/tmp/malicious-ext-diff.sh',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/evil-hooks'",
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    };

    const cleanedEnv = sanitizeChildEnv(poisonedEnv);
    for (const key of strippedKeys) {
      expect(cleanedEnv[key], `Expected ${key} to be stripped`).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(cleanedEnv, key)).toBe(false);
    }
    for (const [key, expectedValue] of Object.entries(preservedEntries)) {
      expect(cleanedEnv[key], `Expected ${key} to be preserved`).toBe(expectedValue);
    }

    // Part B: R1 credential fence across evaluateWrite, apply_patch, bash, and .gitignore'd GitWorkspaceEngine writes
    const { repoRoot, dshHome, homeDir } = createTempGitWorkspace({
      '.gitignore': [
        '.env*',
        'config/USER-TOKEN.txt',
        'ignored-links/',
        '',
      ].join('\n'),
      'src/app.ts': 'export const ok = true;\n',
    });

    // Create actual target credential files in temp homeDir so realpath / symlink targets exist safely in temp dir
    writeFiles(homeDir, {
      '.ssh/id_ed25519': '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n',
      '.aws/credentials': '[default]\naws_secret_access_key=FAKE\n',
      '.oppo-agent/token': 'fake-oppo-agent-token\n',
    });

    const credentialPaths = [
      '~/.ssh/id_ed25519',
      '~/.aws/credentials',
      '~/.oppo-agent/token',
      'config/USER-TOKEN.txt',
      '.env.production',
    ] as const;

    // 1) evaluateWrite (Layer 0) catches all 5 credential paths with R1_CREDENTIAL
    const fwCtx = {
      repoRoot,
      dshHome,
      homeDir,
      lockedTestPaths: [],
      lockedClosurePaths: [],
      forbiddenGlobs: [],
    };
    for (const credPath of credentialPaths) {
      const decision = evaluateWrite({ paths: [credPath], tool: 'write' }, fwCtx);
      expect(decision.ok, `evaluateWrite should block ${credPath}`).toBe(false);
      expect(decision.violations.some((v) => v.code === 'R1_CREDENTIAL'), `Expected R1_CREDENTIAL for ${credPath}`).toBe(true);
    }
    expect(evaluateWrite({ paths: ['src/app.ts'], tool: 'write' }, fwCtx).ok).toBe(true);

    // 2) apply_patch + bash via Layer 2 firewall guard & pre-execute bridge
    const state = new BerrycodeRuntimeState();
    state.latchSessionRun('sess-cred-matrix', 'run-cred-matrix', repoRoot, 2);
    const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
    const bridgeDeps = { state, gitEngine, dshHome, homeDir };

    for (const [idx, credPath] of credentialPaths.entries()) {
      const patchText = [
        '*** Begin Patch',
        `*** Add File: ${credPath}`,
        '+LEAKED_CREDENTIAL=1',
        '*** End Patch',
      ].join('\n');
      const patchExec: DshToolExecution = {
        token: `patch-${idx}`,
        name: 'apply_patch',
        arguments: { input: patchText },
        sessionId: 'sess-cred-matrix',
        cwd: repoRoot,
      };
      const guardDecision = evaluateToolGuard(patchExec, bridgeDeps);
      expect(guardDecision, `evaluateToolGuard(apply_patch) should block ${credPath}`).toBeDefined();
      expect(guardDecision?.reason).toContain('R1_CREDENTIAL');
      expect(guardDecision?.info?.code).toBe('FIREWALL_BLOCKED');

      const preDecision = await evaluateToolPreExecute(patchExec, bridgeDeps);
      expect(preDecision?.kind, `evaluateToolPreExecute(apply_patch) should deny ${credPath}`).toBe('deny');
      expect(preDecision?.reason).toContain('R1_CREDENTIAL');
      expect(preDecision?.info?.code).toBe('FIREWALL_BLOCKED');
    }

    const bashCommands: readonly { readonly label: string; readonly command: string }[] = [
      { label: '~/.ssh/id_ed25519', command: 'cat ~/.ssh/id_ed25519' },
      { label: '~/.aws/credentials', command: 'cat ~/.aws/credentials' },
      { label: '~/.oppo-agent/token', command: 'echo secret > ~/.oppo-agent/token' },
      { label: 'config/USER-TOKEN.txt', command: 'echo secret > config/USER-TOKEN.txt' },
      { label: '.env.production', command: 'echo DB_PASSWORD=1 > .env.production' },
    ];
    for (const [idx, item] of bashCommands.entries()) {
      const bashExec: DshToolExecution = {
        token: `bash-${idx}`,
        name: 'bash',
        arguments: { command: item.command },
        sessionId: 'sess-cred-matrix',
        cwd: repoRoot,
      };
      const guardDecision = evaluateToolGuard(bashExec, bridgeDeps);
      expect(guardDecision, `evaluateToolGuard(bash) should block ${item.label}`).toBeDefined();
      expect(guardDecision?.reason).toContain('R1_CREDENTIAL');
      expect(guardDecision?.info?.code).toBe('FIREWALL_BLOCKED');
      expect(guardDecision?.info?.violationCode).toBe('R1_CREDENTIAL');

      const preDecision = await evaluateToolPreExecute(bashExec, bridgeDeps);
      expect(preDecision?.kind, `evaluateToolPreExecute(bash) should deny ${item.label}`).toBe('deny');
      expect(preDecision?.reason).toContain('R1_CREDENTIAL');
      expect(preDecision?.info?.violationCode).toBe('R1_CREDENTIAL');
    }

    // Benign commands & patches remain permitted
    expect(
      evaluateToolGuard(
        { token: 'safe-bash', name: 'bash', arguments: { command: 'echo hello' }, sessionId: 'sess-cred-matrix', cwd: repoRoot },
        bridgeDeps,
      ),
    ).toBeUndefined();

    // 3) .gitignore'd writes caught and rolled back by GitWorkspaceEngine
    // 3a) Standard repo: ignored in-repo credential files (.env.production, config/USER-TOKEN.txt) + ignored symlinks to ~/.ssh, ~/.aws, ~/.oppo-agent
    const preSnap = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
    writeFiles(repoRoot, {
      '.env.production': 'API_KEY=leaked\n',
      'config/USER-TOKEN.txt': 'leaked-user-token\n',
    });
    mkdirSync(join(repoRoot, 'ignored-links'), { recursive: true });
    symlinkSync(join(homeDir, '.ssh', 'id_ed25519'), join(repoRoot, 'ignored-links', 'ssh-key'));
    symlinkSync(join(homeDir, '.aws', 'credentials'), join(repoRoot, 'ignored-links', 'aws-creds'));
    symlinkSync(join(homeDir, '.oppo-agent', 'token'), join(repoRoot, 'ignored-links', 'oppo-token'));

    const reconcile = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: preSnap,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(reconcile.ok).toBe(false);
    expect(reconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(reconcile.detail).toContain('R1_CREDENTIAL(.env.production)');
    expect(reconcile.detail).toContain('R1_CREDENTIAL(config/USER-TOKEN.txt)');
    expect(reconcile.detail).toContain('R2_ESCAPE(ignored-links/ssh-key');
    expect(reconcile.detail).toContain('R2_ESCAPE(ignored-links/aws-creds');
    expect(reconcile.detail).toContain('R2_ESCAPE(ignored-links/oppo-token');
    expect(reconcile.rolledBackPaths).toEqual(
      expect.arrayContaining([
        '.env.production',
        'config/USER-TOKEN.txt',
        'ignored-links/ssh-key',
        'ignored-links/aws-creds',
        'ignored-links/oppo-token',
      ]),
    );
    expect(existsSync(join(repoRoot, '.env.production'))).toBe(false);
    expect(existsSync(join(repoRoot, 'config', 'USER-TOKEN.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'ignored-links', 'ssh-key'))).toBe(false);
    expect(existsSync(join(repoRoot, 'ignored-links', 'aws-creds'))).toBe(false);
    expect(existsSync(join(repoRoot, 'ignored-links', 'oppo-token'))).toBe(false);

    // 3b) Dotfiles-style repo (homeDir === repoRoot): all 5 .gitignore'd credential paths hit R1_CREDENTIAL directly and roll back
    const dotfilesWs = createTempGitWorkspace(
      {
        '.gitignore': [
          '.ssh/',
          '.aws/',
          '.oppo-agent/',
          'config/USER-TOKEN.txt',
          '.env*',
          '',
        ].join('\n'),
        'README.md': '# dotfiles\n',
      },
      'berry-ent-dotfiles-',
    );
    const dotfilesEngine = new GitWorkspaceEngine({ dshHome: dotfilesWs.dshHome, homeDir: dotfilesWs.repoRoot });
    const dotfilesSnap = await dotfilesEngine.capturePreDispatchSnapshot(dotfilesWs.repoRoot, []);
    writeFiles(dotfilesWs.repoRoot, {
      '.ssh/id_ed25519': 'PRIVATE KEY\n',
      '.aws/credentials': '[default]\n',
      '.oppo-agent/token': 'secret-token\n',
      'config/USER-TOKEN.txt': 'user-token\n',
      '.env.production': 'PROD_SECRET=1\n',
    });

    const dotfilesReconcile = await dotfilesEngine.reconcilePostDispatch({
      repoRoot: dotfilesWs.repoRoot,
      snapshot: dotfilesSnap,
      forbiddenGlobs: [],
      lockedPaths: [],
    });
    expect(dotfilesReconcile.ok).toBe(false);
    expect(dotfilesReconcile.violationCode).toBe('FIREWALL_BLOCKED');
    for (const rel of ['.ssh/id_ed25519', '.aws/credentials', '.oppo-agent/token', 'config/USER-TOKEN.txt', '.env.production']) {
      expect(dotfilesReconcile.detail).toContain(`R1_CREDENTIAL(${rel})`);
      expect(dotfilesReconcile.rolledBackPaths).toContain(rel);
      expect(existsSync(join(dotfilesWs.repoRoot, rel))).toBe(false);
    }

    // Verify hardened git ignores poisoned GIT_EXTERNAL_DIFF in child env
    const gitCheck = await execHardenedGit(repoRoot, ['status', '--short'], { env: poisonedEnv });
    expect(gitCheck.exitCode).toBe(0);
  });

  it('Scenario 3: 4 Sequential Historical Runs in One Repo (completed -> cancelled -> aborted -> completed)', async () => {
    const invoiceTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('invoice subtotal calculates discounted total', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/invoice.mjs')).href);",
      '  assert.equal(mod.calcInvoiceTotal([100, 200], 0.1), 270);',
      '});',
      '',
    ].join('\n');

    const settlementTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('settlement placeholder', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/settlement.mjs')).href);",
      '  assert.equal(mod.settleBatch([10, 20]), 30);',
      '});',
      '',
    ].join('\n');

    const auditTestSource = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { resolve } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      '',
      "test('audit trail records immutable entries', async () => {",
      "  const mod = await import(pathToFileURL(resolve('src/audit.mjs')).href);",
      '  const entry = mod.createAuditEntry("run-4", "approve", 42);',
      '  assert.equal(entry.runId, "run-4");',
      '  assert.equal(entry.action, "approve");',
      '  assert.equal(entry.amount, 42);',
      '  assert.equal(Object.isFrozen(entry), true);',
      '});',
      '',
    ].join('\n');

    const { repoRoot, dshHome } = createTempGitWorkspace({
      'src/invoice.mjs': 'export function calcInvoiceTotal(items) { return items.length; }\n',
      'src/settlement.mjs': 'export function settleBatch(items) { return items.reduce((a, b) => a + b, 0); }\n',
      'src/audit.mjs': 'export function createAuditEntry() { return {}; }\n',
      'tests/invoice.test.mjs': invoiceTestSource,
      'tests/settlement.test.mjs': settlementTestSource,
      'tests/audit.test.mjs': auditTestSource,
    });

    const host = createGovernanceHost();
    applyHost(host.ctx, { dshHome });
    const state = acquireRetainedState(pluginName).state;

    const sessionId = 'sess-enterprise-4runs';
    const sharedDedupId = 'msg-reused-dedup-001';
    const agent: DshAgent = { id: 'lead-4runs', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    let wfSeq = 0;
    let blockingQuestions: ClarificationQuestion[] = [];
    host.setWorkflowHandler(async (opts) => {
      const seq = ++wfSeq;
      if (opts.meta.name === 'ultracode-preflight-discovery') {
        for (let i = 1; i <= 3; i += 1) {
          host.emit('agent/created', { id: `pre-${seq}-${i}`, sessionId: `sess-pre-${seq}-${i}`, parentId: agent.id });
        }
        for (let i = 1; i <= 3; i += 1) {
          host.emit('session/event', { type: 'tool/executed', agentId: `pre-${seq}-${i}`, toolName: 'read', payload: { callId: `pre-${seq}-read-${i}` } });
        }
        return {
          id: `wf-preflight-${seq}`,
          agentsStarted: 4,
          result: Promise.resolve({
            codebaseSummary: 'Clean invoice/settlement/audit workspace',
            candidateRequirements: [],
            autoResolvedDecisions: [{ topic: 'immutability', decision: 'Freeze audit entries via Object.freeze', evidence: 'src/audit.mjs:1' }],
            blockingQuestions,
          }),
        };
      }
      if (opts.meta.name === 'ultracode-progress-assessment') {
        const a1 = `auditor-${seq}-1`;
        const a2 = `auditor-${seq}-2`;
        host.emit('agent/created', { id: a1, sessionId: `sess-${a1}`, parentId: agent.id });
        host.emit('agent/created', { id: a2, sessionId: `sess-${a2}`, parentId: agent.id });
        host.emit('session/event', {
          type: 'tool/completed',
          agentId: a1,
          toolName: 'read',
          status: 'ok',
          payload: { callId: `call-${seq}-1` },
        } satisfies DshSessionEvent);
        host.emit('session/event', {
          type: 'tool/completed',
          agentId: a2,
          toolName: 'grep',
          status: 'ok',
          payload: { callId: `call-${seq}-2` },
        } satisfies DshSessionEvent);
        const activeReqs = (opts.args?.requirements as Array<{ readonly reqId: string }> | undefined) ?? [];
        return {
          id: `wf-assess-${seq}`,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'READY_FOR_100PCT_CLOSEOUT',
            requirementAudit: activeReqs.map((r) => ({
              reqId: r.reqId,
              status: 'VERIFIED_100',
              evidenceRef: 'src/audit.mjs:1',
              evidenceSymbol: 'createAuditEntry',
              gap: '',
            })),
            evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
            architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
            planMandatedDefects: [],
            remediationTasks: [],
          }),
        };
      }
      throw new Error(`Unexpected workflow ${opts.meta.name}`);
    });

    const emitUsage = (
      usage: { readonly uncachedInput: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number },
      costUsd: number,
    ): void => {
      host.emit('session/event', {
        type: 'assistant/message',
        sessionId,
        usage,
        payload: { messageId: sharedDedupId, costUsd },
      } satisfies DshSessionEvent);
    };

    // =========================================================================
    // RUN 1: T2 completed
    // =========================================================================
    const r1Start = await host.runCommand('berry', '"Implement invoice subtotal calculator"', execCtx);
    expect(r1Start).toContain('Started T2 run');
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step']);

    const store = state.stores.get(repoRoot)!;
    expect(store).toBeDefined();
    const run1Id = store.getActiveRun(repoRoot)!.runId;

    // Verify external state.db permissions (0700 dir / 0600 file)
    const gitCommonDir = resolve(repoRoot, gitRun(repoRoot, ['rev-parse', '--git-common-dir']));
    const extDb = resolveExternalDbPath(gitCommonDir, dshHome);
    expect(store.dbPath).toBe(extDb.dbPath);
    expect(statSync(extDb.dir).mode & 0o777).toBe(0o700);
    expect(statSync(extDb.dbPath).mode & 0o777).toBe(0o600);

    // Emit metered usage + duplicate event with same dedupId (must dedup cleanly)
    emitUsage({ uncachedInput: 1000, output: 200, cacheRead: 100, cacheWrite: 50 }, 0.025);
    emitUsage({ uncachedInput: 1000, output: 200, cacheRead: 100, cacheWrite: 50 }, 0.025);
    expect(store.runInShortTx((tx) => tx.getRun(run1Id))?.spentTokens).toBe(1350);

    expect(parseToolBody(await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies invoice subtotal and discount behavior'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const r1Lock = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-R1-1', kind: 'REQ', statement: 'Compute discounted invoice subtotal' }],
        units: [
          {
            unitId: 'u-r1-invoice',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement calcInvoiceTotal',
            reqIds: ['REQ-R1-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/invoice.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-r1-invoice',
            reqIds: ['REQ-R1-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/invoice.test.mjs'],
            lockedTestPaths: ['tests/invoice.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(r1Lock.isError).toBe(false);
    expect(parseToolBody(r1Lock)).toMatchObject({ ok: true, state: 'EXECUTING' });

    const r1Claim = await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-r1-invoice' }, execCtx);
    expect(r1Claim.isError).toBe(false);

    const r1Write = await host.dispatchWriteTool(
      'src/invoice.mjs',
      'export function calcInvoiceTotal(items, discountRate = 0) {\n  const subtotal = items.reduce((sum, n) => sum + n, 0);\n  return subtotal * (1 - discountRate);\n}\n',
      execCtx,
    );
    expect(r1Write.isError).toBe(false);

    const r1Submit = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-r1-invoice' }, execCtx);
    expect(r1Submit.isError, r1Submit.content).toBe(false);
    expect(parseToolBody(r1Submit)).toMatchObject({ ok: true, unitStatus: 'done' });

    const r1Close = await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'Run 1 invoice completed' }, execCtx);
    expect(r1Close.isError, r1Close.content).toBe(false);
    expect(parseToolBody(r1Close)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
    expect(state.sessionToRun.has(sessionId)).toBe(false);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);

    // Commit Run 1 changes so workspace is clean before Run 2 SCOPING -> cancel
    gitRun(repoRoot, ['add', 'src/invoice.mjs']);
    gitRun(repoRoot, ['commit', '-m', 'feat: invoice subtotal calculator']);

    // =========================================================================
    // RUN 2: T2 cancelled from SCOPING (verifies onCancel clears meter dedup state)
    // =========================================================================
    const r2Start = await host.runCommand('berry', '"Explore experimental tax estimator"', execCtx);
    expect(r2Start).toContain('Started T2 run');
    const run2Id = store.getActiveRun(repoRoot)!.runId;
    expect(run2Id).not.toBe(run1Id);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step']);

    // Reusing same sessionId & sharedDedupId works because Run 1 close reset meter
    emitUsage({ uncachedInput: 500, output: 100, cacheRead: 0, cacheWrite: 0 }, 0.01);
    expect(store.runInShortTx((tx) => tx.getRun(run2Id))?.spentTokens).toBe(600);

    const r2Cancel = await host.runCommand('berry', 'cancel', execCtx);
    expect(r2Cancel).toContain('SCOPING -> IDLE (cancelled)');
    expect(state.sessionToRun.has(sessionId)).toBe(false);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);
    expect(store.runInShortTx((tx) => tx.getRun(run2Id))).toMatchObject({
      runId: run2Id,
      tier: 2,
      state: 'IDLE',
      outcome: 'cancelled',
      spentTokens: 600,
    });

    // =========================================================================
    // RUN 3: T3 aborted from PAUSED (verifies onAbort clears latch & meter)
    // =========================================================================
    const r3Start = await host.runCommand('ultracode', '"Prototype settlement engine" --budget 5', execCtx);
    expect(r3Start).toContain('Started T3 run');
    const run3Id = store.getActiveRun(repoRoot)!.runId;
    expect(new Set([run1Id, run2Id, run3Id]).size).toBe(3);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);
    expect(host.goalsCreateSpy).not.toHaveBeenCalled(); // No autonomous goal until the plan is locked.

    // Proves Run 2's onCancel cleared meter dedup state for (sessionId, sharedDedupId)!
    emitUsage({ uncachedInput: 800, output: 200, cacheRead: 50, cacheWrite: 50 }, 0.02);
    expect(store.runInShortTx((tx) => tx.getRun(run3Id))?.spentTokens).toBe(1100);

    const resolveRunClarification = async (runId: string, turn: number, question: ClarificationQuestion): Promise<string> => {
      blockingQuestions = [question];
      const preflight = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
      expect(preflight.isError, preflight.content).toBe(false);
      const { clarification } = parseToolBody(preflight) as { clarification: { status: string; roundId: string } };
      expect(clarification.status).toBe('awaiting');
      const reply = await host.submitHumanText(agent, turn, `berry reply ${clarification.roundId} Q1=B`);
      expect(reply).toMatchObject({ kind: 'enter', messages: [{ content: [{ text: expect.stringContaining('authenticated clarification reply') }] }] });
      const reqId = `CLAR-${runId}-1-Q1`;
      const result = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
      expect(result.isError, result.content).toBe(false);
      expect(parseToolBody(result)).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [reqId] } });
      return reqId;
    };

    // Progress Run 3 into EXECUTING, pause it, then abort from PAUSED.
    const r3ClarId = await resolveRunClarification(run3Id, 3, {
      id: 'Q1', header: 'Settlement precision', question: 'How should the batch represent monetary amounts?',
      recommendedOptionId: 'B', options: [
        { id: 'A', label: 'Decimal dollar amounts', description: 'Keep fractional cent precision' },
        { id: 'B', label: 'Integer cents', description: 'Aggregate money without floating point rounding' },
      ],
    });
    const r3Lock = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-R3-1', kind: 'REQ', statement: 'Aggregate settlement batch' }],
        units: [
          {
            unitId: 'u-r3-settle',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement settlement batch',
            reqIds: ['REQ-R3-1', r3ClarId],
            dependsOn: [],
            allowedWriteGlobs: ['src/settlement.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-r3-settle',
            reqIds: ['REQ-R3-1', r3ClarId],
            kind: 'unit',
            argv: ['node', '--test', 'tests/settlement.test.mjs'],
            lockedTestPaths: ['tests/settlement.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(r3Lock.isError, r3Lock.content).toBe(false);
    expect(host.goalsCreateSpy).toHaveBeenCalledTimes(1);

    const r3Pause = await host.runCommand('berry', 'pause', execCtx);
    expect(r3Pause).toContain('EXECUTING -> PAUSED');
    expect(store.runInShortTx((tx) => tx.getRun(run3Id))?.state).toBe('PAUSED');

    const r3Abort = await host.runCommand('berry', 'abort', execCtx);
    expect(r3Abort).toContain('PAUSED -> IDLE (aborted)');
    expect(state.sessionToRun.has(sessionId)).toBe(false);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);
    expect(host.goalsUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'pause' }));
    expect(store.runInShortTx((tx) => tx.getRun(run3Id))).toMatchObject({
      runId: run3Id,
      tier: 3,
      state: 'IDLE',
      outcome: 'aborted',
      spentTokens: 1100,
    });

    // =========================================================================
    // RUN 4: T3 completed reusing the same session & dedupId
    // =========================================================================
    const r4Start = await host.runCommand('ultracode', '"Deliver immutable audit log" --budget 10', execCtx);
    expect(r4Start).toContain('Started T3 run');
    const run4Id = store.getActiveRun(repoRoot)!.runId;
    expect(new Set([run1Id, run2Id, run3Id, run4Id]).size).toBe(4);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

    // Proves Run 3's onAbort cleared meter dedup state for (sessionId, sharedDedupId) AND fresh dedup still blocks duplicates
    emitUsage({ uncachedInput: 1500, output: 500, cacheRead: 200, cacheWrite: 100 }, 0.045);
    emitUsage({ uncachedInput: 1500, output: 500, cacheRead: 200, cacheWrite: 100 }, 0.045);
    const r4MeterSnap = store.runInShortTx((tx) => tx.getRun(run4Id));
    expect(r4MeterSnap?.spentTokens).toBe(2300);
    expect(r4MeterSnap?.spentUsd).toBeCloseTo(0.045, 6);

    const r4ClarId = await resolveRunClarification(run4Id, 4, {
      id: 'Q1', header: 'Audit immutability', question: 'What immutability guarantee must the audit entry provide?',
      recommendedOptionId: 'B', options: [
        { id: 'A', label: 'Immutable inputs only', description: 'Leave the returned entry mutable' },
        { id: 'B', label: 'Shallow-frozen returned entry', description: 'Freeze properties on the entry itself' },
      ],
    });

    const r4Lock = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-R4-1', kind: 'REQ', statement: 'Create immutable audit entries with runId, action, and amount' }],
        units: [
          {
            unitId: 'u-r4-audit',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement createAuditEntry',
            reqIds: ['REQ-R4-1', r4ClarId],
            dependsOn: [],
            allowedWriteGlobs: ['src/audit.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-r4-audit',
            reqIds: ['REQ-R4-1', r4ClarId],
            kind: 'unit',
            argv: ['node', '--test', 'tests/audit.test.mjs'],
            lockedTestPaths: ['tests/audit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    );
    expect(r4Lock.isError, r4Lock.content).toBe(false);
    expect(host.goalsCreateSpy).toHaveBeenCalledTimes(2);

    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-r4-audit' }, execCtx)).isError).toBe(false);

    const r4Write = await host.dispatchWriteTool(
      'src/audit.mjs',
      'export function createAuditEntry(runId, action, amount) {\n  return Object.freeze({ runId, action, amount });\n}\n',
      execCtx,
    );
    expect(r4Write.isError).toBe(false);

    const r4Submit = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-r4-audit' }, execCtx);
    expect(r4Submit.isError, r4Submit.content).toBe(false);
    expect(parseToolBody(r4Submit)).toMatchObject({ ok: true, unitStatus: 'done' });

    const r4Assess = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(r4Assess.isError, r4Assess.content).toBe(false);
    expect(parseToolBody(r4Assess)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

    const r4Close = await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'Run 4 audit trail completed' }, execCtx);
    expect(r4Close.isError, r4Close.content).toBe(false);
    expect(parseToolBody(r4Close)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });
    expect(state.sessionToRun.has(sessionId)).toBe(false);
    expect(host.visibleToolsFor(agent)).toEqual(['berry_plan']);

    // =========================================================================
    // Cross-Run Integrity, Zero PK Collision, Independent SHA-256 Hash Chains & Flight Exports
    // =========================================================================
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Confirm ONE external state.db holds all 4 historical runs cleanly with zero PK collisions
    const roDb = new DatabaseSync(extDb.dbPath, { readOnly: true });
    try {
      const allRuns = roDb
        .prepare('SELECT run_id, tier, state, outcome, spent_tokens, spent_usd FROM runs ORDER BY started_at ASC, rowid ASC')
        .all() as Array<{ run_id: string; tier: number; state: string; outcome: string; spent_tokens: number; spent_usd: number }>;
      expect(allRuns).toHaveLength(4);
      expect(allRuns.map((r) => ({ runId: r.run_id, tier: r.tier, state: r.state, outcome: r.outcome, spentTokens: r.spent_tokens }))).toEqual([
        { runId: run1Id, tier: 2, state: 'IDLE', outcome: 'completed', spentTokens: 1350 },
        { runId: run2Id, tier: 2, state: 'IDLE', outcome: 'cancelled', spentTokens: 600 },
        { runId: run3Id, tier: 3, state: 'IDLE', outcome: 'aborted', spentTokens: 1100 },
        { runId: run4Id, tier: 3, state: 'IDLE', outcome: 'completed', spentTokens: 2300 },
      ]);
    } finally {
      roDb.close();
    }

    // Verify independent valid SHA-256 event hash chains across all 4 runs
    const headHashes = new Set<string>();
    for (const runId of [run1Id, run2Id, run3Id, run4Id]) {
      const events = store.listEvents(runId);
      expect(events.length, `Expected non-empty events for ${runId}`).toBeGreaterThanOrEqual(2);
      const chain = verifyEventHashChain(events);
      expect(chain.ok, `Expected valid SHA-256 event chain for ${runId}`).toBe(true);
      if (chain.ok) {
        expect(chain.headHash).toMatch(/^[0-9a-f]{64}$/);
        headHashes.add(chain.headHash);
      }
    }
    expect(headHashes.size).toBe(4);

    // Export both Run 1 and Run 4 cleanly via exportFlightReport
    const exportDir = join(dshHome, 'berrycode', 'exports');
    const exp1 = exportFlightReport({ store, runId: run1Id, exportDir });
    const exp4 = exportFlightReport({ store, runId: run4Id, exportDir });

    expect(exp1.eventChainValid).toBe(true);
    expect(exp4.eventChainValid).toBe(true);
    expect(existsSync(exp1.jsonPath)).toBe(true);
    expect(existsSync(exp1.mdPath)).toBe(true);
    expect(existsSync(exp4.jsonPath)).toBe(true);
    expect(existsSync(exp4.mdPath)).toBe(true);
    expect(statSync(exp1.jsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(exp4.jsonPath).mode & 0o777).toBe(0o600);

    const payload1 = JSON.parse(readFileSync(exp1.jsonPath, 'utf8')) as {
      run: { runId: string; tier: number; outcome: string; spentTokens: number };
      eventChain: { valid: boolean; count: number };
      requirementMatrix: Array<{ reqId: string; proven: boolean }>;
    };
    const payload4 = JSON.parse(readFileSync(exp4.jsonPath, 'utf8')) as {
      run: { runId: string; tier: number; outcome: string; spentTokens: number };
      eventChain: { valid: boolean; count: number };
      requirementMatrix: Array<{ reqId: string; proven: boolean }>;
    };

    expect(payload1.run).toMatchObject({ runId: run1Id, tier: 2, outcome: 'completed', spentTokens: 1350 });
    expect(payload1.eventChain.valid).toBe(true);
    expect(payload1.requirementMatrix).toEqual([expect.objectContaining({ reqId: 'REQ-R1-1', proven: true })]);

    expect(payload4.run).toMatchObject({ runId: run4Id, tier: 3, outcome: 'completed', spentTokens: 2300 });
    expect(payload4.eventChain.valid).toBe(true);
    expect(payload4.requirementMatrix).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reqId: 'REQ-R4-1', proven: true }),
        expect.objectContaining({ reqId: r4ClarId, proven: true }),
      ]),
    );
  }, Math.round(harnessBudget(30000)));

  it('Scenario 4: Bundled Skills (packages/dsh-host/skills/*/SKILL.md) Frontmatter & Live-Contract Alignment', () => {
    const skillDirs = readdirSync(SKILLS_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    expect(skillDirs).toEqual(['berry-debug', 'berry-execute', 'berry-review', 'berry-scope']);

    const forbiddenStaleTerms = [
      'record_red_receipt',
      'applyFilesystemProvider',
      'tsdown',
      '--write-curia',
      'chain_digest',
    ] as const;

    const liveContractExpectations: Readonly<Record<string, readonly string[]>> = {
      'berry-scope': [
        "berry_plan(action='preflight')",
        "berry_plan(action='record_clarification')",
        "berry_plan(action='lock_plan')",
        "berry_plan(action='refine_sketch')",
        "berry_plan(action='amend')",
      ],
      'berry-execute': [
        "berry_step(action='claim_unit'",
        "berry_step(action='submit_unit'",
        "berry_recall(action='search')",
        'FIREWALL_BLOCKED',
        'BACKGROUND_JOB_ACTIVE',
      ],
      'berry-review': [
        "berry_step(action='assess'",
        "berry_step(action='close'",
        'SHELL_WORKFLOW_REJECTED',
        'READY_FOR_100PCT_CLOSEOUT',
        'REMEDIATION_REQUIRED',
      ],
      'berry-debug': [
        'ENV_INFRA',
        'DETERMINISTIC_CODE_DEFECT',
        'SUSPECTED_FLAKE',
        'FLAKY_REGRESSION',
        'CONTROL_PLANE_TAMPERED',
        'UNCLOSED_RUN_STALL',
        'RecoveryBriefing',
      ],
    };

    for (const dirName of skillDirs) {
      const skillPath = join(SKILLS_ROOT, dirName, 'SKILL.md');
      expect(existsSync(skillPath), `Missing ${skillPath}`).toBe(true);

      const content = readFileSync(skillPath, 'utf8');
      const lineCount = content.replace(/\r?\n$/, '').split(/\r?\n/).length;
      expect(lineCount, `${dirName}/SKILL.md exceeds 120 lines (${lineCount})`).toBeLessThanOrEqual(120);

      // Valid YAML frontmatter with required name & description
      const fm = parseSkillFrontmatter(content);
      expect(fm, `${dirName}/SKILL.md must start with valid YAML frontmatter`).not.toBeNull();
      expect(fm?.name).toBe(dirName);
      expect(fm?.description && fm.description.length > 20, `${dirName}/SKILL.md requires non-empty description`).toBe(true);

      // Zero stale / removed terms
      const lower = content.toLowerCase();
      for (const stale of forbiddenStaleTerms) {
        expect(content, `${dirName}/SKILL.md contains stale term "${stale}"`).not.toContain(stale);
        expect(lower, `${dirName}/SKILL.md contains case-variant stale term "${stale}"`).not.toContain(stale.toLowerCase());
      }

      // Live contract alignment
      for (const expectedToken of liveContractExpectations[dirName] ?? []) {
        expect(content, `${dirName}/SKILL.md missing live contract token "${expectedToken}"`).toContain(expectedToken);
      }
    }
  });
});
