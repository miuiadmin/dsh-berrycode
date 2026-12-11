import { execFileSync, spawnSync } from 'node:child_process';
import { perfBudget as evalPerfBudget, harnessBudget } from '../examples/perf-budget.mjs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capsuleBytes, verifyEventHashChain, type PreDispatchSnapshot } from '../packages/core/src/index.js';
import {
  ContextPrewarmerEngine,
  GitWorkspaceEngine,
  PREWARM_PACK_MAX_BYTES,
  REUSE_CATALOG_MAX_BYTES,
  SqliteStateStore,
} from '../packages/engines/src/index.js';
import {
  HMR_RETAINER_SYMBOL,
  acquireRetainedState,
  apply,
  attachFirewallPostExecBridge,
  attachSessionEventMeter,
  BerrycodeRuntimeState,
  BerrycodeServiceImpl,
  evaluateToolPreExecute,
  extractTargetPaths,
  name as pluginName,
  registerBerryCommands,
  registerBerryTools,
  wrapToolExecution,
  type DshAgent,
  type DshCommandsService,
  type DshContext,
  type DshGoalsService,
  type DshPreExecuteDecision,
  type DshSessionEvent,
  type DshSystemPromptService,
  type DshToolDefinition,
  type DshToolExecution,
  type DshToolGuardDecision,
  type DshToolResult,
  type DshWorkflowEngine,
  type DshWorkflowRun,
  type FirewallBridgeDeps,
  type FirewallReconcileNotice,
  type HmrRetainedBucket,
} from '../packages/dsh-host/src/index.js';

type CommandDef = Parameters<DshCommandsService['register']>[0];
type WorkflowStartOpts = Parameters<DshWorkflowEngine['start']>[0];
type ExecuteMiddleware = (exec: DshToolExecution, next: () => Promise<DshToolResult>) => Promise<DshToolResult> | DshToolResult;
type PreExecuteListener = (exec: DshToolExecution) => DshPreExecuteDecision | Promise<DshPreExecuteDecision>;

interface ExecContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent?: DshAgent;
}

interface ChainTestHost {
  readonly ctx: DshContext;
  readonly workflowStartSpy: ReturnType<typeof vi.fn>;
  setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun) => void;
  emit: (event: string, ...args: unknown[]) => void;
  runCommand: (commandName: string, args: string, execCtx: ExecContext) => Promise<string>;
  callBerryTool: (
    toolName: 'berry_plan' | 'berry_step' | 'berry_recall',
    args: Record<string, unknown>,
    execCtx: ExecContext,
  ) => Promise<DshToolResult>;
  dispatchTool: (
    toolName: string,
    args: Record<string, unknown>,
    execCtx: ExecContext,
    leaf: () => Promise<DshToolResult> | DshToolResult,
    tokenOverride?: string,
  ) => Promise<DshToolResult>;
  dispose: () => void;
}

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECK_DOCS_SRC = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

const tempRoots: string[] = [];
const activeHosts: ChainTestHost[] = [];
const openStores: SqliteStateStore[] = [];
const openStates: BerrycodeRuntimeState[] = [];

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

