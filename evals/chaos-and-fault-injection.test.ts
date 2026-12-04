import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { randomBytes } from 'node:crypto';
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
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeModelForTask, verifyEventHashChain } from '../packages/core/src/index.js';
import { runCli } from '../packages/cli/src/bin.js';
import {
  acquireRetainedState,
  apply as applyHost,
  BerrycodeRuntimeState,
  detectAvailableModelFamilies,
  emitProjectionUpdate,
  ensureRunGoalDriver,
  HMR_RETAINER_SYMBOL,
  isHostAttestedWorkflowId,
  name as pluginName,
  probeSpillStore,
  readContextPressure,
  runHostAssessmentWorkflow,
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
  ControlPlaneTamperedError,
  readTailRedacted,
  resolveExternalDbPath,
  RING_LOG_HEAD_BYTES,
  RING_LOG_TAIL_BYTES,
  SqliteStateStore,
  verifyGitControlPlane,
  writeRingLog,
} from '../packages/engines/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (
  exec: DshToolExecution,
  next: () => Promise<DshToolResult>,
) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface MockHost {
  readonly ctx: DshContext;
  readonly registeredToolNames: () => string[];
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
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
const openStores: SqliteStateStore[] = [];
const openRawDbs: DatabaseSync[] = [];

function resetRetainedPluginBucket(): void {
  const retainerMap = (globalThis as Record<symbol, Map<string, HmrRetainedBucket> | undefined>)[HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(pluginName);
  if (bucket) {
    bucket.state.disposeAllStores();
    retainerMap?.delete(pluginName);
  }
}

function makeTempRoot(prefix = 'berry-chaos-'): string {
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
  initialFiles: Record<string, string>,
): { readonly repoRoot: string; readonly headSha: string } {
  mkdirSync(repoRoot, { recursive: true });
  runGit(repoRoot, ['init', '-b', 'main']);
  runGit(repoRoot, ['config', 'user.name', 'Berry Chaos Runner']);
  runGit(repoRoot, ['config', 'user.email', 'chaos@berrycode.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(repoRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }

  runGit(repoRoot, ['add', '-A']);
  runGit(repoRoot, ['commit', '-m', 'chore: initial chaos fixture']);
  return { repoRoot, headSha: runGit(repoRoot, ['rev-parse', 'HEAD']) };
}

function parseToolPayload(res: DshToolResult): Record<string, unknown> {
  return JSON.parse(String(res.content ?? '{}')) as Record<string, unknown>;
}

function createFullMockHost(): MockHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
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
    registeredToolNames: () => [...registeredTools.keys()].sort(),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    runCommand: async (commandName, args, execCtx) => {
      const def = registeredCommands.get(commandName);
      if (!def) throw new Error(`Command not registered: ${commandName}`);
      const out = await def.execute(
        {
          sessionId: execCtx.sessionId,
          workspaceRoot: execCtx.workspaceRoot,
          args,
          ...(execCtx.agent ? { agent: execCtx.agent } : {}),
        },
        args,
      );
      return String(out ?? '');
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const def = registeredTools.get(toolName);
      if (!def) throw new Error(`Tool not registered: ${toolName}`);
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
      for (const fn of effectCleanups.splice(0).reverse()) fn();
    },
  };

  activeHosts.push(host);
  return host;
}

function createMinimalLeanContext(extraServices: Record<string, unknown> = {}): {
  readonly ctx: DshContext;
  readonly registeredTools: Map<string, DshToolDefinition>;
  readonly emit: (event: string, ...args: unknown[]) => void;
  readonly dispose: () => void;
} {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const effectCleanups: Array<() => void> = [];

  const agents = {
    get: () => undefined,
    list: () => [],
    bySession: () => undefined,
  };
  const tools = {
    register: (def: DshToolDefinition) => {
      registeredTools.set(def.name, def);
      return () => {
        registeredTools.delete(def.name);
      };
    },
    guard: () => () => {},
    get: (toolName: string) => registeredTools.get(toolName),
  };

  const services: Record<string, unknown> = {
    agents,
    tools,
    ...extraServices,
  };

  const ctx = {
    agents,
    tools,
    ...extraServices,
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

  return {
    ctx,
    registeredTools,
    emit: (event, ...args) => {
      for (const listener of [...(eventListeners.get(event) ?? [])]) {
        listener(...args);
      }
    },
    dispose: () => {
      for (const fn of effectCleanups.splice(0).reverse()) fn();
    },
  };
}

afterEach(() => {
  while (activeHosts.length > 0) {
    activeHosts.pop()?.dispose();
  }
  while (openStores.length > 0) {
    try {
      openStores.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  while (openRawDbs.length > 0) {
    try {
      openRawDbs.pop()?.close();
    } catch {
      /* already closed */
    }
  }
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Chaos & Fault-Injection E2E Scenarios', () => {
  it('Chaos 1: corrupt/truncated state.db and missing .git fail closed with CONTROL_PLANE_TAMPERED / { ok: false } and zero uncaught crashes', async () => {
    const root = makeTempRoot('berry-chaos-1-');
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    const { headSha } = initGitRepo(repoRoot, {
      'src/app.ts': 'export const ok = true;\n',
    });

    // Seed a valid external SQLite state DB first so we know its exact resolved path
    const gitCommonDir = join(repoRoot, '.git');
    const { dbPath } = resolveExternalDbPath(gitCommonDir, dshHome);
    const seedStore = SqliteStateStore.open({ gitCommonDir, dshHome });
    seedStore.createRun({
      runId: 'run-chaos-1',
      workspaceRoot: repoRoot,
      ownerSessionId: 'sess-chaos-1',
      ownerPid: process.pid,
      leaseMs: 60_000,
      tier: 2,
      originalObjective: 'Baseline before corruption',
      baseCommitSha: headSha,
    });
    seedStore.upsertLedgerNote(repoRoot, {
      noteId: 'debt-chaos-1',
      kind: 'debt',
      scopePath: 'src/app.ts',
      title: 'Seed debt',
      summary: 'Temporary debt before corruption',
      ceiling: '1 sprint',
      dueAt: null,
      maxFileLoc: null,
      upgradePlan: 'Refactor',
      status: 'active',
    });
    seedStore.close();

    // Baseline healthy check
    expect((await verifyGitControlPlane(repoRoot)).ok).toBe(true);
    expect((await runCli(['status'], { cwd: repoRoot, dshHome })).exitCode).toBe(0);

    // 1A. 0-byte truncated state.db -> status / debt / export all fail closed with CONTROL_PLANE_TAMPERED
    for (const suffix of ['', '-wal', '-shm']) {
      if (suffix && existsSync(`${dbPath}${suffix}`)) rmSync(`${dbPath}${suffix}`, { force: true });
    }
    writeFileSync(dbPath, Buffer.alloc(0));
    expect(statSync(dbPath).size).toBe(0);

    for (const cmd of [['status'], ['debt'], ['export']] as const) {
      const res = await runCli(cmd, { cwd: repoRoot, dshHome });
      expect(res.exitCode, `truncated state.db: ${cmd.join(' ')}`).toBe(1);
      expect(res.stderr).toContain('CONTROL_PLANE_TAMPERED');
    }

    // 1B. Random non-SQLite garbage state.db -> status / debt / export all fail closed with CONTROL_PLANE_TAMPERED
    const garbage = Buffer.concat([Buffer.from('NOT_SQLITE_GARBAGE_HEADER_'), randomBytes(4096)]);
    writeFileSync(dbPath, garbage);

    for (const cmd of [['status'], ['debt'], ['export']] as const) {
      const res = await runCli(cmd, { cwd: repoRoot, dshHome });
      expect(res.exitCode, `garbage state.db: ${cmd.join(' ')}`).toBe(1);
      expect(res.stderr).toContain('CONTROL_PLANE_TAMPERED');
    }

    // 1C. Missing .git directory -> verifyGitControlPlane returns { ok: false } and CLI fails closed with zero uncaught crashes
    const noGitDir = join(root, 'missing-git-workspace');
    mkdirSync(noGitDir, { recursive: true });
    writeFileSync(join(noGitDir, 'index.ts'), 'export const x = 1;\n', 'utf8');

    const missingGitCheck = await verifyGitControlPlane(noGitDir);
    expect(missingGitCheck.ok).toBe(false);
    if (!missingGitCheck.ok) {
      expect(missingGitCheck.detail).toMatch(/Missing \.git/i);
    }

    // Corrupt .git pointer file also fails closed with { ok: false }
    const brokenPointerDir = join(root, 'broken-git-pointer');
    mkdirSync(brokenPointerDir, { recursive: true });
    writeFileSync(join(brokenPointerDir, '.git'), 'gitdir: ./does-not-exist\n', 'utf8');
    const pointerCheck = await verifyGitControlPlane(brokenPointerDir);
    expect(pointerCheck.ok).toBe(false);

    // Clean non-git dir: status/debt handle absent DB gracefully, export & rollback fail closed cleanly
    const noGitStatus = await runCli(['status'], { cwd: noGitDir, dshHome });
    expect(noGitStatus.exitCode).toBe(0);
    expect(noGitStatus.stdout).toContain('IDLE');
    const noGitDebt = await runCli(['debt'], { cwd: noGitDir, dshHome });
    expect(noGitDebt.exitCode).toBe(0);
    expect(noGitDebt.stdout).toContain('No active debt ledger');
    const noGitExport = await runCli(['export'], { cwd: noGitDir, dshHome });
    expect(noGitExport.exitCode).toBe(1);
    expect(noGitExport.stderr).toContain('No BerryCode state DB found');
    const noGitRollback = await runCli(['rollback'], { cwd: noGitDir, dshHome });
    expect(noGitRollback.exitCode).toBe(1);
    expect(noGitRollback.stderr).toContain('Rollback requires a git repository');

    // Missing .git directory paired with corrupt external state.db -> all 3 CLI commands fail closed with CONTROL_PLANE_TAMPERED
    const { dbPath: noGitDbPath } = resolveExternalDbPath(noGitDir, dshHome);
    mkdirSync(dirname(noGitDbPath), { recursive: true });
    writeFileSync(noGitDbPath, Buffer.concat([Buffer.from('CORRUPT_NOGIT_DB_'), randomBytes(1024)]));

    for (const cmd of [['status'], ['debt'], ['export']] as const) {
      const res = await runCli(cmd, { cwd: noGitDir, dshHome });
      expect(res.exitCode, `missing .git + corrupt state.db: ${cmd.join(' ')}`).toBe(1);
      expect(res.stderr).toContain('CONTROL_PLANE_TAMPERED');
    }
  });

  it('Chaos 2: 100 rapid SQLite WAL runInShortTx mutations interleaved with concurrent read-only queries + external 1-row tamper detection', async () => {
    const root = makeTempRoot('berry-chaos-2-');
    const dbPath = join(root, 'state.db');
    const store = SqliteStateStore.open({ dbPath });
    openStores.push(store);

    const runId = 'run-wal-100tx';
    store.createRun({
      runId,
      workspaceRoot: root,
      ownerSessionId: 'sess-wal-1',
      ownerPid: process.pid,
      leaseMs: 120_000,
      tier: 3,
      originalObjective: 'Stress WAL short transactions and hash chain',
      baseCommitSha: 'a'.repeat(40),
    });

    const readerA = new DatabaseSync(dbPath, { readOnly: true });
    const readerB = new DatabaseSync(dbPath, { readOnly: true });
    openRawDbs.push(readerA, readerB);
    readerA.exec('PRAGMA busy_timeout = 5000;');
    readerB.exec('PRAGMA busy_timeout = 5000;');

    const journalMode = (readerA.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)
      ?.journal_mode;
    expect(journalMode?.toLowerCase()).toBe('wal');

    const readEpochA = readerA.prepare('SELECT workspace_tree_epoch FROM runs WHERE run_id = ?');
    const readCountA = readerA.prepare('SELECT COUNT(*) AS cnt FROM events WHERE run_id = ?');
    const readHeadB = readerB.prepare(
      'SELECT seq, event_hash FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1',
    );

    let busyErrors = 0;
    let maxObservedEpochA = 0;
    let concurrentReadsB = 0;
    let writerDone = false;

    const recordBusyIfAny = (err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      if (/SQLITE_BUSY|database is locked/i.test(msg)) busyErrors += 1;
      throw err;
    };

    const writerTask = async (): Promise<void> => {
      for (let i = 1; i <= 100; i += 1) {
        try {
          const bumpedEpoch = store.runInShortTx((tx) => {
            const epoch = tx.bumpWorkspaceEpoch(runId);
            tx.appendEvent(runId, 'checkpoint', JSON.stringify({ step: i, epoch }));
            return epoch;
          });
          expect(bumpedEpoch).toBe(i);

          // Immediate interleaved read-only queries on readerA
          const epochRow = readEpochA.get(runId) as { workspace_tree_epoch?: number } | undefined;
          const countRow = readCountA.get(runId) as { cnt?: number } | undefined;
          const observedEpoch = Number(epochRow?.workspace_tree_epoch ?? -1);
          expect(observedEpoch).toBeGreaterThanOrEqual(maxObservedEpochA);
          expect(observedEpoch).toBe(i);
          expect(Number(countRow?.cnt ?? -1)).toBe(i);
          maxObservedEpochA = observedEpoch;
        } catch (err) {
          recordBusyIfAny(err);
        }
        if (i % 5 === 0) {
          await new Promise<void>((resolveTick) => setImmediate(resolveTick));
        }
      }
      writerDone = true;
    };

    const concurrentReaderTask = async (): Promise<void> => {
      while (!writerDone) {
        try {
          const head = readHeadB.get(runId) as { seq?: number; event_hash?: string } | undefined;
          if (head?.seq !== undefined) {
            expect(typeof head.event_hash).toBe('string');
          }
          concurrentReadsB += 1;
        } catch (err) {
          recordBusyIfAny(err);
        }
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      }
    };

    await Promise.all([writerTask(), concurrentReaderTask()]);

    expect(busyErrors).toBe(0);
    expect(concurrentReadsB).toBeGreaterThan(0);

    const finalRun = store.runInShortTx((tx) => tx.getRun(runId));
    expect(finalRun?.workspaceTreeEpoch).toBe(100);

    const events = store.listEvents(runId);
    expect(events).toHaveLength(100);

    const chainCheck = verifyEventHashChain(events);
    expect(chainCheck.ok).toBe(true);
    if (chainCheck.ok) {
      expect(chainCheck.headHash).toBe(events[99]?.eventHash);
    }

    expect(store.assertIntegritySentinel()).toEqual({ ok: true });

    // Inject a 1-row external DatabaseSync mutation outside SqliteStateStore
    const externalTamperDb = new DatabaseSync(dbPath);
    openRawDbs.push(externalTamperDb);
    const tamperChanges = externalTamperDb
      .prepare("UPDATE runs SET current_objective = 'EXTERNAL_TAMPER_MUTATION' WHERE run_id = ?")
      .run(runId).changes;
    expect(Number(tamperChanges)).toBe(1);
    externalTamperDb.close();

    // Immediate CONTROL_PLANE_TAMPERED detection on both sentinel probe and next transaction
    const sentinelAfterTamper = store.assertIntegritySentinel();
    expect(sentinelAfterTamper.ok).toBe(false);
    if (!sentinelAfterTamper.ok) {
      expect(sentinelAfterTamper.code).toBe('CONTROL_PLANE_TAMPERED');
      expect(sentinelAfterTamper.detail).toContain('data_version');
      expect(sentinelAfterTamper.detail).toContain('criticalTableSha256 mismatch');
    }

    let caughtTxErr: unknown;
    try {
      store.runInShortTx((tx) => tx.bumpWorkspaceEpoch(runId));
    } catch (err) {
      caughtTxErr = err;
    }
    expect(caughtTxErr).toBeInstanceOf(ControlPlaneTamperedError);
    expect((caughtTxErr as ControlPlaneTamperedError).code).toBe('CONTROL_PLANE_TAMPERED');
  });

  it('Chaos 3: minimal lean-profile graceful degradation matrix (ARCHITECTURE.md §6.1)', async () => {
    const root = makeTempRoot('berry-chaos-3-');
    const dshHome = join(root, 'dsh-home');

    // 3A. Minimal context with ONLY agents and tools (zero optional services)
    const minimal = createMinimalLeanContext();
    let activatedService: ReturnType<typeof applyHost> | undefined;
    expect(() => {
      activatedService = applyHost(minimal.ctx, { dshHome });
    }).not.toThrow();
    expect(activatedService).toBeDefined();
    expect([...minimal.registeredTools.keys()].sort()).toEqual(['berry_plan', 'berry_recall', 'berry_step']);

    // ensureRunGoalDriver degrades cleanly to agent.followup
    const followupSpy = vi.fn(async (_msg: string) => {});
    const leanAgent: DshAgent = {
      id: 'agent-lean-1',
      sessionId: 'sess-lean-1',
      workspaceRoot: root,
      followup: followupSpy,
    };
    const goalDriver = await ensureRunGoalDriver(minimal.ctx, leanAgent, {
      runId: 'run-lean-1',
      objective: 'Drive lean-profile milestone',
      sessionId: 'sess-lean-1',
    });
    expect(goalDriver).toEqual({ driver: 'followup' });
    expect(followupSpy).toHaveBeenCalledTimes(1);
    expect(followupSpy.mock.calls[0]?.[0]).toContain('run-lean-1');
    expect(followupSpy.mock.calls[0]?.[0]).toContain('Drive lean-profile milestone');

    // Without followup either, degrades to 'none' with zero throw
    const noFollowupDriver = await ensureRunGoalDriver(
      minimal.ctx,
      { id: 'agent-lean-2', sessionId: 'sess-lean-2' },
      { runId: 'run-lean-2', objective: 'Headless lean run' },
    );
    expect(noFollowupDriver).toEqual({ driver: 'none' });

    // Capability probes degrade cleanly without throwing
    const families = await detectAvailableModelFamilies(minimal.ctx, undefined, leanAgent);
    expect(families).toBe(1);
    const route = routeModelForTask({
      phase: 'firefighting',
      touchedPaths: ['src/auth/session.ts'],
      mechanical: false,
      availableFamilies: families,
    });
    expect(route.selection).toBe('inherit');
    expect(route.preferOrthogonalFamily).toBe(false);

    expect(await readContextPressure(minimal.ctx, leanAgent, 'sess-lean-1')).toBeNull();
    expect(probeSpillStore(minimal.ctx, leanAgent)).toBeUndefined();
    expect(await emitProjectionUpdate(minimal.ctx, 'sess-lean-1', null)).toBe(false);

    // Without workflowEngine AND without subagents, runHostAssessmentWorkflow fails closed (no self-assessment)
    const repoRoot = join(root, 'repo');
    const { headSha } = initGitRepo(repoRoot, {
      'src/engine.ts': 'export function compute(x: number): number {\n  return x * 2;\n}\n',
    });
    const store = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome });
    openStores.push(store);
    const runId = 'run-lean-assess';
    store.createRun({
      runId,
      workspaceRoot: repoRoot,
      ownerSessionId: 'sess-lean-1',
      ownerPid: process.pid,
      leaseMs: 120_000,
      tier: 3,
      state: 'VERIFYING',
      originalObjective: 'Verify lean assessment fallback',
      baseCommitSha: headSha,
    });
    store.updateRunFields(runId, { ultracodeClarified: true });
    store.upsertRequirements(runId, [
      { reqId: 'REQ-1', kind: 'REQ', status: 'active', statement: 'compute doubles input', revisionIntroduced: 1 },
    ]);
    store.upsertUnits(runId, [
      {
        unitId: 'u-1',
        parentId: null,
        kind: 'task',
        seq: 1,
        wave: 1,
        isSketch: false,
        title: 'Implement compute',
        reqIds: ['REQ-1'],
        dependsOn: [],
        allowedWriteGlobs: ['src/engine.ts'],
        retryRung: 0,
        status: 'done',
        commitSha: headSha,
      },
    ]);
    store.upsertOracles(runId, [
      {
        oracleId: 'orc-1',
        reqIds: ['REQ-1'],
        kind: 'unit',
        argv: [process.execPath, '--test', 'test/engine.test.mjs'],
        proofStatus: 'proven',
        dirtyEpoch: 0,
        provenEpoch: 0,
        lastExitCode: 0,
      },
    ]);

    const leanState = new BerrycodeRuntimeState();
    leanState.stores.set(repoRoot, store);

    const noSubagentAssess = await runHostAssessmentWorkflow(
      minimal.ctx,
      { state: leanState, store },
      { runId, workspaceRoot: repoRoot, checkpoint: 'final_100pct', agent: leanAgent },
    );
    expect(noSubagentAssess.ok).toBe(false);
    if (!noSubagentAssess.ok) {
      expect(noSubagentAssess.mode).toBe('subagent_fallback');
      expect(noSubagentAssess.errorCode).toBe('SHELL_WORKFLOW_REJECTED');
    }

    // 3B. Lean profile with ONLY agents + tools + subagents (NO workflowEngine, NO goals/skills/commands/etc.)
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const bothEntered = new Promise<void>((resolveBarrier) => {
      releaseBarrier = resolveBarrier;
    });
    const activationOpts: Array<{
      readonly name?: string;
      readonly readOnly?: boolean;
      readonly maxDepth?: number;
    }> = [];

    const leanWithSubagents = createMinimalLeanContext({
      subagents: {
        startActivation: vi.fn(
          async (opts: { readonly name?: string; readonly readOnly?: boolean; readonly maxDepth?: number }) => {
            activationOpts.push({
              ...(opts.name !== undefined ? { name: opts.name } : {}),
              ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
              ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
            });
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            if (inFlight === 2) releaseBarrier();
            await bothEntered;

            const childId = `sub-${opts.name ?? inFlight}`;
            leanWithSubagents.emit('agent/created', {
              id: childId,
              sessionId: `sess-${childId}`,
              parentId: leanAgent.id,
            });
            leanWithSubagents.emit('session/event', {
              type: 'tool/executed',
              agentId: childId,
              toolName: opts.name === 'requirement-100pct-auditor' ? 'read_file' : 'grep',
              status: 'ok',
              payload: { callId: `call-${childId}` },
            });

            inFlight -= 1;
            if (opts.name === 'requirement-100pct-auditor') {
              return {
                agentId: childId,
                result: {
                  verdict: 'READY_FOR_100PCT_CLOSEOUT',
                  requirementAudit: [
                    { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/engine.ts:2', evidenceSymbol: 'compute', gap: '' },
                  ],
                },
              };
            }
            return {
              agentId: childId,
              result: {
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
              },
            };
          },
        ),
      } satisfies DshSubagentsService,
    });

    const fallbackAssess = await runHostAssessmentWorkflow(
      leanWithSubagents.ctx,
      { state: leanState, store },
      { runId, workspaceRoot: repoRoot, checkpoint: 'final_100pct', agent: leanAgent },
    );

    expect(maxInFlight).toBe(2);
    expect(activationOpts).toHaveLength(2);
    expect(activationOpts.map((o) => o.name).sort()).toEqual([
      'evidence-architecture-examiner',
      'requirement-100pct-auditor',
    ]);
    for (const opt of activationOpts) {
      expect(opt.readOnly).toBe(true);
      expect(opt.maxDepth).toBe(0);
    }

    expect(fallbackAssess.ok).toBe(true);
    if (fallbackAssess.ok) {
      expect(fallbackAssess.mode).toBe('subagent_fallback');
      expect(fallbackAssess.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
      expect(fallbackAssess.envelope.p1AgentsOk).toBe(true);
      expect(fallbackAssess.envelope.p2ToolEvidenceOk).toBe(true);
      expect(fallbackAssess.envelope.p3TruthOverridden).toBe(false);
      expect(fallbackAssess.envelope.p4DiskEvidenceOk).toBe(true);
      expect(fallbackAssess.envelope.agentsStarted).toBe(2);
      expect(fallbackAssess.envelope.readOnlyToolCalls).toBeGreaterThanOrEqual(2);
      expect(fallbackAssess.envelope.readOnlyViolations).toBe(0);
      expect(fallbackAssess.envelope.failures).toEqual([]);
      expect(isHostAttestedWorkflowId(leanState, runId, fallbackAssess.workflowId)).toBe(true);
    }

    minimal.dispose();
    leanWithSubagents.dispose();
  });

  it('Chaos 4: ring log directory LRU pruning (8x150KB with 300KB budget) & tail-4KB boundary secret redaction', () => {
    const logDir = makeTempRoot('berry-chaos-4-logs-');
    const logDirMaxBytes = 300 * 1024;
    const markerBytes = Buffer.byteLength('\n...[RING_TRUNCATED]...\n', 'utf8');
    const maxSingleRingBytes = RING_LOG_HEAD_BYTES + RING_LOG_TAIL_BYTES + markerBytes;

    // Non-.log sentinel file must never be pruned
    const sentinelFile = join(logDir, 'README.txt');
    writeFileSync(sentinelFile, 'keep non-log file intact\n', 'utf8');

    const secrets = {
      openai: 'sk-live_4kbBoundaryKey1234567890abcdef',
      github: 'ghp_4kbBoundaryToken1234567890abcdef',
      aws: 'AKIAIOSFODNN7EXAMPLE',
      bearerToken: 'eyJhbGciOiJIUzI1NiJ9.boundary4kbSecretPayload.sig987654321',
      pemHeader: '-----BEGIN RSA PRIVATE KEY-----',
      pemBody: 'MIIEpAIBAAKCAQEA_TRUNCATED_PEM_BOUNDARY_SECRET_0123456789ABCDEF',
    };

    // Build an exact 4096-byte tail block whose secrets begin right at byte 0 of the 4KB tail
    // and end with a truncated PEM private key (no END footer) at EOF.
    const buildBoundaryTail4KB = (idx: number): string => {
      const prefix = [
        `${secrets.openai}`,
        `gh=${secrets.github} aws=${secrets.aws}`,
        `Authorization: Bearer ${secrets.bearerToken}`,
        `DIAG_TAIL_OK: log-index=${idx} unit=u-404`,
        secrets.pemHeader,
        secrets.pemBody,
      ].join('\n');
      const padLen = Math.max(0, 4096 - Buffer.byteLength(prefix, 'utf8'));
      return `${prefix}${'Z'.repeat(padLen)}`;
    };

    const baseSec = Math.floor(Date.now() / 1000) - 3600;
    for (let i = 0; i < 8; i += 1) {
      const logPath = join(logDir, `run-${i}.log`);
      const tail4KB = buildBoundaryTail4KB(i);
      expect(Buffer.byteLength(tail4KB, 'utf8')).toBe(4096);

      // Total raw input > 150KB (150 * 1024 bytes)
      const headAndMidBytes = 150 * 1024 - 4096 + 2048;
      const rawContent = `HEAD_${i}_` + 'A'.repeat(headAndMidBytes) + tail4KB;
      expect(Buffer.byteLength(rawContent, 'utf8')).toBeGreaterThan(150 * 1024);

      writeRingLog(logPath, rawContent, logDirMaxBytes);

      const st = statSync(logPath);
      expect(st.size).toBeLessThanOrEqual(maxSingleRingBytes);
      expect(st.size).toBe(maxSingleRingBytes);
      expect(readFileSync(logPath, 'utf8')).toContain('\n...[RING_TRUNCATED]...\n');

      // Assign strictly ascending historical mtimes so LRU order is deterministic
      const mtime = baseSec + i * 60;
      utimesSync(logPath, mtime, mtime);
    }

    const remainingLogs = readdirSync(logDir)
      .filter((name) => name.endsWith('.log'))
      .sort();
    const totalLogBytes = remainingLogs.reduce((acc, name) => acc + statSync(join(logDir, name)).size, 0);

    expect(totalLogBytes).toBeLessThanOrEqual(logDirMaxBytes);
    // 3 * 81944 = 245832 <= 307200; 4 * 81944 = 327776 > 307200 -> keeps newest 3, drops oldest 5
    expect(remainingLogs).toEqual(['run-5.log', 'run-6.log', 'run-7.log']);
    for (const dropped of ['run-0.log', 'run-1.log', 'run-2.log', 'run-3.log', 'run-4.log']) {
      expect(existsSync(join(logDir, dropped))).toBe(false);
    }
    expect(existsSync(sentinelFile)).toBe(true);

    // Verify 100% redaction across the exact 4KB tail boundary on the retained newest logs
    for (const kept of remainingLogs) {
      const idx = Number(/run-(\d+)\.log/.exec(kept)?.[1]);
      const redactedTail = readTailRedacted(join(logDir, kept), 4096);

      expect(Buffer.byteLength(redactedTail, 'utf8')).toBeLessThanOrEqual(4096);
      expect(redactedTail).toContain(`DIAG_TAIL_OK: log-index=${idx} unit=u-404`);
      expect(redactedTail).toContain('Bearer [REDACTED]');
      expect(redactedTail).toContain('[REDACTED]');

      for (const forbidden of [
        secrets.openai,
        secrets.github,
        secrets.aws,
        secrets.bearerToken,
        'boundary4kbSecretPayload',
        'BEGIN RSA PRIVATE KEY',
        secrets.pemBody,
        'ZZZZZZZZZZ',
      ]) {
        expect(redactedTail, `${kept} leaked ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it('Chaos 5: duplicate-gap REMEDIATION_LIMIT_REACHED -> human /berry amend + /berry resume replan -> advisory SCOPING A3 -> clean closeout', async () => {
    const root = makeTempRoot('berry-chaos-5-');
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');

    initGitRepo(repoRoot, {
      'src/calc.mjs': 'export function invoiceTotal(amount, taxRate) {\n  return amount + amount * taxRate;\n}\n',
      'test/calc.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('computes invoice total with tax', async () => {",
        "  const mod = await import(new URL('../src/calc.mjs', import.meta.url).href + '?v=' + Date.now());",
        '  assert.equal(mod.invoiceTotal(100, 0.1), 110);',
        '});',
        '',
      ].join('\n'),
      'test/calc-amd.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('rejects negative tax rate and computes rounded total', async () => {",
        "  const mod = await import(new URL('../src/calc.mjs', import.meta.url).href + '?v=' + Date.now());",
        '  assert.throws(() => mod.invoiceTotal(100, -0.05), /taxRate/);',
        '  assert.equal(mod.invoiceTotal(100, 0.075), 107.5);',
        '});',
        '',
      ].join('\n'),
    });

    const host = createFullMockHost();
    const service = applyHost(host.ctx, { dshHome });
    const sessionId = 'sess-chaos-5';
    const mainAgent: DshAgent = { id: 'agent-main-5', sessionId, workspaceRoot: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent: mainAgent };

    let finalAssessAttempt = 0;
    let escalatedA3Invocations = 0;
    let wfSeq = 0;

    const emitAttestedAgents = (count: number, prefix: string): void => {
      for (let i = 1; i <= count; i += 1) {
        const aid = `${prefix}-agent-${i}`;
        host.emit('agent/created', { id: aid, sessionId: `sess-${aid}`, parentId: mainAgent.id });
        host.emit('session/event', {
          type: 'tool/executed',
          agentId: aid,
          toolName: i % 2 === 0 ? 'grep' : 'read_file',
          status: 'ok',
          payload: { callId: `call-${aid}` },
        });
      }
    };

    host.setWorkflowHandler(async (opts) => {
      const id = `wf-chaos5-${++wfSeq}`;
      const args = (opts.args ?? {}) as Record<string, unknown>;

      if (opts.meta.name.includes('preflight')) {
        emitAttestedAgents(3, id);
        const amended = args.objective === 'Compute positive-rate invoice total with explicit taxRate validation';
        return {
          id,
          agentsStarted: 4,
          result: Promise.resolve({
            codebaseSummary: 'Invoice calculator module in src/calc.mjs',
            candidateRequirements: amended
              ? [{ reqId: 'AMD-1', statement: 'Reject negative taxRate and compute rounded invoice total' }]
              : [{ reqId: 'REQ-1', statement: 'Compute invoice total with tax' }],
            autoResolvedDecisions: [
              { topic: 'Rounding', decision: 'Round to 2 decimal places', evidence: 'src/calc.mjs:1' },
            ],
            blockingQuestions: [],
          }),
        };
      }

      const checkpoint = String(args.checkpoint ?? '');
      if (checkpoint === 'amendment') {
        escalatedA3Invocations += 1;
        emitAttestedAgents(2, id);
        // Advisory SCOPING A3 reports REMEDIATION_REQUIRED because AMD-1 is not yet implemented
        return {
          id,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'REMEDIATION_REQUIRED',
            requirementAudit: [
              { reqId: 'AMD-1', status: 'MISSING', evidenceRef: 'src/calc.mjs:1', gap: 'AMD-1 not yet planned/built' },
            ],
            evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
            architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          }),
        };
      }

      if (checkpoint === 'final_100pct') {
        finalAssessAttempt += 1;
        emitAttestedAgents(2, id);

        if (finalAssessAttempt <= 2) {
          // Rounds 1 & 2 produce the EXACT SAME gap signature -> Round 2 trips duplicate-gap circuit breaker
          return {
            id,
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'REMEDIATION_REQUIRED',
              requirementAudit: [
                {
                  reqId: 'REQ-1',
                  status: 'PARTIAL',
                  evidenceRef: 'src/calc.mjs:1',
                  gap: 'Missing negative tax guard',
                },
              ],
              remediationTasks: [
                {
                  title: 'Guard negative tax rate in invoiceTotal',
                  reason: 'Missing negative tax guard',
                  reqIds: ['REQ-1'],
                  priority: 'P0',
                },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
              architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
            }),
          };
        }

        // Round 3 after amend + u-2 completion -> full P1–P4 closeout certification
        return {
          id,
          agentsStarted: 2,
          result: Promise.resolve({
            verdict: 'READY_FOR_100PCT_CLOSEOUT',
            requirementAudit: [
              { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'src/calc.mjs:1', evidenceSymbol: 'invoiceTotal', gap: '' },
            ],
            evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
            architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          }),
        };
      }

      throw new Error(`Unexpected workflow checkpoint: ${checkpoint}`);
    });

    // 1. Start T3 UltraCode run
    const startText = await host.runCommand('ultracode', 'Build resilient invoice calculator', execCtx);
    expect(startText).toContain('Started T3 run');
    const runId = service.getActiveRunSummary(sessionId)?.runId;
    expect(runId).toBeTruthy();

    const state = acquireRetainedState(pluginName).state;
    const store = state.stores.get(repoRoot)!;
    expect(store).toBeDefined();

    // 2. Preflight + clarification + lock_plan
    const preflightRes = parseToolPayload(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx));
    expect(preflightRes.ok).toBe(true);

    const clarRes = parseToolPayload(
      await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx),
    );
    expect(clarRes.ok).toBe(true);
    expect(clarRes.clarification).toMatchObject({ status: 'closed', clarityReqIds: [] });

    const lock1Res = parseToolPayload(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Compute invoice total with tax' }],
          units: [
            {
              unitId: 'u-1',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement invoice total',
              reqIds: ['REQ-1'],
              allowedWriteGlobs: ['src/calc.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-1',
              kind: 'unit',
              reqIds: ['REQ-1'],
              argv: [process.execPath, '--test', 'test/calc.test.mjs'],
              lockedTestPaths: ['test/calc.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lock1Res.ok).toBe(true);
    expect(lock1Res.state).toBe('EXECUTING');

    // 3. Complete u-1 -> VERIFYING
    expect(
      parseToolPayload(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).ok,
    ).toBe(true);
    writeFileSync(
      join(repoRoot, 'src/calc.mjs'),
      'export function invoiceTotal(amount, taxRate) {\n  return Number((amount * (1 + taxRate)).toFixed(2));\n}\n',
      'utf8',
    );
    const submit1 = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1' }, execCtx),
    );
    expect(submit1.ok).toBe(true);
    expect(submit1.state).toBe('VERIFYING');

    // 4. Round 1 final_100pct -> REMEDIATION_REQUIRED (creates remediation unit and returns to EXECUTING)
    const assess1 = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
    );
    expect(assess1.ok).toBe(true);
    expect(assess1.verdict).toBe('REMEDIATION_REQUIRED');
    expect(assess1.paused).toBe(false);
    expect(assess1.state).toBe('EXECUTING');

    const remUnit = store.runInShortTx((tx) => tx.listUnits(runId!).find((u) => u.unitId.startsWith('rem-')));
    expect(remUnit).toBeDefined();

    // Attempt remediation unit and re-enter VERIFYING
    expect(
      parseToolPayload(
        await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: remUnit!.unitId }, execCtx),
      ).ok,
    ).toBe(true);
    const submitRem = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: remUnit!.unitId }, execCtx),
    );
    expect(submitRem.ok).toBe(true);
    expect(submitRem.state).toBe('VERIFYING');

    // 5. Round 2 final_100pct with identical gap -> duplicate-gap REMEDIATION_LIMIT_REACHED -> PAUSED
    const assess2 = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
    );
    expect(assess2.ok).toBe(true);
    expect(assess2.verdict).toBe('PAUSE_FOR_HUMAN');
    expect(assess2.paused).toBe(true);
    expect(assess2.pauseReason).toBe('REMEDIATION_LIMIT_REACHED');
    expect(assess2.state).toBe('PAUSED');

    const pausedSummary = service.getActiveRunSummary(sessionId);
    expect(pausedSummary?.state).toBe('PAUSED');
    expect(pausedSummary?.pauseReason).toBe('REMEDIATION_LIMIT_REACHED');

    // Unauthorized model-initiated amend must be blocked
    const unauthAmend = parseToolPayload(
      await host.callBerryTool(
        'berry_plan',
        { action: 'amend', newObjective: 'Sneak amend without human command' },
        execCtx,
      ),
    );
    expect(unauthAmend.ok).toBe(false);
    expect(unauthAmend.code).toBe('GUARD_BLOCKED');

    // 6. Human recovery: /berry amend + /berry resume replan
    const amendCmdText = await host.runCommand(
      'berry',
      'amend Replace REQ-1 with positive-rate validation AMD-1',
      execCtx,
    );
    expect(amendCmdText).toContain('Human amend token issued');

    const resumeCmdText = await host.runCommand('berry', 'resume replan', execCtx);
    expect(resumeCmdText).toContain('PAUSED -> SCOPING');
    expect(service.getActiveRunSummary(sessionId)?.state).toBe('SCOPING');
    expect(service.getActiveRunSummary(sessionId)?.pauseReason).toBeNull();

    // 7. Execute berry_plan(amend) with 2 impacted units (affectedSlices=2 -> escalates A3 in SCOPING!)
    //    Advisory SCOPING A3 returns REMEDIATION_REQUIRED and MUST NOT re-trip breaker!
    const amendPlanRes = parseToolPayload(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'amend',
          newObjective: 'Compute positive-rate invoice total with explicit taxRate validation',
          supersededReqIds: ['REQ-1'],
          addedReqs: [
            {
              reqId: 'AMD-1',
              kind: 'AMD',
              statement: 'Reject negative taxRate and compute rounded invoice total',
            },
          ],
          impactedUnitIds: ['u-1', remUnit!.unitId],
        },
        execCtx,
      ),
    );
    expect(amendPlanRes.ok).toBe(true);
    expect(amendPlanRes.objectiveRevision).toBe(2);
    expect(amendPlanRes.retiredReqIds).toEqual(['REQ-1']);
    expect(amendPlanRes.retiredOracleIds).toEqual(['orc-1']);
    expect(escalatedA3Invocations).toBe(1);
    expect(amendPlanRes.a3Verdict).toBe('REMEDIATION_REQUIRED');
    expect(amendPlanRes.state).toBe('SCOPING');

    const postAmendRun = store.runInShortTx((tx) => tx.getRun(runId!));
    expect(postAmendRun?.state).toBe('SCOPING');
    expect(postAmendRun?.remediationRounds).toBe(0);
    expect(service.getActiveRunSummary(sessionId)?.pauseReason).toBeNull();

    // The revision-1 clarification cannot authorize a revision-2 lock.
    const staleLock = await host.callBerryTool('berry_plan', { action: 'lock_plan' }, execCtx);
    expect(staleLock.isError).toBe(true);
    expect(parseToolPayload(staleLock)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED' });
    expect(staleLock.content).toContain('current revision clarification');
    const amendedPreflight = await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx);
    expect(amendedPreflight.isError, String(amendedPreflight.content)).toBe(false);
    expect(parseToolPayload(amendedPreflight)).toMatchObject({ ok: true, clarification: { status: 'record' } });
    expect(parseToolPayload(amendedPreflight).workflowId).not.toBe(preflightRes.workflowId);
    const amendedClarification = await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx);
    expect(amendedClarification.isError, String(amendedClarification.content)).toBe(false);
    expect(parseToolPayload(amendedClarification)).toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // 8. Lock amended plan -> complete u-2 -> P1–P4 final_100pct -> close (IDLE / completed)
    const lock2Res = parseToolPayload(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          units: [
            {
              unitId: 'u-2',
              kind: 'task',
              seq: 10,
              wave: 1,
              title: 'Implement AMD-1 taxRate validation',
              reqIds: ['AMD-1'],
              allowedWriteGlobs: ['src/calc.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-2',
              kind: 'unit',
              reqIds: ['AMD-1'],
              argv: [process.execPath, '--test', 'test/calc-amd.test.mjs'],
              lockedTestPaths: ['test/calc-amd.test.mjs'],
            },
          ],
        },
        execCtx,
      ),
    );
    expect(lock2Res.ok).toBe(true);
    expect(lock2Res.state).toBe('EXECUTING');

    expect(
      parseToolPayload(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).ok,
    ).toBe(true);
    writeFileSync(
      join(repoRoot, 'src/calc.mjs'),
      [
        'export function invoiceTotal(amount, taxRate) {',
        "  if (taxRate < 0) throw new RangeError('taxRate must be non-negative');",
        '  return Number((amount * (1 + taxRate)).toFixed(2));',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const submit2 = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-2' }, execCtx),
    );
    expect(submit2.ok).toBe(true);
    expect(submit2.unitStatus).toBe('done');
    expect(submit2.state).toBe('VERIFYING');

    const finalAssess = parseToolPayload(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
    );
    expect(finalAssess.ok).toBe(true);
    expect(finalAssess.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
    expect(isHostAttestedWorkflowId(state, runId!, String(finalAssess.workflowId))).toBe(true);

    const closeRes = parseToolPayload(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary: 'Recovered from REMEDIATION_LIMIT_REACHED via human amend + replan and closed cleanly',
        },
        execCtx,
      ),
    );
    expect(closeRes.ok).toBe(true);
    expect(closeRes.state).toBe('IDLE');
    expect(closeRes.outcome).toBe('completed');

    // Final SQLite & hash-chain integrity assertions
    const closedRun = store.runInShortTx((tx) => tx.getRun(runId!));
    expect(closedRun?.state).toBe('IDLE');
    expect(closedRun?.outcome).toBe('completed');
    expect(closedRun?.objectiveRevision).toBe(2);
    expect(closedRun?.remediationRounds).toBe(0);
    expect(service.getActiveRunSummary(sessionId)).toBeNull();
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
    expect(verifyEventHashChain(store.listEvents(runId!)).ok).toBe(true);
  }, Math.round(harnessBudget(30000)));
});
