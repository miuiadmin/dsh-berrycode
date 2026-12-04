import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// 机器自适应安全网：本文件用例拉起真实进程/宿主矩阵，墙钟随宿主负载与 CI 系数放大；
// 裸 15s 默认值是基础设施预算而非行为断言，统一走 harnessBudget。
import { harnessBudget } from '../examples/perf-budget.mjs';
import { verifyEventHashChain } from '../packages/core/src/index.js';
import { runCli } from '../packages/cli/src/bin.js';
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
  GitWorkspaceEngine,
  listDirtyPaths,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  verifyGitControlPlane,
} from '../packages/engines/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type PromptContextSpec = Parameters<DshSystemPromptService['context']>[0];
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface MockHost {
  readonly ctx: DshContext;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  visibleToolsFor: (agent?: DshAgent) => string[];
  renderCapsule: (agent?: DshAgent) => string;
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispose: () => void;
}

const tempRoots: string[] = [];
const activeHosts: MockHost[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function makeTempRoot(prefix = 'berry-prod-edge-'): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

function runGit(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(
  repoRoot: string,
  initialFiles: Record<string, string | Buffer>,
  options: { readonly commit?: boolean } = {},
): { readonly repoRoot: string; readonly headSha: string | null } {
  mkdirSync(repoRoot, { recursive: true });
  runGit(repoRoot, ['init', '-b', 'main']);
  runGit(repoRoot, ['config', 'user.name', 'Berry Edge Scenarios']);
  runGit(repoRoot, ['config', 'user.email', 'edge@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) writeFileSync(abs, content);
    else writeFileSync(abs, content, 'utf8');
  }

  if (options.commit === false) {
    return { repoRoot, headSha: null };
  }

  runGit(repoRoot, ['add', '-A']);
  runGit(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  return { repoRoot, headSha: runGit(repoRoot, ['rev-parse', 'HEAD']) };
}

function createMockHost(): MockHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const promptContexts: PromptContextSpec[] = [];
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };

  const workflowEngine: DshWorkflowEngine = {
    start: vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts)),
  };

  const goals: DshGoalsService = {
    create: vi.fn(async (opts: { readonly objective: string; readonly sessionId?: string }) => ({
      id: `goal-${Date.now()}`,
      objective: opts.objective,
      status: 'active',
    })),
    get: () => undefined,
    update: () => undefined,
  };

  const subagents: DshSubagentsService = {
    startActivation: vi.fn(async () => ({ agentId: 'sub-1', sessionId: 'sess-sub-1' })),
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
          content: JSON.stringify({ ok: false, code: 'GUARD_BLOCKED', detail: decision.reason, info: decision.info }),
        };
      }
    }
    for (const listener of [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[]) {
      const decision = await listener(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, code: 'GUARD_BLOCKED', detail: decision.reason, info: decision.info }),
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

  const host: MockHost = {
    ctx,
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
    renderCapsule: (agent) =>
      promptContexts.map((spec) => spec.text(agent)).filter(Boolean).join('\n'),
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command "${commandName}" not registered`);
      let replied = '';
      const out = await def.execute(
        {
          sessionId: execCtx.sessionId,
          workspaceRoot: execCtx.workspaceRoot,
          ...(execCtx.agent ? { agent: execCtx.agent } : {}),
          reply: (text: string) => {
            replied = text;
          },
        },
        args,
      );
      return typeof out === 'string' && out.length > 0 ? out : replied;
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
    dispose: () => {
      while (effectCleanups.length > 0) {
        effectCleanups.pop()?.();
      }
    },
  };

  activeHosts.push(host);
  return host;
}

function parseToolJson(result: DshToolResult): Record<string, unknown> {
  expect(typeof result.content).toBe('string');
  return JSON.parse(result.content as string) as Record<string, unknown>;
}

function assertStructuredError(
  result: DshToolResult,
  expectedCode: string,
  detailPattern?: RegExp,
): Record<string, unknown> {
  expect(result.isError).toBe(true);
  const body = parseToolJson(result);
  expect(body.ok).toBe(false);
  expect(body.code).toBe(expectedCode);
  expect(typeof body.detail).toBe('string');
  expect((body.detail as string).length).toBeGreaterThan(0);
  if (detailPattern) {
    expect(body.detail as string).toMatch(detailPattern);
  }
  return body;
}

function installAttestedWorkflowMock(host: MockHost, options: { readonly evidenceRef: string; readonly evidenceSymbol: string; readonly verdict?: string }): void {
  let seq = 0;
  host.setWorkflowHandler(async (opts) => {
    const id = `${opts.meta.name}-${++seq}`;
    const isPreflight = opts.meta.name.includes('preflight');
    const agentCount = isPreflight ? 3 : 2;
    for (let i = 1; i <= agentCount; i += 1) {
      const childId = `${id}-agent-${i}`;
      host.emit('agent/created', { id: childId, sessionId: `sess-${childId}`, parentId: opts.parent?.id ?? 'parent' });
      host.emit('session/event', {
        type: 'tool/executed',
        agentId: childId,
        toolName: i % 2 === 1 ? 'read' : 'grep',
        status: 'ok',
        payload: { callId: `call-${id}-${i}` },
      });
    }
    if (isPreflight) {
      return {
        id,
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Clean JS fixture repo with real unit test.',
          candidateRequirements: [],
          autoResolvedDecisions: [],
          blockingQuestions: [],
        }),
      };
    }
    const rawReqs = Array.isArray(opts.args?.requirements) ? (opts.args?.requirements as Array<{ reqId: string }>) : [];
    return {
      id,
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: options.verdict ?? 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: rawReqs.map((r) => ({
          reqId: r.reqId,
          status: 'VERIFIED_100',
          evidenceRef: options.evidenceRef,
          evidenceSymbol: options.evidenceSymbol,
          gap: '',
        })),
        evidenceAudit: {
          allOraclesProvenAndFresh: true,
          antiSlopClean: true,
          blockingFindings: [],
        },
        architectureHealth: {
          status: 'CLEAN',
          entropyRisks: [],
          duplicatePrimitives: [],
        },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
}

afterEach(() => {
  while (activeHosts.length > 0) {
    activeHosts.pop()?.dispose();
  }
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Production edge-case scenarios', () => {
  it('1. Racy-git same-size same-mtime binary rollback via both GitWorkspaceEngine and forensics.ts', async () => {
    const root = makeTempRoot('berry-racy-bin-');
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(dshHome, { recursive: true });

    const originalBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const tamperedBytes = Buffer.from([9, 9, 9, 9, 9, 9, 9, 9]);
    initGitRepo(repoRoot, { 'assets/icon.bin': originalBytes }, { commit: false });

    const iconPath = join(repoRoot, 'assets', 'icon.bin');
    // Disable core.trustctime so an OS-updated ctime across a 1-second wall-clock boundary cannot
    // break the same-size same-mtime stat-cache match; backdate mtime before commit/refresh so
    // the index entry is strictly older than .git/index and never triggers Git's racy-git smudge check.
    runGit(repoRoot, ['config', 'core.trustctime', 'false']);
    const pastSec = Math.floor(Date.now() / 1000) - 10;
    const pastDate = new Date(pastSec * 1000);
    utimesSync(iconPath, pastDate, pastDate);
    runGit(repoRoot, ['add', '-A']);
    runGit(repoRoot, ['commit', '-m', 'feat: add binary icon']);

    const committedStat = statSync(iconPath);
    const engine = new GitWorkspaceEngine({ dshHome });

    // Part A: GitWorkspaceEngine.reconcilePostDispatch detects & restores exact binary bytes when locked
    const snapshot = await engine.capturePreDispatchSnapshot(repoRoot, ['assets/icon.bin']);
    writeFileSync(iconPath, tamperedBytes);
    utimesSync(iconPath, committedStat.atime, committedStat.mtime);
    expect(readFileSync(iconPath).equals(tamperedBytes)).toBe(true);
    expect(statSync(iconPath).size).toBe(committedStat.size);
    expect(Math.trunc(statSync(iconPath).mtimeMs)).toBe(Math.trunc(committedStat.mtimeMs));

    const reconcile = await engine.reconcilePostDispatch({
      repoRoot,
      snapshot,
      lockedPaths: ['assets/icon.bin'],
      forbiddenGlobs: [],
    });
    expect(reconcile.ok).toBe(false);
    expect(reconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(reconcile.rolledBackPaths).toContain('assets/icon.bin');
    expect(readFileSync(iconPath).equals(originalBytes)).toBe(true);

    // Re-align stat cache to a backdated integer-second mtime (5s earlier than .git/index)
    // so git status is 100% deterministically fooled by same-size same-mtime across 1s boundaries.
    const past = new Date((Math.floor(Date.now() / 1000) - 5) * 1000);
    utimesSync(iconPath, past, past);
    runGit(repoRoot, ['update-index', '--refresh']);
    writeFileSync(iconPath, tamperedBytes);
    utimesSync(iconPath, past, past);
    expect(readFileSync(iconPath).equals(tamperedBytes)).toBe(true);
    // Confirm git status is genuinely fooled by same-size same-mtime
    expect(runGit(repoRoot, ['status', '--porcelain'])).toBe('');

    // Part B: recoverCrashNonDestructively restores exact [1,2,3,4,5,6,7,8] from HEAD even when stat cache matches
    const plan = await recoverCrashNonDestructively({
      repoRoot,
      runId: 'run-racy-binary',
      state: 'EXECUTING',
      activeUnitId: 'U-BIN-1',
      managedPaths: ['assets/icon.bin'],
    });
    expect(plan.restoredPaths).toContain('assets/icon.bin');
    expect(readFileSync(iconPath).equals(originalBytes)).toBe(true);
  });

  it('2. Unborn repo (0 commits) and detached HEAD operation without crashing or moving HEAD', async () => {
    const root = makeTempRoot('berry-git-states-');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(dshHome, { recursive: true });

    // --- Part A: Unborn repo (freshly git init, 0 commits, 1 untracked file src/init.mjs) ---
    const unbornRepo = join(root, 'unborn-repo');
    const originalInitContent = 'export const initialized = true;\n';
    initGitRepo(unbornRepo, { 'src/init.mjs': originalInitContent }, { commit: false });

    // Confirm repo truly has 0 commits
    expect(() => runGit(unbornRepo, ['rev-parse', '--verify', 'HEAD'])).toThrow();

    const unbornCp = await verifyGitControlPlane(unbornRepo);
    expect(unbornCp.ok).toBe(true);
    if (unbornCp.ok) {
      expect(unbornCp.digest).toMatch(/^[0-9a-f]{64}$/);
    }

    const unbornDirty = await listDirtyPaths(unbornRepo);
    expect(unbornDirty.map((d) => d.path)).toEqual(['src/init.mjs']);
    expect(unbornDirty[0]?.untracked).toBe(true);

    const engine = new GitWorkspaceEngine({ dshHome });
    const unbornSnap = await engine.capturePreDispatchSnapshot(unbornRepo, ['src/init.mjs']);
    expect(unbornSnap.dirtyPaths).toContain('src/init.mjs');

    // Mutate locked untracked file + create an out-of-scope file, then verify clean rollback
    writeFileSync(join(unbornRepo, 'src', 'init.mjs'), 'export const initialized = false;\n', 'utf8');
    writeFileSync(join(unbornRepo, 'src', 'disallowed.mjs'), 'export const bad = 1;\n', 'utf8');
    const unbornReconcile = await engine.reconcilePostDispatch({
      repoRoot: unbornRepo,
      snapshot: unbornSnap,
      lockedPaths: ['src/init.mjs'],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['docs/**'],
    });
    expect(unbornReconcile.ok).toBe(false);
    expect(unbornReconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(unbornReconcile.rolledBackPaths).toEqual(['src/disallowed.mjs', 'src/init.mjs']);
    expect(readFileSync(join(unbornRepo, 'src', 'init.mjs'), 'utf8')).toBe(originalInitContent);
    expect(existsSync(join(unbornRepo, 'src', 'disallowed.mjs'))).toBe(false);

    // Create a transient managed crash artifact while preserving src/init.mjs as pre-run WIP
    writeFileSync(join(unbornRepo, 'src', 'crash-temp.mjs'), 'export const scratch = true;\n', 'utf8');
    const unbornPlan = await recoverCrashNonDestructively({
      repoRoot: unbornRepo,
      runId: 'run-unborn',
      state: 'EXECUTING',
      activeUnitId: 'U-INIT',
      managedPaths: ['src/crash-temp.mjs'],
      preRunWipPaths: ['src/init.mjs'],
    });
    expect(unbornPlan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-unborn\//);
    expect(runGit(unbornRepo, ['rev-parse', '--verify', unbornPlan.crashRef!])).toMatch(/^[0-9a-f]{40}$/);
    // Unborn repo: no HEAD tree to restore from, so a managed *untracked* artifact is
    // removed and reported via W97-F09 deletedPaths (never silently dropped).
    expect(unbornPlan.restoredPaths).toEqual([]);
    expect(unbornPlan.deletedPaths).toEqual(['src/crash-temp.mjs']);
    expect(unbornPlan.preservedWipPaths).toContain('src/init.mjs');
    expect(existsSync(join(unbornRepo, 'src', 'crash-temp.mjs'))).toBe(false);
    expect(readFileSync(join(unbornRepo, 'src', 'init.mjs'), 'utf8')).toBe(originalInitContent);
    expect(() => runGit(unbornRepo, ['rev-parse', '--verify', 'HEAD'])).toThrow();

    const cliCheck = await runCli(['check'], { cwd: unbornRepo, dshHome });
    expect(cliCheck.exitCode).toBe(0);
    expect(cliCheck.stderr).toBe('');
    expect(cliCheck.stdout).toContain('BerryCode check (git): PASS');

    // --- Part B: Detached HEAD (git checkout --detach HEAD) ---
    const detachedRepo = join(root, 'detached-repo');
    const origApp = 'export const value = 42;\n';
    const origTest = 'import assert from "node:assert/strict";\nimport { value } from "../src/app.mjs";\nassert.equal(value, 42);\n';
    const { headSha } = initGitRepo(detachedRepo, {
      'src/app.mjs': origApp,
      'tests/app.test.mjs': origTest,
    });
    expect(headSha).toMatch(/^[0-9a-f]{40}$/);

    runGit(detachedRepo, ['checkout', '--detach', 'HEAD']);
    expect(() => runGit(detachedRepo, ['symbolic-ref', '-q', 'HEAD'])).toThrow();
    const detachedHeadBefore = runGit(detachedRepo, ['rev-parse', 'HEAD']);
    expect(detachedHeadBefore).toBe(headSha);

    const detachedCp = await verifyGitControlPlane(detachedRepo);
    expect(detachedCp.ok).toBe(true);
    if (detachedCp.ok) {
      expect(detachedCp.digest).toMatch(/^[0-9a-f]{64}$/);
    }

    // Locked test violation rollback on detached HEAD
    const detachedSnap = await engine.capturePreDispatchSnapshot(detachedRepo, ['tests/app.test.mjs']);
    writeFileSync(join(detachedRepo, 'tests', 'app.test.mjs'), 'assert.equal(1, 1); // tampered\n', 'utf8');
    const detachedReconcile = await engine.reconcilePostDispatch({
      repoRoot: detachedRepo,
      snapshot: detachedSnap,
      lockedPaths: ['tests/app.test.mjs'],
      forbiddenGlobs: [],
    });
    expect(detachedReconcile.ok).toBe(false);
    expect(detachedReconcile.violationCode).toBe('FIREWALL_BLOCKED');
    expect(detachedReconcile.rolledBackPaths).toEqual(['tests/app.test.mjs']);
    expect(readFileSync(join(detachedRepo, 'tests', 'app.test.mjs'), 'utf8')).toBe(origTest);

    // Non-destructive crash recovery snapshots refs/berrycode/crash/... without moving detached HEAD
    writeFileSync(join(detachedRepo, 'src', 'app.mjs'), 'export const value = -1;\n', 'utf8');
    writeFileSync(join(detachedRepo, 'notes-wip.txt'), 'keep me\n', 'utf8');
    const detachedPlan = await recoverCrashNonDestructively({
      repoRoot: detachedRepo,
      runId: 'run-detached',
      state: 'EXECUTING',
      activeUnitId: 'U-DET',
      managedPaths: ['src/app.mjs'],
      preRunWipPaths: ['notes-wip.txt'],
    });
    expect(detachedPlan.crashRef).toMatch(/^refs\/berrycode\/crash\/run-detached\//);
    expect(runGit(detachedRepo, ['rev-parse', '--verify', detachedPlan.crashRef!])).toMatch(/^[0-9a-f]{40}$/);
    expect(detachedPlan.restoredPaths).toEqual(['src/app.mjs']);
    expect(detachedPlan.preservedWipPaths).toContain('notes-wip.txt');
    expect(readFileSync(join(detachedRepo, 'src', 'app.mjs'), 'utf8')).toBe(origApp);
    expect(readFileSync(join(detachedRepo, 'notes-wip.txt'), 'utf8')).toBe('keep me\n');

    // Detached HEAD must remain untouched on the exact original commit OID
    expect(readFileSync(join(detachedRepo, '.git', 'HEAD'), 'utf8').trim()).toBe(detachedHeadBefore);
    expect(runGit(detachedRepo, ['rev-parse', 'HEAD'])).toBe(detachedHeadBefore);
  });

  it('3. Concurrent multi-repo isolation under one shared $DSH_HOME', async () => {
    const root = makeTempRoot('berry-multi-repo-');
    const dshHome = join(root, 'shared-dsh-home');
    mkdirSync(dshHome, { recursive: true });

    const repoAlpha = join(root, 'repo-alpha');
    const repoBeta = join(root, 'repo-beta');

    initGitRepo(repoAlpha, {
      'src/alpha.mjs': 'export const alpha = () => "alpha-ok";\n',
      'tests/alpha.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { alpha } from "../src/alpha.mjs";\ntest("alpha returns alpha-ok", () => { assert.equal(alpha(), "alpha-ok"); });\n',
    });
    initGitRepo(repoBeta, {
      'src/beta.mjs': 'export const beta = () => "beta-ok";\n',
      'tests/beta.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { beta } from "../src/beta.mjs";\ntest("beta returns beta-ok", () => { assert.equal(beta(), "beta-ok"); });\n',
    });

    const host = createMockHost();
    installAttestedWorkflowMock(host, { evidenceRef: 'src/alpha.mjs:1', evidenceSymbol: 'alpha-ok' });
    const service = applyHost(host.ctx, { dshHome });

    const agentAlpha: DshAgent = { id: 'agent-alpha', sessionId: 'sess-alpha', workspaceRoot: repoAlpha, cwd: repoAlpha };
    const agentBeta: DshAgent = { id: 'agent-beta', sessionId: 'sess-beta', workspaceRoot: repoBeta, cwd: repoBeta };
    const ctxAlpha: ExecContext = { sessionId: 'sess-alpha', workspaceRoot: repoAlpha, agent: agentAlpha };
    const ctxBeta: ExecContext = { sessionId: 'sess-beta', workspaceRoot: repoBeta, agent: agentBeta };

    // Start Session A (T3 UltraCode on repo-alpha) and Session B (T2 Deep-Track on repo-beta) concurrently
    const [startAlphaOut, startBetaOut] = await Promise.all([
      host.runCommand('ultracode', 'Deliver alpha service', ctxAlpha),
      host.runCommand('berry', 'Deliver beta utility', ctxBeta),
    ]);
    expect(startAlphaOut).toContain('Started T3 run');
    expect(startBetaOut).toContain('Started T2 run');

    const summaryAlpha0 = service.getActiveRunSummary('sess-alpha');
    const summaryBeta0 = service.getActiveRunSummary('sess-beta');
    expect(summaryAlpha0).not.toBeNull();
    expect(summaryBeta0).not.toBeNull();
    expect(summaryAlpha0!.tier).toBe(3);
    expect(summaryBeta0!.tier).toBe(2);
    expect(summaryAlpha0!.runId).not.toBe(summaryBeta0!.runId);

    // Distinct 16-char SHA-256 external DB paths under $DSH_HOME/berrycode/repos/
    const alphaExt = resolveExternalDbPath(join(repoAlpha, '.git'), dshHome);
    const betaExt = resolveExternalDbPath(join(repoBeta, '.git'), dshHome);
    expect(alphaExt.repoHash).toMatch(/^[0-9a-f]{16}$/);
    expect(betaExt.repoHash).toMatch(/^[0-9a-f]{16}$/);
    expect(alphaExt.repoHash).not.toBe(betaExt.repoHash);
    expect(alphaExt.dbPath).not.toBe(betaExt.dbPath);
    expect(existsSync(alphaExt.dbPath)).toBe(true);
    expect(existsSync(betaExt.dbPath)).toBe(true);
    const repoDirs = readdirSync(join(dshHome, 'berrycode', 'repos')).sort();
    expect(repoDirs).toEqual([alphaExt.repoHash, betaExt.repoHash].sort());

    // Distinct latched tool sets (3 for T3 vs 2 for T2)
    const toolsAlpha = host.visibleToolsFor(agentAlpha).sort();
    const toolsBeta = host.visibleToolsFor(agentBeta).sort();
    expect(toolsAlpha).toEqual(['berry_plan', 'berry_recall', 'berry_step']);
    expect(toolsAlpha).toHaveLength(3);
    expect(toolsBeta).toEqual(['berry_plan', 'berry_step']);
    expect(toolsBeta).toHaveLength(2);

    // Distinct capsules under the same host process
    const capsuleAlpha0 = host.renderCapsule(agentAlpha);
    const capsuleBeta0 = host.renderCapsule(agentBeta);
    expect(capsuleAlpha0.length).toBeGreaterThan(0);
    expect(capsuleBeta0.length).toBeGreaterThan(0);
    expect(capsuleAlpha0).toContain('T3');
    expect(capsuleBeta0).toContain('T2');
    expect(capsuleAlpha0).not.toBe(capsuleBeta0);

    // Advance Session A (T3) and Session B (T2) concurrently with zero cross-repo lock conflicts
    const preflightA = parseToolJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, ctxAlpha));
    expect(preflightA.ok).toBe(true);
    const clarifyA = parseToolJson(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, ctxAlpha));
    expect(clarifyA).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    expect(parseToolJson(await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture specifies that beta returns beta-ok'], blockingQuestions: [],
    }, ctxBeta))).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    const [lockA, lockB] = await Promise.all([
      host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-A1', kind: 'REQ', statement: 'Alpha returns alpha-ok' }],
          units: [{ unitId: 'U-A1', title: 'Alpha unit', reqIds: ['REQ-A1'], allowedWriteGlobs: ['src/alpha.mjs'] }],
          oracles: [{ oracleId: 'O-A1', reqIds: ['REQ-A1'], kind: 'unit', argv: ['node', '--test', 'tests/alpha.test.mjs'], lockedTestPaths: ['tests/alpha.test.mjs'] }],
        },
        ctxAlpha,
      ),
      host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-B1', kind: 'REQ', statement: 'Beta returns beta-ok' }],
          units: [{ unitId: 'U-B1', title: 'Beta unit', reqIds: ['REQ-B1'], allowedWriteGlobs: ['src/beta.mjs'] }],
          oracles: [{ oracleId: 'O-B1', reqIds: ['REQ-B1'], kind: 'unit', argv: ['node', '--test', 'tests/beta.test.mjs'], lockedTestPaths: ['tests/beta.test.mjs'] }],
        },
        ctxBeta,
      ),
    ]);
    expect(parseToolJson(lockA).ok).toBe(true);
    expect(parseToolJson(lockB).ok).toBe(true);

    const [claimA, claimB] = await Promise.all([
      host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-A1' }, ctxAlpha),
      host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-B1' }, ctxBeta),
    ]);
    expect(parseToolJson(claimA).ok).toBe(true);
    expect(parseToolJson(claimB).ok).toBe(true);

    // Distinct active-unit capsules while both are concurrently executing
    const capsuleAlphaExec = host.renderCapsule(agentAlpha);
    const capsuleBetaExec = host.renderCapsule(agentBeta);
    expect(capsuleAlphaExec).toContain('U-A1');
    expect(capsuleBetaExec).toContain('U-B1');
    expect(capsuleAlphaExec).not.toBe(capsuleBetaExec);

    // Submit Beta unit and close repo-beta; keep repo-alpha active in EXECUTING
    const submitB = parseToolJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U-B1' }, ctxBeta));
    expect(submitB.ok).toBe(true);
    expect(submitB.unitStatus).toBe('done');

    // Verify independent event hash chains before closing
    const retained = acquireRetainedState(pluginName).state;
    const storeAlpha = retained.stores.get(repoAlpha);
    const storeBeta = retained.stores.get(repoBeta);
    expect(storeAlpha).toBeDefined();
    expect(storeBeta).toBeDefined();
    expect(storeAlpha!.dbPath).toBe(alphaExt.dbPath);
    expect(storeBeta!.dbPath).toBe(betaExt.dbPath);

    const eventsAlphaBefore = storeAlpha!.listEvents(summaryAlpha0!.runId);
    const eventsBetaBefore = storeBeta!.listEvents(summaryBeta0!.runId);
    expect(eventsAlphaBefore.length).toBeGreaterThanOrEqual(4);
    expect(eventsBetaBefore.length).toBeGreaterThanOrEqual(4);
    expect(storeAlpha!.listEvents(summaryBeta0!.runId)).toHaveLength(0);
    expect(storeBeta!.listEvents(summaryAlpha0!.runId)).toHaveLength(0);

    const chainAlphaBefore = verifyEventHashChain(eventsAlphaBefore);
    const chainBetaBefore = verifyEventHashChain(eventsBetaBefore);
    expect(chainAlphaBefore.ok).toBe(true);
    expect(chainBetaBefore.ok).toBe(true);
    if (chainAlphaBefore.ok && chainBetaBefore.ok) {
      expect(chainAlphaBefore.headHash).not.toBe(chainBetaBefore.headHash);
    }

    // Close repo-beta (T2)
    const closeB = parseToolJson(
      await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'Beta delivered cleanly' }, ctxBeta),
    );
    expect(closeB.ok).toBe(true);
    expect(closeB.state).toBe('IDLE');
    expect(closeB.outcome).toBe('completed');

    // Confirm repo-beta is closed while repo-alpha remains active and completely unaffected
    expect(service.getActiveRunSummary('sess-beta')).toBeNull();
    expect(host.visibleToolsFor(agentBeta)).toEqual(['berry_plan']);
    expect(host.renderCapsule(agentBeta)).toBe('');

    const summaryAlphaAfter = service.getActiveRunSummary('sess-alpha');
    expect(summaryAlphaAfter).not.toBeNull();
    expect(summaryAlphaAfter!.runId).toBe(summaryAlpha0!.runId);
    expect(summaryAlphaAfter!.tier).toBe(3);
    expect(summaryAlphaAfter!.state).toBe('EXECUTING');
    expect(summaryAlphaAfter!.activeUnitId).toBe('U-A1');
    expect(host.visibleToolsFor(agentAlpha).sort()).toEqual(['berry_plan', 'berry_recall', 'berry_step']);
    expect(host.renderCapsule(agentAlpha)).toContain('T3');
    expect(host.renderCapsule(agentAlpha)).toContain('U-A1');

    // Session A can continue operating normally after Session B closed
    const recallA = parseToolJson(
      await host.callBerryTool('berry_recall', { action: 'search', query: 'alpha' }, ctxAlpha),
    );
    expect(recallA.ok).toBe(true);
    const submitA = parseToolJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U-A1' }, ctxAlpha));
    expect(submitA.ok).toBe(true);

    // Final event hash chains remain independently valid on both repos
    expect(verifyEventHashChain(storeAlpha!.listEvents(summaryAlpha0!.runId)).ok).toBe(true);
    expect(verifyEventHashChain(storeBeta!.listEvents(summaryBeta0!.runId)).ok).toBe(true);
  });

  it('4. Full negative input & error-code matrix across berry_plan, berry_step, and berry_recall', async () => {
    const root = makeTempRoot('berry-neg-matrix-');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(dshHome, { recursive: true });

    const repoT3 = join(root, 'repo-t3');
    const repoT2 = join(root, 'repo-t2');
    const files = {
      'src/app.mjs': 'export const compute = (x) => x * 2;\n',
      'tests/app.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { compute } from "../src/app.mjs";\ntest("compute doubles input", () => { assert.equal(compute(3), 6); });\n',
    };
    initGitRepo(repoT3, files);
    initGitRepo(repoT2, files);

    const host = createMockHost();
    installAttestedWorkflowMock(host, { evidenceRef: 'src/app.mjs:1', evidenceSymbol: 'compute', verdict: 'REFINE_NEXT_SLICE' });
    applyHost(host.ctx, { dshHome });

    const ctxUnbound: ExecContext = { sessionId: 'sess-unbound', workspaceRoot: repoT3 };
    const agentT3: DshAgent = { id: 'agent-t3', sessionId: 'sess-t3', workspaceRoot: repoT3, cwd: repoT3 };
    const agentT2: DshAgent = { id: 'agent-t2', sessionId: 'sess-t2', workspaceRoot: repoT2, cwd: repoT2 };
    const ctxT3: ExecContext = { sessionId: 'sess-t3', workspaceRoot: repoT3, agent: agentT3 };
    const ctxT2: ExecContext = { sessionId: 'sess-t2', workspaceRoot: repoT2, agent: agentT2 };

    // A. Unbound session calls across all 3 tools -> structured GUARD_BLOCKED
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'lock_plan' }, ctxUnbound), 'GUARD_BLOCKED', /No active BerryCode run/i);
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-1' }, ctxUnbound), 'GUARD_BLOCKED', /No active BerryCode run/i);
    assertStructuredError(await host.callBerryTool('berry_recall', { action: 'search', query: 'x' }, ctxUnbound), 'GUARD_BLOCKED', /No active BerryCode run/i);

    // Boot T3 and T2 sessions (both start in SCOPING)
    expect(await host.runCommand('ultracode', 'Negative matrix T3 run', ctxT3)).toContain('Started T3 run');
    expect(await host.runCommand('berry', 'Negative matrix T2 run', ctxT2)).toContain('Started T2 run');

    // B. Unknown actions & missing action across all 3 tools
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'does_not_exist' }, ctxT3), 'GUARD_BLOCKED', /Unknown berry_plan action/);
    assertStructuredError(await host.callBerryTool('berry_plan', {}, ctxT3), 'GUARD_BLOCKED', /Unknown berry_plan action/);
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'does_not_exist' }, ctxT3), 'GUARD_BLOCKED', /Unknown berry_step action/);
    assertStructuredError(await host.callBerryTool('berry_step', {}, ctxT3), 'GUARD_BLOCKED', /Unknown berry_step action/);
    assertStructuredError(await host.callBerryTool('berry_recall', { action: 'does_not_exist' }, ctxT3), 'GUARD_BLOCKED', /Unknown berry_recall action/);
    assertStructuredError(await host.callBerryTool('berry_recall', {}, ctxT3), 'GUARD_BLOCKED', /Unknown berry_recall action/);

    // C. Missing required fields across berry_plan, berry_step, berry_recall
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'refine_sketch' }, ctxT3), 'GUARD_BLOCKED', /not found/i);
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, ctxT3), 'GUARD_BLOCKED', /preflight must complete/i);
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'amend', newObjective: 'Unauthorized' }, ctxT3), 'GUARD_BLOCKED', /amend/i);
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'claim_unit' }, ctxT3), 'GUARD_BLOCKED', /unavailable to claim/i);
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'submit_unit' }, ctxT3), 'GUARD_BLOCKED', /not found/i);
    assertStructuredError(
      await host.callBerryTool('berry_step', { action: 'record_ruling', scopePath: 'src/app.mjs' }, ctxT3),
      'GUARD_BLOCKED',
      /requires scopePath, title, and summary/i,
    );
    assertStructuredError(
      await host.callBerryTool('berry_recall', { action: 'record_debt', scopePath: 'src/app.mjs', title: 'Incomplete debt' }, ctxT3),
      'GUARD_BLOCKED',
      /requires scopePath, title, summary, ceiling, and upgradePlan/i,
    );
    assertStructuredError(await host.callBerryTool('berry_recall', { action: 'retire_debt' }, ctxT3), 'GUARD_BLOCKED', /requires noteId/i);
    assertStructuredError(
      await host.callBerryTool('berry_recall', { action: 'retire_debt', noteId: 'debt-missing' }, ctxT3),
      'GUARD_BLOCKED',
      /not found/i,
    );

    // D. T2 calling berry_recall (all actions) & T2 preflight missing local evidence -> GUARD_BLOCKED
    assertStructuredError(await host.callBerryTool('berry_recall', { action: 'search', query: 'debt' }, ctxT2), 'GUARD_BLOCKED', /only available for T3/i);
    assertStructuredError(
      await host.callBerryTool(
        'berry_recall',
        { action: 'record_debt', scopePath: 'src/app.mjs', title: 't', summary: 's', ceiling: 'c', upgradePlan: 'p' },
        ctxT2,
      ),
      'GUARD_BLOCKED',
      /only available for T3/i,
    );
    assertStructuredError(await host.callBerryTool('berry_recall', { action: 'retire_debt', noteId: 'debt-1' }, ctxT2), 'GUARD_BLOCKED', /only available for T3/i);
    assertStructuredError(await host.callBerryTool('berry_plan', { action: 'preflight', blockingQuestions: [] }, ctxT2), 'GUARD_BLOCKED', /brief evidence references/i);

    // E. Wrong-state calls in SCOPING: claim_unit in SCOPING, close in SCOPING
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-1' }, ctxT3), 'GUARD_BLOCKED', /unavailable to claim/i);
    assertStructuredError(await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'too early' }, ctxT3), 'INVALID_TRANSITION');

    expect(parseToolJson(await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture provides the app and oracle contract for the error matrix'], blockingQuestions: [],
    }, ctxT2))).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // F. Empty requirements on lock_plan -> NO_ACTIVE_REQUIREMENTS (both T2 and T3 after clarification)
    const emptyPlanT2 = assertStructuredError(
      await host.callBerryTool('berry_plan', { action: 'lock_plan', reqs: [], units: [], oracles: [] }, ctxT2),
      'GUARD_BLOCKED',
      /NO_ACTIVE_REQUIREMENTS/,
    );
    expect(Array.isArray(emptyPlanT2.gaps)).toBe(true);
    expect((emptyPlanT2.gaps as Array<{ code: string }>).some((g) => g.code === 'NO_ACTIVE_REQUIREMENTS')).toBe(true);

    const omittedPlanT2 = assertStructuredError(
      await host.callBerryTool('berry_plan', { action: 'lock_plan' }, ctxT2),
      'GUARD_BLOCKED',
      /NO_ACTIVE_REQUIREMENTS/,
    );
    expect((omittedPlanT2.gaps as Array<{ code: string }>).some((g) => g.code === 'NO_ACTIVE_REQUIREMENTS')).toBe(true);

    // Malformed oracle / forbidden requirement status in lock_plan -> caught cleanly with zero uncaught exceptions
    assertStructuredError(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Compute double' }],
          units: [{ unitId: 'U-1', title: 'Unit 1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.mjs'] }],
          oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', 'tests/app.test.mjs'], lockedTestPaths: [] }],
        },
        ctxT2,
      ),
      'GUARD_BLOCKED',
      /requires non-empty lockedTestPaths/i,
    );
    assertStructuredError(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-1', kind: 'REQ', status: 'superseded', statement: 'Sneaky status' }],
          units: [],
          oracles: [],
        },
        ctxT2,
      ),
      'GUARD_BLOCKED',
      /forbidden in lock_plan/i,
    );

    // Complete T3 preflight + clarification, then verify NO_ACTIVE_REQUIREMENTS on T3 too
    expect(parseToolJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, ctxT3)).ok).toBe(true);
    expect(parseToolJson(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, ctxT3)))
      .toMatchObject({ ok: true, clarification: { status: 'closed' } });
    const emptyPlanT3 = assertStructuredError(
      await host.callBerryTool('berry_plan', { action: 'lock_plan', reqs: [], units: [], oracles: [] }, ctxT3),
      'GUARD_BLOCKED',
      /NO_ACTIVE_REQUIREMENTS/,
    );
    expect((emptyPlanT3.gaps as Array<{ code: string }>).some((g) => g.code === 'NO_ACTIVE_REQUIREMENTS')).toBe(true);

    // Lock a valid 2-slice plan (S-1 + U-1 concrete, S-2 sketch) to transition T3 into EXECUTING
    const lockT3 = parseToolJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Double input values' }],
          units: [
            { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Slice 1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
            { unitId: 'U-1', parentId: 'S-1', kind: 'task', seq: 1, isSketch: false, title: 'Task 1', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.mjs'] },
            { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Slice 2 sketch', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] },
          ],
          oracles: [
            { oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] },
          ],
        },
        ctxT3,
      ),
    );
    expect(lockT3.ok).toBe(true);
    expect(lockT3.state).toBe('EXECUTING');

    // G. Wrong-state calls in EXECUTING: refine_sketch in EXECUTING, lock_plan in EXECUTING, close in EXECUTING, unclaimed submit_unit
    assertStructuredError(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: 'S-2',
          tasks: [{ unitId: 'U-2', title: 'Task 2', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/**'] }],
        },
        ctxT3,
      ),
      'GUARD_BLOCKED',
      /refine_sketch requires SCOPING state \(current: EXECUTING\)/,
    );
    assertStructuredError(
      await host.callBerryTool('berry_plan', { action: 'lock_plan', reqs: [], units: [], oracles: [] }, ctxT3),
      'GUARD_BLOCKED',
      /Only the active root session can clarify and lock a SCOPING run/,
    );
    assertStructuredError(
      await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'closing while executing' }, ctxT3),
      'INVALID_TRANSITION',
    );
    assertStructuredError(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U-1' }, ctxT3),
      'GUARD_BLOCKED',
      /active_unit_id/,
    );

    // H. Transition back to SCOPING via slice_closeout -> REFINE_NEXT_SLICE, then test duplicate unitId & empty tasks on refine_sketch
    expect(parseToolJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'U-1' }, ctxT3)).ok).toBe(true);
    expect(parseToolJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'U-1' }, ctxT3)).ok).toBe(true);
    const assessSlice = parseToolJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, ctxT3),
    );
    expect(assessSlice.ok).toBe(true);
    expect(assessSlice.verdict).toBe('REFINE_NEXT_SLICE');
    expect(assessSlice.state).toBe('SCOPING');

    assertStructuredError(
      await host.callBerryTool('berry_plan', { action: 'refine_sketch', sliceId: 'S-2', tasks: [] }, ctxT3),
      'GUARD_BLOCKED',
      /requires non-empty tasks/i,
    );
    assertStructuredError(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: 'S-2',
          tasks: [{ unitId: 'U-1', title: 'Duplicate existing unit', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.mjs'] }],
        },
        ctxT3,
      ),
      'GUARD_BLOCKED',
      /cannot overwrite existing unit U-1/i,
    );
    assertStructuredError(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: 'S-2',
          tasks: [{ unitId: 'U-2', title: 'Valid new unit', reqIds: ['REQ-1'], allowedWriteGlobs: ['src/app.mjs'] }],
          oracles: [{ oracleId: 'O-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/app.test.mjs'], lockedTestPaths: ['tests/app.test.mjs'] }],
        },
        ctxT3,
      ),
      'GUARD_BLOCKED',
      /cannot overwrite existing oracle O-1/i,
    );
  }, Math.round(harnessBudget(30_000)));
});