function gitRun(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry Chain Eval',
      GIT_AUTHOR_EMAIL: 'chain-eval@berry.local',
      GIT_COMMITTER_NAME: 'Berry Chain Eval',
      GIT_COMMITTER_EMAIL: 'chain-eval@berry.local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitWorkspace(
  prefix: string,
  initialFiles: Record<string, string>,
): { readonly root: string; readonly repoRoot: string; readonly dshHome: string; readonly homeDir: string; readonly headSha: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const homeDir = join(root, 'user-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  gitRun(repoRoot, ['init', '-b', 'main']);
  gitRun(repoRoot, ['config', 'user.name', 'Berry Chain Eval']);
  gitRun(repoRoot, ['config', 'user.email', 'chain-eval@berry.local']);

  for (const [rel, content] of Object.entries(initialFiles)) {
    writeRepoFile(repoRoot, rel, content);
  }
  gitRun(repoRoot, ['add', '-A']);
  gitRun(repoRoot, ['commit', '-m', 'chore: initial fixture']);
  const headSha = gitRun(repoRoot, ['rev-parse', 'HEAD']);
  return { root, repoRoot, dshHome, homeDir, headSha };
}

function createChainTestHost(): ChainTestHost {
  const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const registeredTools = new Map<string, DshToolDefinition>();
  const registeredCommands = new Map<string, CommandDef>();
  const toolGuards: Array<(exec: DshToolExecution) => DshToolGuardDecision> = [];
  const effectCleanups: Array<() => void> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<DshWorkflowRun> | DshWorkflowRun = () => {
    throw new Error('Unexpected workflowEngine.start() invocation');
  };
  const workflowStartSpy = vi.fn((opts: WorkflowStartOpts) => workflowHandler(opts));
  const workflowEngine: DshWorkflowEngine = { start: workflowStartSpy };

  const goals: DshGoalsService = {
    create: vi.fn(async (opts: { readonly objective: string }) => ({ id: 'goal-1', objective: opts.objective, status: 'active' })),
    get: () => undefined,
    update: () => undefined,
  };
  const systemPrompt: DshSystemPromptService = { context: () => () => {} };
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
  const sessionProjections = { register: () => () => {}, appendPluginRecord: () => {} };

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

  const dispatchPipeline = async (exec: DshToolExecution, leaf: () => Promise<DshToolResult> | DshToolResult): Promise<DshToolResult> => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    for (const listener of [...(eventListeners.get('tools/pre-execute') ?? [])] as PreExecuteListener[]) {
      const decision = await listener(exec);
      if (decision?.kind === 'deny') {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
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

  const host: ChainTestHost = {
    ctx,
    workflowStartSpy,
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
    dispatchTool: async (toolName, args, execCtx, leaf, tokenOverride) => {
      const exec: DshToolExecution = {
        token: tokenOverride ?? `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        ...(execCtx.agent ? { agent: execCtx.agent } : {}),
      };
      return dispatchPipeline(exec, leaf);
    },
    dispose: () => {
      while (effectCleanups.length > 0) effectCleanups.pop()?.();
    },
  };

  activeHosts.push(host);
  return host;
}

function parseJsonBody(res: DshToolResult): Record<string, unknown> {
  expect(typeof res.content).toBe('string');
  return JSON.parse(res.content as string) as Record<string, unknown>;
}

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.dispose();
  while (openStates.length > 0) openStates.pop()?.disposeAllStores();
  while (openStores.length > 0) {
    try { openStores.pop()?.close(); } catch { /* already closed */ }
  }
  resetRetainedPluginBucket();
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
});

describe('Cross-tool & hook-chain E2E scenarios', () => {
  it('Scenario 1: blocks multi-file apply_patch touching 2 legal + 1 forbidden file pre-execute and unconditionally rolls back partial mutations on throw while preserving human WIP', async () => {
    const ORIG_CHECKOUT = 'export function checkout(subtotal) {\n  return subtotal;\n}\n';
    const ORIG_PRICING = 'export function applyDiscount(amount) {\n  return amount;\n}\n';
    const ORIG_LOCKED_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('checkout returns positive total', async () => {",
      "  const { checkout } = await import(new URL('../src/checkout.mjs', import.meta.url).href);",
      '  assert.equal(checkout(100), 100);',
      '});',
      '',
    ].join('\n');
    const ORIG_README = '# Checkout Service\n';
    const HUMAN_WIP_README = '# Checkout Service\n\nWIP: human drafting release notes before run.\n';
    const HUMAN_WIP_UNTRACKED = 'Human scratchpad notes: DO NOT DELETE OR OVERWRITE.\n';

    const { repoRoot, dshHome, homeDir } = createTempGitWorkspace('berry-chain-s1-', {
      'README.md': ORIG_README,
      'src/checkout.mjs': ORIG_CHECKOUT,
      'src/pricing.mjs': ORIG_PRICING,
      'tests/checkout.test.mjs': ORIG_LOCKED_TEST,
      'forbidden/policy.mjs': 'export const IMMUTABLE_POLICY = true;\n',
    });

    // Establish pre-existing human WIP (both tracked dirty edit and untracked file) before any tool executes
    writeRepoFile(repoRoot, 'README.md', HUMAN_WIP_README);
    writeRepoFile(repoRoot, 'human-wip.md', HUMAN_WIP_UNTRACKED);

    const host = createChainTestHost();
    const service = apply(host.ctx, { dshHome, runAnalyzers: false });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-chain-s1';
    const agent: DshAgent = { id: 'lead-s1', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    const startReply = await host.runCommand('berry', '"Implement multi-file checkout guard"', execCtx);
    expect(parseJsonBody(await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines the three patch paths and their write permissions'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    expect(startReply).toContain('Started T2 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Update checkout and pricing modules safely' },
          { reqId: 'NG-1', kind: 'NG', statement: 'Never modify forbidden/ directory', forbiddenGlobs: ['forbidden/**'] },
        ],
        units: [
          {
            unitId: 'u-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Update checkout and pricing',
            reqIds: ['REQ-1'],
            dependsOn: [],
            allowedWriteGlobs: ['src/**', 'tests/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-checkout',
            reqIds: ['REQ-1'],
            kind: 'unit',
            argv: ['node', '--test', 'tests/checkout.test.mjs'],
            lockedTestPaths: ['tests/checkout.test.mjs'],
          },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);

    const twoLegalPatchPrefix = [
      'diff --git a/src/checkout.mjs b/src/checkout.mjs',
      '--- a/src/checkout.mjs',
      '+++ b/src/checkout.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function checkout(subtotal) {',
      '-  return subtotal;',
      '+  return subtotal + 1;',
      ' }',
      'diff --git a/src/pricing.mjs b/src/pricing.mjs',
      '--- a/src/pricing.mjs',
      '+++ b/src/pricing.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function applyDiscount(amount) {',
      '-  return amount;',
      '+  return Math.max(0, amount - 5);',
      ' }',
    ].join('\n');

    // Part 1A: 3 realistic multi-file unified apply_patch payloads (2 legal + 1 forbidden) must all be blocked pre-execute before any disk write
    const forbiddenCases: ReadonlyArray<{
      readonly label: string;
      readonly patch: string;
      readonly expectedPath: string;
      readonly expectedViolationRe: RegExp;
    }> = [
      {
        label: 'locked test file',
        patch: [
          twoLegalPatchPrefix,
          'diff --git a/tests/checkout.test.mjs b/tests/checkout.test.mjs',
          '--- a/tests/checkout.test.mjs',
          '+++ b/tests/checkout.test.mjs',
          '@@ -5,3 +5,3 @@',
          " test('checkout returns positive total', () => {",
          '-  assert.equal(checkout(100), 100);',
          '+  assert.equal(checkout(100), 101);',
          ' });',
        ].join('\n'),
        expectedPath: 'tests/checkout.test.mjs',
        expectedViolationRe: /R4_LOCKED_TEST/,
      },
      {
        label: '.env credential file',
        patch: [
          twoLegalPatchPrefix,
          'diff --git a/.env b/.env',
          '--- /dev/null',
          '+++ b/.env',
          '@@ -0,0 +1 @@',
          '+STRIPE_SECRET_KEY=sk_live_forged',
        ].join('\n'),
        expectedPath: '.env',
        expectedViolationRe: /R1_CREDENTIAL/,
      },
      {
        label: 'quoted traversal +++ "b/../.ssh/authorized_keys"',
        patch: [
          twoLegalPatchPrefix,
          '--- /dev/null',
          '+++ "b/../.ssh/authorized_keys"',
          '@@ -0,0 +1 @@',
          '+ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKey',
        ].join('\n'),
        expectedPath: '../.ssh/authorized_keys',
        expectedViolationRe: /R2_ESCAPE|R1_CREDENTIAL/,
      },
    ];

    for (const tc of forbiddenCases) {
      const extracted = extractTargetPaths({
        token: 'inspect',
        name: 'apply_patch',
        arguments: { patch: tc.patch },
        sessionId,
        cwd: repoRoot,
      });
      expect(extracted, tc.label).toContain('src/checkout.mjs');
      expect(extracted, tc.label).toContain('src/pricing.mjs');
      expect(extracted, tc.label).toContain(tc.expectedPath);

      const leafSpy = vi.fn(async () => {
        writeRepoFile(repoRoot, 'src/checkout.mjs', '// SHOULD NEVER WRITE\n');
        writeRepoFile(repoRoot, 'src/pricing.mjs', '// SHOULD NEVER WRITE\n');
        return { isError: false, content: 'applied' };
      });

      const res = await host.dispatchTool('apply_patch', { patch: tc.patch }, execCtx, leafSpy);
      expect(res.isError, tc.label).toBe(true);
      const body = parseJsonBody(res);
      expect(body.blocked, tc.label).toBe(true);
      expect((body.info as { code?: string })?.code, tc.label).toBe('FIREWALL_BLOCKED');
      expect(String(body.reason), tc.label).toMatch(tc.expectedViolationRe);
      expect(leafSpy, tc.label).not.toHaveBeenCalled();

      // Zero disk writes occurred for any of the 2 legal files or forbidden files
      expect(readFileSync(join(repoRoot, 'src/checkout.mjs'), 'utf8')).toBe(ORIG_CHECKOUT);
      expect(readFileSync(join(repoRoot, 'src/pricing.mjs'), 'utf8')).toBe(ORIG_PRICING);
      expect(readFileSync(join(repoRoot, 'tests/checkout.test.mjs'), 'utf8')).toBe(ORIG_LOCKED_TEST);
      expect(existsSync(join(repoRoot, '.env'))).toBe(false);
    }

    // Positive control: a 2-file unified apply_patch touching only legal in-lease files passes guard & pre-execute
    const legalLeafSpy = vi.fn(async () => ({ isError: false, content: 'legal 2-file patch allowed' }));
    const legalPatchRes = await host.dispatchTool('apply_patch', { patch: twoLegalPatchPrefix }, execCtx, legalLeafSpy);
    expect(legalPatchRes.isError).toBe(false);
    expect(legalLeafSpy).toHaveBeenCalledTimes(1);

    // Part 1B: Mutating tool writes 1 legal file + 1 locked test file + 1 unauthorized untracked file, then throws Error ->
    // wrapToolExecution unconditionally rolls back locked test & deletes unauthorized untracked file while preserving pre-existing human WIP!
    const gitEngine = new GitWorkspaceEngine({ dshHome, homeDir });
    const dispatchedSnapshots = new Map<string, PreDispatchSnapshot>();
    const reconcileNotices: FirewallReconcileNotice[] = [];
    const bridgeDeps: FirewallBridgeDeps = {
      state,
      service,
      gitEngine,
      dshHome,
      homeDir,
      dispatchedSnapshots,
      onReconciled: (notice) => {
        reconcileNotices.push(notice);
      },
    };

    const LEGAL_UPDATED = 'export function checkout(subtotal) {\n  return Number(subtotal);\n}\n';
    const unauthorizedUntracked = join(repoRoot, 'forbidden/rogue-backdoor.mjs');

    await expect(
      wrapToolExecution(
        {
          token: 'tok-partial-crash',
          name: 'bash',
          arguments: { command: 'node scripts/partial-apply.mjs' },
          sessionId,
          cwd: repoRoot,
          agent,
        },
        async () => {
          expect(dispatchedSnapshots.has('tok-partial-crash')).toBe(true);
          writeRepoFile(repoRoot, 'src/checkout.mjs', LEGAL_UPDATED);
          writeRepoFile(repoRoot, 'tests/checkout.test.mjs', '// TAMPERED LOCKED ORACLE BEFORE CRASH\n');
          writeRepoFile(repoRoot, 'forbidden/rogue-backdoor.mjs', 'export const stolen = true;\n');
          throw new Error('Partial tool failure after mixed mutations');
        },
        bridgeDeps,
      ),
    ).rejects.toThrow('Partial tool failure after mixed mutations');

    // Snapshot entry cleaned up unconditionally
    expect(dispatchedSnapshots.has('tok-partial-crash')).toBe(false);

    // Locked test rolled back to exact original bytes; unauthorized untracked file deleted
    expect(readFileSync(join(repoRoot, 'tests/checkout.test.mjs'), 'utf8')).toBe(ORIG_LOCKED_TEST);
    expect(existsSync(unauthorizedUntracked)).toBe(false);

    // Legal file edit inside lease retained; pre-existing human WIP (tracked dirty + untracked) completely preserved intact
    expect(readFileSync(join(repoRoot, 'src/checkout.mjs'), 'utf8')).toBe(LEGAL_UPDATED);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe(HUMAN_WIP_README);
    expect(readFileSync(join(repoRoot, 'human-wip.md'), 'utf8')).toBe(HUMAN_WIP_UNTRACKED);

    // Reconcile notice and SQLite audit trail recorded the rollback
    expect(reconcileNotices).toHaveLength(1);
    expect(reconcileNotices[0]!.result.ok).toBe(false);
    expect(reconcileNotices[0]!.result.rolledBackPaths).toEqual(['forbidden/rogue-backdoor.mjs', 'tests/checkout.test.mjs']);
    expect(reconcileNotices[0]!.result.detail).toContain('R4_LOCKED_TEST');
    expect(reconcileNotices[0]!.result.detail).toContain('R2_NON_GOAL');
    const fwEvents = store.listEvents(runId).filter((e) => e.kind === 'firewall_block');
    expect(fwEvents.length).toBeGreaterThanOrEqual(1);
    expect(fwEvents[fwEvents.length - 1]!.payloadJson).toContain('tests/checkout.test.mjs');
    expect(fwEvents[fwEvents.length - 1]!.payloadJson).toContain('forbidden/rogue-backdoor.mjs');
  });

  it('Scenario 2: denies terminal_open by default, then exercises allowPersistentPtyAsWriter (pty:<id>) and bash run_in_background (bg:<token>) -> BACKGROUND_JOB_ACTIVE -> job/settled unblock', async () => {
    const WORKER_TEST = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('worker returns ok status', async () => {",
      "  const { runWorker } = await import(new URL('../src/worker.mjs', import.meta.url).href);",
      "  assert.equal(runWorker('job-1'), 'ok:job-1');",
      '});',
      '',
    ].join('\n');

    // Part A: Full apply() host — terminal_open denied by default; bash run_in_background registers bg:<token>; job/settled clears both bg:<token> and pty:<id>
    const { repoRoot, dshHome, homeDir } = createTempGitWorkspace('berry-chain-s2a-', {
      'src/worker.mjs': "export function runWorker(id) { return `ok:${id}`; }\n",
      'src/queue.mjs': 'export const QUEUE_LIMIT = 10;\n',
      'tests/worker.test.mjs': WORKER_TEST,
    });

    const host = createChainTestHost();
    const service = apply(host.ctx, { dshHome, runAnalyzers: false });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-chain-s2a';
    const agent: DshAgent = { id: 'lead-s2a', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    const startReply = await host.runCommand('berry', '"Implement worker and queue"', execCtx);
    expect(parseJsonBody(await host.callBerryTool('berry_plan', {
      action: 'preflight', evidence: ['Fixture defines worker and queue write scope'], blockingQuestions: [],
    }, execCtx))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
    expect(startReply).toContain('Started T2 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    const lockRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Implement worker job runner' },
          { reqId: 'REQ-2', kind: 'REQ', statement: 'Implement queue limit constant' },
        ],
        units: [
          { unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Update worker', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/worker.mjs'] },
          { unitId: 'u-2', kind: 'task', seq: 2, wave: 1, title: 'Update queue', reqIds: ['REQ-2'], dependsOn: ['u-1'], allowedWriteGlobs: ['src/queue.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-worker', reqIds: ['REQ-1', 'REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/worker.test.mjs'], lockedTestPaths: ['tests/worker.test.mjs'] },
        ],
      },
      execCtx,
    );
    expect(lockRes.isError).toBe(false);
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);

    // 1) Default T2 Run denies terminal_open with FIREWALL_BLOCKED
    const ptyLeafSpy = vi.fn(async () => ({ isError: false, content: 'pty opened' }));
    const deniedPty = await host.dispatchTool('terminal_open', { terminal_id: 'pty-42' }, execCtx, ptyLeafSpy);
    expect(deniedPty.isError).toBe(true);
    const deniedPtyBody = parseJsonBody(deniedPty);
    expect(deniedPtyBody.blocked).toBe(true);
    expect((deniedPtyBody.info as { code?: string })?.code).toBe('FIREWALL_BLOCKED');
    expect(ptyLeafSpy).not.toHaveBeenCalled();
    expect(state.activeBackgroundWriters.get(runId)?.size ?? 0).toBe(0);

    // 2) With allowPersistentPtyAsWriter: true, terminal_open registers pty:<id> -> submit_unit returns BACKGROUND_JOB_ACTIVE -> job/settled clears -> submit_unit succeeds!
    const writeWorkerRes = await host.dispatchTool(
      'write',
      { file_path: 'src/worker.mjs' },
      execCtx,
      async () => {
        writeRepoFile(repoRoot, 'src/worker.mjs', "export function runWorker(id) {\n  return `ok:${id}`;\n}\n");
        return { isError: false, content: 'wrote src/worker.mjs' };
      },
    );
    expect(writeWorkerRes.isError).toBe(false);

    const ptyWriterDeps: FirewallBridgeDeps = {
      state,
      service,
      gitEngine: new GitWorkspaceEngine({ dshHome, homeDir }),
      dshHome,
      homeDir,
      allowPersistentPtyAsWriter: true,
    };
    const ptyAllowed = await evaluateToolPreExecute(
      { token: 'tok-pty-42', name: 'terminal_open', arguments: { terminal_id: 'pty-42' }, sessionId, cwd: repoRoot, agent },
      ptyWriterDeps,
    );
    expect(ptyAllowed).toBeUndefined();
    expect(state.activeBackgroundWriters.get(runId)?.has('pty:pty-42')).toBe(true);

    const blockedByPty = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/worker.mjs'] }, execCtx);
    expect(blockedByPty.isError).toBe(true);
    expect(parseJsonBody(blockedByPty)).toMatchObject({ ok: false, code: 'BACKGROUND_JOB_ACTIVE' });
    expect(String(parseJsonBody(blockedByPty).detail)).toContain('pty:pty-42');

    // Emit real session/event job/settled -> apply()'s built-in onJobSettled clears pty:pty-42
    host.emit('session/event', { type: 'job/settled', jobId: 'pty-42', sessionId } satisfies DshSessionEvent);
    expect(state.activeBackgroundWriters.get(runId)?.has('pty:pty-42')).toBe(false);

    const unblockedPtySubmit = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/worker.mjs'] }, execCtx);
    expect(unblockedPtySubmit.isError).toBe(false);
    expect(parseJsonBody(unblockedPtySubmit)).toMatchObject({ ok: true, unitId: 'u-1', unitStatus: 'done' });

    // 3) Repeat for bash with run_in_background: true -> registers bg:<token> -> BACKGROUND_JOB_ACTIVE -> job/settled clears -> submit_unit succeeds!
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).isError).toBe(false);
    const writeQueueRes = await host.dispatchTool(
      'write',
      { file_path: 'src/queue.mjs' },
      execCtx,
      async () => {
        writeRepoFile(repoRoot, 'src/queue.mjs', 'export const QUEUE_LIMIT = 32;\n');
        return { isError: false, content: 'wrote src/queue.mjs' };
      },
    );
    expect(writeQueueRes.isError).toBe(false);

    const bgToken = 'bg-job-77';
    const bgBashRes = await host.dispatchTool(
      'bash',
      { command: 'echo background-typecheck', run_in_background: true },
      execCtx,
      async () => ({ isError: false, content: `started ${bgToken}` }),
      bgToken,
    );
    expect(bgBashRes.isError).toBe(false);
    expect(state.activeBackgroundWriters.get(runId)?.has(`bg:${bgToken}`)).toBe(true);

    const blockedByBg = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/queue.mjs'] }, execCtx);
    expect(blockedByBg.isError).toBe(true);
    expect(parseJsonBody(blockedByBg)).toMatchObject({ ok: false, code: 'BACKGROUND_JOB_ACTIVE' });
    expect(String(parseJsonBody(blockedByBg).detail)).toContain(`bg:${bgToken}`);

    host.emit('session/event', { type: 'job/settled', jobId: bgToken, sessionId } satisfies DshSessionEvent);
    // V2-R04: job/settled reconciles asynchronously; the writer stays registered until reconciliation finishes.
    await vi.waitFor(() => expect(state.activeBackgroundWriters.get(runId)?.has(`bg:${bgToken}`)).toBe(false));

    const unblockedBgSubmit = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/queue.mjs'] }, execCtx);
    expect(unblockedBgSubmit.isError).toBe(false);
    expect(parseJsonBody(unblockedBgSubmit)).toMatchObject({ ok: true, unitId: 'u-2', unitStatus: 'done' });

    // Part B: Verify full attachFirewallPostExecBridge(..., { allowPersistentPtyAsWriter: true }) + attachSessionEventMeter hook chain end-to-end
    const ws2 = createTempGitWorkspace('berry-chain-s2b-', {
      'src/worker.mjs': "export function runWorker(id) { return `ok:${id}`; }\n",
      'tests/worker.test.mjs': WORKER_TEST,
    });
    const host2 = createChainTestHost();
    const state2 = new BerrycodeRuntimeState();
    openStates.push(state2);
    const service2 = new BerrycodeServiceImpl(state2);
    const meter2 = attachSessionEventMeter(host2.ctx, {
      resolveRunId: (sid) => state2.sessionToRun.get(state2.resolveRootSession(sid))?.runId ?? null,
      onJobSettled: (event) => {
        const jid = event.jobId ?? (typeof event.payload?.jobId === 'string' ? event.payload.jobId : '');
        const keys = jid ? [jid, `bg:${jid}`, `pty:${jid}`] : [];
        for (const writers of state2.activeBackgroundWriters.values()) for (const k of keys) writers.delete(k);
      },
    });
    const fw2 = attachFirewallPostExecBridge(host2.ctx, {
      state: state2,
      service: service2,
      gitEngine: new GitWorkspaceEngine({ dshHome: ws2.dshHome, homeDir: ws2.homeDir }),
      dshHome: ws2.dshHome,
      homeDir: ws2.homeDir,
      allowPersistentPtyAsWriter: true,
    });
    const offTools2 = registerBerryTools(host2.ctx, service2, state2, { runAnalyzers: false });
    const offCmds2 = registerBerryCommands(host2.ctx, service2, state2, { dshHome: ws2.dshHome, runAnalyzers: false });
    try {
      const s2 = 'sess-chain-s2b';
      const a2: DshAgent = { id: 'lead-s2b', sessionId: s2, workspaceRoot: ws2.repoRoot, cwd: ws2.repoRoot };
      const ctx2: ExecContext = { sessionId: s2, workspaceRoot: ws2.repoRoot, agent: a2 };
      expect(await host2.runCommand('berry', '"PTY bridge E2E"', ctx2)).toContain('Started T2 run');
      expect(parseJsonBody(await host2.callBerryTool('berry_plan', {
        action: 'preflight', evidence: ['Fixture defines the persistent PTY write scope'], blockingQuestions: [],
      }, ctx2))).toMatchObject({ ok: true, clarification: { status: 'closed' } });
      const run2Id = state2.stores.get(ws2.repoRoot)!.getActiveRun(ws2.repoRoot)!.runId;
      expect(
        (
          await host2.callBerryTool(
            'berry_plan',
            {
              action: 'lock_plan',
              reqs: [{ reqId: 'REQ-1', kind: 'REQ', statement: 'Worker runs' }],
              units: [{ unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Worker', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/worker.mjs'] }],
              oracles: [{ oracleId: 'orc-1', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/worker.test.mjs'], lockedTestPaths: ['tests/worker.test.mjs'] }],
            },
            ctx2,
          )
        ).isError,
      ).toBe(false);
      expect((await host2.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, ctx2)).isError).toBe(false);
      writeRepoFile(ws2.repoRoot, 'src/worker.mjs', "export function runWorker(id) {\n  return `ok:${id}`;\n}\n");

      const ptyOpen2 = await host2.dispatchTool('terminal_open', { terminal_id: 'pty-bridge-9' }, ctx2, async () => ({ isError: false, content: 'opened' }));
      expect(ptyOpen2.isError).toBe(false);
      expect(state2.activeBackgroundWriters.get(run2Id)?.has('pty:pty-bridge-9')).toBe(true);

      const blocked2 = await host2.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/worker.mjs'] }, ctx2);
      expect(blocked2.isError).toBe(true);
      expect(parseJsonBody(blocked2)).toMatchObject({ ok: false, code: 'BACKGROUND_JOB_ACTIVE' });

      host2.emit('session/event', { type: 'job/settled', jobId: 'pty-bridge-9', sessionId: s2 } satisfies DshSessionEvent);
      const passed2 = await host2.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/worker.mjs'] }, ctx2);
      expect(passed2.isError).toBe(false);
      expect(parseJsonBody(passed2)).toMatchObject({ ok: true, unitId: 'u-1', unitStatus: 'done' });
    } finally {
      offCmds2();
      offTools2();
      fw2.dispose();
      meter2.dispose();
    }
  });

  it('Scenario 3: 20-commit Git co-change + 3-hop Curia Superseded-by chain + FTS5 + opt-in .berrycode/specs/ prewarmer stress under 2000ms and strict byte caps', async () => {
    const { root, repoRoot } = createTempGitWorkspace('berry-chain-s3-', {
      'src/checkout.mjs': 'export function runCheckout(cart) { return cart; }\n',
      'src/pricing.mjs': 'export function computePrice(items) { return items.length; }\n',
      'src/tax.mjs': 'export function computeTax(amount) { return amount * 0.1; }\n',
      'src/unrelated.mjs': 'export const UNRELATED_REV = 0;\n',
      'docs/BILLING_V1.md': [
        '# Billing Standard v1',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-01-10',
        'Version: 1.0.0',
        'Superseded-by: [BILLING_V2.md](./BILLING_V2.md)',
        '',
      ].join('\n'),
      'docs/BILLING_V2.md': [
        '# Billing Standard v2',
        '',
        'Type: standard',
        'Status: superseded',
        'Updated: 2026-06-15',
        'Version: 2.0.0',
        'Superseded-by: ./BILLING_V3.md',
        '',
      ].join('\n'),
      'docs/BILLING_V3.md': [
        '# Billing Standard v3',
        '',
        'Type: standard',
        'Status: current',
        'Updated: 2026-11-28',
        'Version: 3.0.0',
        '',
      ].join('\n'),
      'docs/BILLING_ARCHIVED.md': [
        '# Billing Legacy Archive',
        '',
        'Type: standard',
        'Status: historical',
        'Updated: 2025-05-01',
        'Version: 0.9.0',
        'Archived: 2026-01-01',
        '',
      ].join('\n'),
      '.berrycode/specs/billing.md': '# Billing Opt-In Spec\n\nAll monetary calculations use integer minor units.\n',
    });

    // Build 19 additional commits (total = 20 commits):
    // - 14 commits co-change src/checkout.mjs with src/pricing.mjs (10 of those also co-change src/tax.mjs)
    // - 5 commits touch only src/unrelated.mjs (must not pollute checkout co-change hints)
    for (let i = 1; i <= 14; i += 1) {
      writeRepoFile(repoRoot, 'src/checkout.mjs', `export function runCheckout(cart) { return cart + ${i}; }\n`);
      writeRepoFile(repoRoot, 'src/pricing.mjs', `export function computePrice(items) { return items.length + ${i}; }\n`);
      const files = ['src/checkout.mjs', 'src/pricing.mjs'];
      if (i <= 10) {
        writeRepoFile(repoRoot, 'src/tax.mjs', `export function computeTax(amount) { return amount * 0.1 + ${i}; }\n`);
        files.push('src/tax.mjs');
      }
      gitRun(repoRoot, ['add', ...files]);
      gitRun(repoRoot, ['commit', '-m', `feat(billing): checkout iteration ${i}`]);
    }
    for (let i = 1; i <= 5; i += 1) {
      writeRepoFile(repoRoot, 'src/unrelated.mjs', `export const UNRELATED_REV = ${i};\n`);
      gitRun(repoRoot, ['add', 'src/unrelated.mjs']);
      gitRun(repoRoot, ['commit', '-m', `chore(unrelated): bump ${i}`]);
    }
    expect(Number(gitRun(repoRoot, ['rev-list', '--count', 'HEAD']))).toBe(20);

    const store = SqliteStateStore.open({ dbPath: join(root, 'state.db') });
    openStores.push(store);
    const engine = new ContextPrewarmerEngine({ store, workspaceRoot: repoRoot });

    // Seed 20 shared_primitive notes (deliberately > 1,200 B total so REUSE_CATALOG_MAX_BYTES cap is actively tested)
    for (let i = 1; i <= 20; i += 1) {
      const idx = String(i).padStart(2, '0');
      store.upsertLedgerNote(repoRoot, {
        noteId: `sp-billing-${idx}`,
        kind: 'shared_primitive',
        scopePath: `src/shared/prim-${idx}.mjs`,
        title: `billingPrimitive_${idx}`,
        summary: `export function billingPrimitive_${idx}(cart, currency, region) // shared helper #${idx}`,
        status: 'active',
      });
    }

    // Seed 10 decision/debt notes (3 relevant to checkout/billing for FTS5 retrieval + 7 unrelated domain notes)
    const domainNotes: ReadonlyArray<{
      readonly id: string;
      readonly kind: 'decision' | 'debt';
      readonly scope: string;
      readonly title: string;
      readonly summary: string;
    }> = [
      { id: 'dec-01', kind: 'decision', scope: 'src/checkout.mjs', title: 'Checkout rounding rule', summary: 'Use banker rounding in checkout billing totals.' },
      { id: 'debt-02', kind: 'debt', scope: 'src/pricing.mjs', title: 'Checkout coupon cache', summary: 'Replace in-memory checkout coupon map with LRU.' },
      { id: 'dec-03', kind: 'decision', scope: 'src/tax.mjs', title: 'Billing tax jurisdiction', summary: 'Resolve billing tax rate before checkout capture.' },
      { id: 'dec-04', kind: 'decision', scope: 'src/shipping.mjs', title: 'Carrier retry backoff', summary: 'Use exponential backoff for carrier webhook.' },
      { id: 'debt-05', kind: 'debt', scope: 'src/auth.mjs', title: 'Legacy OAuth shim', summary: 'Retire v1 OAuth adapter after client migration.' },
      { id: 'dec-06', kind: 'decision', scope: 'src/inventory.mjs', title: 'Stock reservation TTL', summary: 'Hold warehouse reservation slots for 15 minutes.' },
      { id: 'debt-07', kind: 'debt', scope: 'src/notify.mjs', title: 'SMTP pool warmups', summary: 'Switch email relay queue to pooled connections.' },
      { id: 'dec-08', kind: 'decision', scope: 'src/analytics.mjs', title: 'Event batching window', summary: 'Flush telemetry batches every 5 seconds.' },
      { id: 'debt-09', kind: 'debt', scope: 'src/search.mjs', title: 'Stemming tokenizer swap', summary: 'Upgrade catalog search stemmer in Q3.' },
      { id: 'dec-10', kind: 'decision', scope: 'src/webhook.mjs', title: 'Signature replay window', summary: 'Reject signed webhook payloads older than 5m.' },
    ];
    for (const n of domainNotes) {
      store.upsertLedgerNote(repoRoot, {
        noteId: n.id,
        kind: n.kind,
        scopePath: n.scope,
        title: n.title,
        summary: n.summary,
        status: 'active',
      });
    }

    const t0 = performance.now();
    const pack = await engine.buildSubagentPack({
      repoRoot,
      runId: 'run-prewarm-s3',
      unitId: 'unit-checkout-billing',
      targetPaths: ['src/checkout.mjs'],
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(evalPerfBudget(200));
    expect(pack.totalBytes).toBeLessThanOrEqual(PREWARM_PACK_MAX_BYTES);
    expect(pack.totalBytes).toBe(Buffer.byteLength(JSON.stringify(pack), 'utf8'));

    // Channel 1: Living Reuse Catalog capped strictly <= 1,200 B even with 20 seeded primitives
    expect(pack.reuseCatalog.length).toBeGreaterThan(0);
    expect(capsuleBytes(pack.reuseCatalog)).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
    expect(Buffer.byteLength(pack.reuseCatalog, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);

    // Channel 2: Neighbor exports
    expect(pack.neighborExports).toContain('src/checkout.mjs');
    expect(pack.neighborExports).toContain('runCheckout');

    // Channel 3: 20-commit co-change history includes src/pricing.mjs (top-ranked) & src/tax.mjs, excludes unrelated.mjs
    expect(pack.coChangeHints[0]).toBe('src/pricing.mjs');
    expect(pack.coChangeHints).toContain('src/pricing.mjs');
    expect(pack.coChangeHints).toContain('src/tax.mjs');
    expect(pack.coChangeHints).not.toContain('src/unrelated.mjs');
    expect(pack.coChangeHints).not.toContain('src/checkout.mjs');

    // Channel 4: FTS5 relevant notes + Curia 3-hop chain resolves ONLY V3 + opt-in .berrycode/specs/billing.md
    expect(pack.relevantNotes.length).toBeGreaterThan(0);
    expect(pack.relevantNotes.some((n) => n.includes('Checkout rounding rule') || n.includes('Billing tax jurisdiction'))).toBe(true);
    expect(pack.curiaActivePointers).toEqual([
      'docs/BILLING_V3.md (standard v3.0.0)',
      '.berrycode/specs/billing.md (opt-in spec)',
    ]);
    expect(pack.curiaActivePointers.some((p) => /BILLING_V1|BILLING_V2|ARCHIVED/.test(p))).toBe(false);
    expect(store.assertIntegritySentinel()).toEqual({ ok: true });
  });

  it('Scenario 4: full T3 lifecycle exercises all 6 audit event kinds -> verifyEventHashChain ok -> /berry export --curia -> real check-docs.mjs --strict passes with 0 warnings', async () => {
    expect(existsSync(CHECK_DOCS_SRC)).toBe(true);

    const { repoRoot, dshHome } = createTempGitWorkspace('berry-chain-s4-', {
      'src/gateway.mjs': 'export function charge(amount) {\n  return { ok: true, amount };\n}\n',
      'legacy/old-adapter.mjs': 'export const LEGACY = true;\n',
      'tests/gateway.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        '',
        "test('charge validates idempotency key and returns ok', async () => {",
        "  const { charge } = await import(new URL('../src/gateway.mjs', import.meta.url).href);",
        "  const res = charge(250, 'idem-key-1');",
        '  assert.equal(res.ok, true);',
        "  assert.equal(res.idempotencyKey, 'idem-key-1');",
        '});',
        '',
      ].join('\n'),
    });

    const host = createChainTestHost();
    apply(host.ctx, { dshHome, runAnalyzers: false });
    const state = acquireRetainedState(pluginName).state;
    const sessionId = 'sess-chain-s4';
    const agent: DshAgent = { id: 'lead-s4', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    const execCtx: ExecContext = { sessionId, workspaceRoot: repoRoot, agent };

    // 1) Start T3 run -> emits transition (IDLE -> SCOPING)
    const startReply = await host.runCommand('berry', 'ultracode "Ship audited payment gateway" --budget 15 --hours 2', execCtx);
    expect(startReply).toContain('Started T3 run');
    const store = state.stores.get(repoRoot)!;
    const runId = store.getActiveRun(repoRoot)!.runId;

    let preflightInvocation = 0;
    host.setWorkflowHandler(async () => {
      const invocation = ++preflightInvocation;
      for (let i = 1; i <= 3; i += 1) {
        host.emit('session/event', { type: 'tool/executed', agentId: `pf-crosstoola983-reader-${invocation}-${i}`, toolName: 'read', payload: { callId: `pf-crosstoola983-read-${invocation}-${i}` } });
      }
      return {
        id: `wf-preflight-s4-${invocation}`,
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: 'Payment gateway module at src/gateway.mjs with node:test oracle.',
          candidateRequirements: [{ id: 'REQ-1', kind: 'REQ', statement: 'Implement payment charge handler', source: 'objective' }],
          autoResolvedDecisions: [{ topic: 'Test runner', decision: 'node --test', evidence: 'tests/gateway.test.mjs:1' }],
          blockingQuestions: [],
        }),
      };
    });
    expect(parseJsonBody(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)))
      .toMatchObject({ ok: true, workflowId: 'wf-preflight-s4-1', clarification: { status: 'record' } });
    expect(parseJsonBody(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx)))
      .toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // 3) Lock initial plan -> emits transition (SCOPING -> EXECUTING)
    const lock1 = await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-1', kind: 'REQ', statement: 'Implement payment charge handler in src/gateway.mjs' },
          { reqId: 'NG-1', kind: 'NG', statement: 'Do not modify legacy directory', forbiddenGlobs: ['legacy/**'] },
        ],
        units: [
          { unitId: 'u-1', kind: 'task', seq: 1, wave: 1, title: 'Implement charge handler', reqIds: ['REQ-1'], dependsOn: [], allowedWriteGlobs: ['src/gateway.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-gateway', reqIds: ['REQ-1'], kind: 'unit', argv: ['node', '--test', 'tests/gateway.test.mjs'], lockedTestPaths: ['tests/gateway.test.mjs'] },
        ],
      },
      execCtx,
    );
    expect(lock1.isError).toBe(false);

    // 4) Claim unit -> emits checkpoint
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(false);

    // 5) Record ruling precedent -> emits ruling
    const rulingRes = await host.callBerryTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: 'src/gateway.mjs',
        title: 'Idempotency header contract',
        summary: 'Require non-empty idempotencyKey argument on every charge call.',
      },
      execCtx,
    );
    expect(rulingRes.isError).toBe(false);

    // 6) Record tech debt note -> emits checkpoint (active debt without exceeded ceiling so closeout stays clean)
    const debtRes = await host.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'src/gateway.mjs',
        title: 'Retry queue extraction',
        summary: 'Extract async retry backoff queue once payment volume exceeds 500 RPS.',
        ceiling: '500 RPS gateway traffic',
        maxFileLoc: 200,
        upgradePlan: 'Split retry queue into dedicated worker module in next sprint.',
      },
      execCtx,
    );
    expect(debtRes.isError).toBe(false);

    // 7) Trigger real post-dispatch rollback -> emits firewall_block
    const sneakyPath = join(repoRoot, 'legacy/sneaky-bypass.mjs');
    const fwRes = await host.dispatchTool(
      'bash',
      { command: 'echo touching forbidden legacy dir' },
      execCtx,
      async () => {
        writeRepoFile(repoRoot, 'legacy/sneaky-bypass.mjs', 'export const bypass = true;\n');
        return { isError: false, content: 'done' };
      },
    );
    expect(fwRes.isError).toBe(true);
    expect(String(fwRes.content)).toContain('legacy/sneaky-bypass.mjs');
    expect(existsSync(sneakyPath)).toBe(false);

    // 8) Human-authorized amendment -> emits amendment + transition (EXECUTING -> SCOPING) + A3 assessment
    const amendCmd = await host.runCommand('berry', 'amend Require idempotencyKey parameter on charge', execCtx);
    expect(amendCmd).toContain('Human amend token issued');
    const amendRes = await host.callBerryTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Ship audited payment gateway with idempotency key validation',
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Validate idempotencyKey in src/gateway.mjs' }],
        impactedUnitIds: ['u-1'],
      },
      execCtx,
    );
    expect(amendRes.isError).toBe(false);
    expect(parseJsonBody(amendRes)).toMatchObject({ ok: true, state: 'SCOPING', objectiveRevision: 2 });

    // The amended objective must be reviewed in revision 2, not inherited from revision 1.
    const revisedPlan = {
      action: 'lock_plan',
      units: [
        {
          unitId: 'u-2',
          kind: 'task',
          seq: 2,
          wave: 1,
          title: 'Implement charge handler with idempotencyKey',
          reqIds: ['REQ-1', 'AMD-1'],
          dependsOn: [],
          allowedWriteGlobs: ['src/gateway.mjs'],
        },
      ],
      oracles: [
        {
          oracleId: 'orc-gateway',
          reqIds: ['REQ-1', 'AMD-1'],
          kind: 'unit',
          argv: ['node', '--test', 'tests/gateway.test.mjs'],
          lockedTestPaths: ['tests/gateway.test.mjs'],
        },
      ],
    };
    const staleLock = await host.callBerryTool('berry_plan', revisedPlan, execCtx);
    expect(staleLock.isError).toBe(true);
    expect(parseJsonBody(staleLock)).toMatchObject({ ok: false, code: 'GUARD_BLOCKED', detail: expect.stringMatching(/current revision clarification/i) });

    expect(parseJsonBody(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx)))
      .toMatchObject({ ok: true, workflowId: 'wf-preflight-s4-2', clarification: { status: 'record' } });
    expect(parseJsonBody(await host.callBerryTool('berry_plan', { action: 'record_clarification' }, execCtx)))
      .toMatchObject({ ok: true, clarification: { status: 'closed' } });

    // Re-lock updated plan with replacement unit u-2 covering REQ-1 and AMD-1.
    const lock2 = await host.callBerryTool('berry_plan', revisedPlan, execCtx);
    expect(lock2.isError, lock2.content).toBe(false);

    // 9) Execute u-2, write real implementation, verify with real node --test oracle -> emits verification + transition
    expect((await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).isError).toBe(false);
    const writeGateway = await host.dispatchTool(
      'write',
      { file_path: 'src/gateway.mjs' },
      execCtx,
      async () => {
        writeRepoFile(
          repoRoot,
          'src/gateway.mjs',
          [
            'export function charge(amount, idempotencyKey) {',
            "  if (!idempotencyKey) throw new Error('Missing idempotencyKey');",
            '  return { ok: true, amount, idempotencyKey };',
            '}',
            '',
          ].join('\n'),
        );
        return { isError: false, content: 'wrote src/gateway.mjs' };
      },
    );
    expect(writeGateway.isError).toBe(false);

    const submitRes = await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/gateway.mjs'] }, execCtx);
    expect(submitRes.isError).toBe(false);
    expect(parseJsonBody(submitRes)).toMatchObject({ ok: true, unitId: 'u-2', unitStatus: 'done' });

    // 10) Host-attested final_100pct assessment passing P1-P4 -> emits assessment, then close -> IDLE (completed)
    host.setWorkflowHandler(async () => {
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 's4-1' } } satisfies DshSessionEvent);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 's4-2' } } satisfies DshSessionEvent);
      return {
        id: 'wf-final-s4',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/gateway.mjs:1', evidenceSymbol: 'idempotencyKey', gap: '' },
            { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'src/gateway.mjs:2', evidenceSymbol: 'idempotencyKey', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    const finalAssess = await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
    expect(finalAssess.isError).toBe(false);
    expect(parseJsonBody(finalAssess)).toMatchObject({ ok: true, verdict: 'READY_FOR_100PCT_CLOSEOUT' });

    const closeRes = await host.callBerryTool('berry_step', { action: 'close', finalSummary: 'Audited payment gateway shipped.' }, execCtx);
    expect(closeRes.isError).toBe(false);
    expect(parseJsonBody(closeRes)).toMatchObject({ ok: true, state: 'IDLE', outcome: 'completed' });

    // 11) Verify complete audit event trail and SHA-256 hash chain
    const events = store.listEvents(runId);
    const eventKinds = new Set(events.map((e) => e.kind));
    for (const requiredKind of ['transition', 'assessment', 'checkpoint', 'firewall_block', 'amendment', 'ruling']) {
      expect(eventKinds.has(requiredKind), `missing event kind: ${requiredKind}`).toBe(true);
    }
    const chainCheck = verifyEventHashChain(events);
    expect(chainCheck.ok).toBe(true);
    if (chainCheck.ok) {
      expect(chainCheck.headHash).toMatch(/^[0-9a-f]{64}$/);
    }

    // 12) Export JSON + Markdown + Curia report/note via /berry export --curia (delegates to exportFlightReport)
    const curiaReportPath = await host.runCommand('berry', 'export --curia', execCtx);
    expect(existsSync(curiaReportPath)).toBe(true);
    expect(curiaReportPath).toContain(join(repoRoot, '.agents', 'research'));

    const exportDir = join(dshHome, 'berrycode', 'exports');
    const jsonPath = join(exportDir, `${runId}.json`);
    const mdPath = join(exportDir, `${runId}.md`);
    const curiaNotePath = curiaReportPath.replace(`${join('.agents', 'research')}`, `${join('.agents', 'notes', 'implemented')}`);
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);
    expect(existsSync(curiaNotePath)).toBe(true);

    const exportedJson = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
      readonly run: { readonly state: string; readonly outcome: string };
      readonly eventChain: { readonly valid: boolean; readonly count: number; readonly headHash: string | null };
      readonly events: ReadonlyArray<{ readonly kind: string }>;
    };
    expect(exportedJson.run.state).toBe('IDLE');
    expect(exportedJson.run.outcome).toBe('completed');
    expect(exportedJson.eventChain.valid).toBe(true);
    expect(exportedJson.eventChain.count).toBe(events.length);
    const exportedKinds = new Set(exportedJson.events.map((e) => e.kind));
    for (const requiredKind of ['transition', 'assessment', 'checkpoint', 'firewall_block', 'amendment', 'ruling']) {
      expect(exportedKinds.has(requiredKind)).toBe(true);
    }
    expect(readFileSync(mdPath, 'utf8')).toContain('VALID');

    // 13) Run real .agents/tools/check-docs.mjs --strict against exported Curia report + note -> exit 0, 0 warnings!
    const checkDocsDst = join(repoRoot, '.agents', 'tools', 'check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    const check = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(check.status, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`).toBe(0);
    expect(check.stdout).toContain('检查 2 篇 / 告警 0 条');
    expect(check.stderr.trim()).toBe('');
  }, Math.round(harnessBudget(20000)));
});
