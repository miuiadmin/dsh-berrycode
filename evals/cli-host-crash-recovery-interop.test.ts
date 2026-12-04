import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DshPreStepDecision, DshPreStepPayload } from '../packages/dsh-host/src/index.js';
import type { ClarificationView } from '../packages/dsh-host/src/tiered-clarification.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST_BUNDLE_PATH = join(REPO_ROOT, 'packages', 'dsh-host', 'lib', 'index.js');
const CLI_BIN_PATH = join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js');
const CHECK_DOCS_PATH = join(REPO_ROOT, 'evals', 'fixtures', 'check-docs.mjs');

interface MockAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
}

interface MockExecCtx {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly agent: MockAgent;
}

interface MockToolResult {
  readonly isError?: boolean;
  readonly content: string;
}

interface MockToolDef {
  readonly name: string;
  readonly when?: (agent?: MockAgent) => boolean;
  readonly execute: (
    args: Record<string, unknown>,
    exec: Record<string, unknown>,
  ) => Promise<MockToolResult>;
}

interface MockCommandDef {
  readonly name: string;
  readonly execute: (execCtx: MockExecCtx, args: string) => Promise<string>;
  readonly handler?: (inv: Record<string, unknown>) => Promise<{
    readonly kind: string;
    readonly text: string;
    readonly ok: boolean;
  }>;
}

interface WorkflowStartOpts {
  readonly script: string;
  readonly meta?: Record<string, unknown>;
  readonly args?: Record<string, unknown>;
  readonly cwd?: string;
}

interface WorkflowRunHandle {
  readonly id: string;
  readonly agentsStarted: number;
  readonly result: Promise<unknown>;
}

interface CompiledHostStore {
  readonly dbPath: string;
  readonly getActiveRun: (workspaceRoot: string) => { readonly runId: string; readonly state: string } | null;
  readonly updateRunFields: (runId: string, fields: Record<string, unknown>) => void;
  readonly runInShortTx: <T>(fn: (tx: { readonly getRun: (id: string) => { readonly state: string } | null }) => T) => T;
}

interface CompiledHostService {
  readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly disposeAllStores: () => void;
}

interface CompiledHostModule {
  readonly name: string;
  readonly provide: readonly string[];
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly PREFLIGHT_WORKFLOW_SCRIPT: string;
  readonly PREFLIGHT_WORKFLOW_META: Record<string, unknown>;
  readonly ASSESSMENT_WORKFLOW_SCRIPT: string;
  readonly ASSESSMENT_WORKFLOW_META: Record<string, unknown>;
  readonly apply: (
    ctx: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => CompiledHostService;
  readonly acquireRetainedState: (pluginName: string) => { readonly state: CompiledHostState };
  readonly isHostAttestedWorkflowId: (state: unknown, runId: string, workflowId: string) => boolean;
  readonly executeBerryCommand: (
    rawInput: string,
    ctx: { readonly sessionId: string; readonly workspaceRoot: string; readonly agent?: MockAgent },
    deps: {
      readonly state: CompiledHostState;
      readonly service: CompiledHostService;
      readonly config?: Record<string, unknown>;
    },
  ) => Promise<{ readonly ok: boolean; readonly text: string; readonly code?: string }>;
}

interface CliRunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ExportJsonOutput {
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly curiaReportPath: string | null;
  readonly curiaNotePath: string | null;
  readonly durationMs: number;
  readonly eventChainValid: boolean;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  }).trim();
}

function parseToolJson<T>(res: MockToolResult): T {
  return JSON.parse(res.content) as T;
}

function invokeCompiledCli(
  args: readonly string[],
  cwd: string,
  dshHome: string,
  timeoutMs = 20_000,
): CliRunResult {
  const proc = spawnSync(process.execPath, ['--no-warnings', CLI_BIN_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
    },
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (proc.error) {
    throw proc.error;
  }
  expect(proc.signal, `Compiled CLI killed by signal for args [${args.join(' ')}]`).toBeNull();
  return {
    status: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

function resetRetainedBucket(mod: CompiledHostModule | undefined): void {
  if (!mod) return;
  const retainerMap = (
    globalThis as Record<
      symbol,
      Map<string, { readonly state?: { readonly disposeAllStores?: () => void } }> | undefined
    >
  )[mod.HMR_RETAINER_SYMBOL];
  const bucket = retainerMap?.get(mod.name);
  bucket?.state?.disposeAllStores?.();
  retainerMap?.delete(mod.name);
}

function createCompiledHostHarness() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: MockToolDef; when?: (agent?: MockAgent) => boolean }>();
  const commandsMap = new Map<string, MockCommandDef>();
  const guards: Array<(exec: Record<string, unknown>) => { reason?: string; info?: unknown } | undefined> = [];
  const cleanups: Array<() => void> = [];
  let tokenSeq = 0;

  let workflowHandler: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle = () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services: Record<string, unknown> = {
    agents: {
      get: () => undefined,
      list: () => [],
      bySession: () => undefined,
    },
    systemPrompt: {
      context: () => () => {},
    },
    sessionProjections: {
      register: () => () => {},
      appendPluginRecord: () => {},
    },
    goals: {
      create: async (opts: { readonly objective: string }) => ({
        id: 'goal-cli-host-interop',
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: {
      start: (opts: WorkflowStartOpts) => workflowHandler(opts),
    },
    commands: {
      register: (def: MockCommandDef) => {
        commandsMap.set(def.name, def);
        return () => {
          commandsMap.delete(def.name);
        };
      },
    },
    tools: {
      register: (def: MockToolDef, options?: { readonly when?: (agent?: MockAgent) => boolean }) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => {
          toolsMap.delete(def.name);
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

  const ctx: Record<string, unknown> = {
    ...services,
    get: (svcName: string) => services[svcName],
    provide: (svcName: string, val: unknown) => {
      services[svcName] = val;
    },
    inject: (deps: readonly string[], cb: (subCtx: Record<string, unknown>) => void) => {
      if (deps.every((d) => d in services)) {
        void cb(ctx);
      }
      return () => {};
    },
    on: (event: string, fn: (...args: unknown[]) => unknown, opts?: { readonly prepend?: boolean }) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const idx = cur ? cur.indexOf(fn) : -1;
        if (idx >= 0) cur!.splice(idx, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function dispatch(
    exec: Record<string, unknown>,
    leaf: () => Promise<MockToolResult> | MockToolResult,
  ): Promise<MockToolResult> {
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
    const next = async (): Promise<MockToolResult> => {
      if (idx < middlewares.length) {
        return (await middlewares[idx++]!(exec, next)) as MockToolResult;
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
    ctx,
    setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle): void => {
      workflowHandler = fn;
    },
    emit: (event: string, ...args: unknown[]): void => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    runCommand: async (cmdName: string, args: string, execCtx: MockExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    invokeCommandHandler: async (
      cmdName: string,
      args: string,
      execCtx: MockExecCtx,
    ): Promise<{ readonly kind: string; readonly text: string; readonly ok: boolean }> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd?.handler) throw new Error(`Command handler not registered: ${cmdName}`);
      return cmd.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
        args,
      });
    },
    callTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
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
    callToolDirect: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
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
      return entry.def.execute(args, exec);
    },
    dispatchWriteTool: async (
      relPath: string,
      content: string,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispatchAskUserTool: async (
      result: MockToolResult,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'ask_user_question',
        arguments: {},
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => result);
    },
    dispatchHumanClarificationReply: async (text: string, execCtx: MockExecCtx): Promise<DshPreStepDecision> => {
      const payload: DshPreStepPayload = {
        agent: execCtx.agent, turn: 2, step: 1,
        messages: [{
          id: 'human-clarification-reply', role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text }],
        }],
      };
      const hooks = [...(listeners.get('agent/pre-step') ?? [])] as Array<
        (input: DshPreStepPayload, next: () => Promise<DshPreStepDecision>) => Promise<DshPreStepDecision>
      >;
      const next = async (): Promise<DshPreStepDecision> => {
        const hook = hooks.shift();
        return hook ? hook(payload, next) : { kind: 'enter', messages: payload.messages };
      };
      return next();
    },
    dispose: (): void => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}

describe('Compiled CLI <-> Host Crash Recovery & Symmetric Tamper Interoperability', () => {
  it(
    'Scenario 1: Host SIGKILL crash -> CLI status + rollback -> cold host /berry resume -> P1-P4 closeout -> CLI export --json --curia + check-docs --strict',
    async () => {
      expect(existsSync(HOST_BUNDLE_PATH), `Missing compiled host bundle: ${HOST_BUNDLE_PATH}`).toBe(true);
      expect(existsSync(CLI_BIN_PATH), `Missing compiled CLI bundle: ${CLI_BIN_PATH}`).toBe(true);
      expect(existsSync(CHECK_DOCS_PATH), `Missing Curia doc checker: ${CHECK_DOCS_PATH}`).toBe(true);

      const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-cli-host-crash-s1-')));
      const repoRoot = join(tmpRoot, 'repo');
      const dshHome = join(tmpRoot, 'dsh-home');

      const BASELINE_ENGINE = [
        'export function computeScore() {',
        '  return 0;',
        '}',
        '',
      ].join('\n');
      const HUMAN_DESIGN_WIP = [
        '# Engine Design Notes',
        '',
        'Pre-crash human design notes in notes/design.md that must survive SIGKILL, CLI rollback, and host resume.',
        '',
      ].join('\n');

      let hostMod: CompiledHostModule | undefined;
      let initialHost: ReturnType<typeof createCompiledHostHarness> | undefined;
      let restartedHost: ReturnType<typeof createCompiledHostHarness> | undefined;

      try {
        expect(tmpRoot.startsWith(REPO_ROOT)).toBe(false);
        mkdirSync(join(repoRoot, 'src'), { recursive: true });
        mkdirSync(join(repoRoot, 'tests'), { recursive: true });
        mkdirSync(dshHome, { recursive: true });

        writeFileSync(join(repoRoot, 'src', 'engine.mjs'), BASELINE_ENGINE, 'utf8');
        writeFileSync(
          join(repoRoot, 'tests', 'engine.test.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import test from 'node:test';",
            '',
            "test('computeScore sums weighted metrics and clamps at zero', async () => {",
            "  const { computeScore } = await import(new URL('../src/engine.mjs', import.meta.url));",
            '  assert.equal(computeScore([{ value: 10, weight: 2 }, { value: 5, weight: 1 }]), 25);',
            '  assert.equal(computeScore([{ value: -4, weight: 2 }]), 0);',
            '  assert.equal(computeScore([]), 0);',
            '});',
            '',
          ].join('\n'),
          'utf8',
        );

        gitSync(repoRoot, ['init', '-b', 'main']);
        gitSync(repoRoot, ['config', 'user.name', 'Berry Interop Test']);
        gitSync(repoRoot, ['config', 'user.email', 'interop@berrycode.local']);
        gitSync(repoRoot, ['add', '-A']);
        gitSync(repoRoot, ['commit', '-m', 'chore: seed crash-recovery interop fixture']);
        const headShaBefore = gitSync(repoRoot, ['rev-parse', 'HEAD']);

        // 1. Boot REAL compiled packages/dsh-host/lib/index.js and start a T3 UltraCode run
        hostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
        resetRetainedBucket(hostMod);

        initialHost = createCompiledHostHarness();
        const initialService = hostMod.apply(initialHost.ctx, { dshHome });
        const initialState = hostMod.acquireRetainedState(hostMod.name).state;
        const initialSession = 'sess-crash-interop-initial';
        const initialExec: MockExecCtx = {
          sessionId: initialSession,
          workspaceRoot: repoRoot,
          agent: { id: 'lead-initial', sessionId: initialSession, workspaceRoot: repoRoot, cwd: repoRoot },
        };

        const startReply = await initialHost.runCommand(
          'berry',
          'ultracode "Implement weighted scoring engine in src/engine.mjs" --budget 12 --hours 2',
          initialExec,
        );
        expect(startReply).toContain('Started T3 run');

        const initialSummary = initialService.getActiveRunSummary(initialSession);
        expect(initialSummary).not.toBeNull();
        const runId = String(initialSummary!.runId);
        expect(initialSummary!.tier).toBe(3);
        expect(initialSummary!.state).toBe('SCOPING');

        // Preflight -> Clarification -> lock_plan
        initialHost.setWorkflowHandler(async (opts) => {
          expect(opts.script).toBe(hostMod!.PREFLIGHT_WORKFLOW_SCRIPT);
          expect(opts.meta).toEqual(hostMod!.PREFLIGHT_WORKFLOW_META);
          for (let i = 1; i <= 3; i += 1) {
            initialHost.emit('session/event', { type: 'tool/executed', agentId: `pf-clihostcra513-reader-${i}`, toolName: 'read', payload: { callId: `pf-clihostcra513-read-${i}` } });
          }
          return {
            id: 'wf-preflight-crash-interop',
            agentsStarted: 4,
            result: Promise.resolve({
              codebaseSummary: 'ESM scoring engine in src/engine.mjs verified by tests/engine.test.mjs.',
              candidateRequirements: [
                {
                  id: 'REQ-1',
                  kind: 'REQ',
                  statement: 'Implement computeScore(metrics) in src/engine.mjs summing value * weight clamped >= 0',
                  source: 'objective',
                },
              ],
              autoResolvedDecisions: [
                { topic: 'Test runner', decision: 'Use node --test', evidence: 'tests/engine.test.mjs:1' },
              ],
              blockingQuestions: [
                {
                  id: 'Q1',
                  header: 'Negative Floor',
                  question: 'Should negative weighted sums clamp to zero?',
                  recommendedOptionId: 'A',
                  options: [
                    { id: 'A', label: 'Yes', description: 'Clamp negative totals to 0' },
                    { id: 'B', label: 'No', description: 'Return signed total' },
                  ],
                },
              ],
            }),
          };
        });

        const preflightRes = await initialHost.callTool('berry_plan', { action: 'preflight' }, initialExec);
        expect(preflightRes.isError, preflightRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; workflowId: string }>(preflightRes)).toMatchObject({
          ok: true,
          workflowId: 'wf-preflight-crash-interop',
        });

        await initialHost.dispatchAskUserTool(
          {
            isError: false,
            content: JSON.stringify({
              status: 'answered',
              answers: [{ id: 'Q1', selected: ['Yes (Recommended)'], custom: 'Clamp negative scores to 0' }],
            }),
          },
          initialExec,
        );

        const round = parseToolJson<{ clarification: ClarificationView }>(preflightRes).clarification;
        expect(round).toMatchObject({ status: 'awaiting', questions: [{ id: 'Q1' }] });
        if (round.status !== 'awaiting') throw new Error('Expected an awaiting clarification round');

        // A synthetic tool result and model-authored items cannot settle the round.
        const forged = await initialHost.callTool('berry_plan', {
          action: 'record_clarification', items: [{ reqId: 'CLAR-FORGED', statement: 'Model-authored choice' }],
        }, initialExec);
        expect(forged.isError, forged.content).toBe(true);
        expect(parseToolJson<{ code: string; detail: string }>(forged)).toMatchObject({
          code: 'GUARD_BLOCKED', detail: expect.stringContaining('model-authored CLAR items'),
        });
        const stillAwaiting = await initialHost.callTool('berry_plan', { action: 'record_clarification' }, initialExec);
        expect(stillAwaiting.isError, stillAwaiting.content).toBe(false);
        expect(parseToolJson<{ clarification: ClarificationView }>(stillAwaiting).clarification).toEqual(round);

        // Explicit user-origin text passes through the registered host ingress, not the model tool.
        const reply = await initialHost.dispatchHumanClarificationReply(`berry reply ${round.roundId} Q1=A`, initialExec);
        expect(reply).toMatchObject({ kind: 'enter', messages: [{ source: { kind: 'dsh-berrycode' } }] });
        const clarRes = await initialHost.callTool('berry_plan', { action: 'record_clarification' }, initialExec);
        expect(clarRes.isError, clarRes.content).toBe(false);
        const closed = parseToolJson<{ clarification: ClarificationView }>(clarRes).clarification;
        expect(closed).toMatchObject({ status: 'closed', clarityReqIds: [`CLAR-${runId}-${initialSummary!.objectiveRevision}-Q1`] });
        if (closed.status !== 'closed') throw new Error('Expected a host-closed clarification');
        const clarReqId = closed.clarityReqIds[0]!;

        const lockRes = await initialHost.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            reqs: [
              {
                reqId: 'REQ-1',
                kind: 'REQ',
                statement: 'Implement computeScore(metrics) in src/engine.mjs summing value * weight',
              },
            ],
            units: [
              {
                unitId: 'u-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Implement scoring engine',
                reqIds: ['REQ-1', clarReqId],
                dependsOn: [],
                allowedWriteGlobs: ['src/engine.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-engine',
                reqIds: ['REQ-1', clarReqId],
                kind: 'unit',
                argv: [process.execPath, '--test', 'tests/engine.test.mjs'],
                lockedTestPaths: ['tests/engine.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          initialExec,
        );
        expect(lockRes.isError, lockRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; state: string }>(lockRes)).toMatchObject({
          ok: true,
          state: 'EXECUTING',
        });

        // Claim u-1, dirty src/engine.mjs, plant human WIP notes/design.md + expired .git/index.lock
        const claimRes = await initialHost.callTool(
          'berry_step',
          { action: 'claim_unit', unitId: 'u-1' },
          initialExec,
        );
        expect(claimRes.isError, claimRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; status: string }>(claimRes)).toMatchObject({
          ok: true,
          status: 'in_progress',
        });

        const enginePath = join(repoRoot, 'src', 'engine.mjs');
        const designWipPath = join(repoRoot, 'notes', 'design.md');
        const indexLockPath = join(repoRoot, '.git', 'index.lock');

        writeFileSync(enginePath, 'export const PARTIAL_SIGKILL_CORRUPTION = true;\n// truncated write\n', 'utf8');
        mkdirSync(dirname(designWipPath), { recursive: true });
        writeFileSync(designWipPath, HUMAN_DESIGN_WIP, 'utf8');
        writeFileSync(indexLockPath, 'pid=999999\n', 'utf8');
        const expiredDate = new Date(Date.now() - 5 * 60_000);
        utimesSync(indexLockPath, expiredDate, expiredDate);
        expect(existsSync(indexLockPath)).toBe(true);

        // Expire run lease while keeping EXECUTING state, then dispose/clear HMR retainer bucket (hard SIGKILL)
        const initialStore = initialState.stores.get(repoRoot);
        expect(initialStore).toBeDefined();
        expect(initialStore!.dbPath.startsWith(dshHome)).toBe(true);
        expect(initialStore!.dbPath.startsWith(repoRoot)).toBe(false);
        initialStore!.updateRunFields(runId, { leaseExpiresAt: Date.now() - 10_000 });
        expect(initialStore!.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

        initialHost.dispose();
        initialHost = undefined;
        resetRetainedBucket(hostMod);

        // 2. BEFORE restarting host: compiled CLI `status` exits 0 showing active runId, state=EXECUTING, sentinel=PINNED@open
        const cliStatusBefore = invokeCompiledCli(['status'], repoRoot, dshHome);
        expect(cliStatusBefore.status, cliStatusBefore.stderr).toBe(0);
        expect(cliStatusBefore.stderr).toBe('');
        expect(cliStatusBefore.stdout).toContain(`run=${runId}`);
        expect(cliStatusBefore.stdout).toContain('state=EXECUTING');
        expect(cliStatusBefore.stdout).toContain('tier=T3');
        expect(cliStatusBefore.stdout).toContain('sentinel=PINNED@open');

        // 3. BEFORE restarting host: compiled CLI `rollback <runId>` clears .git/index.lock, creates crash ref, preserves HEAD & notes/design.md
        const cliRollback = invokeCompiledCli(['rollback', runId], repoRoot, dshHome);
        expect(cliRollback.status, cliRollback.stderr).toBe(0);
        expect(cliRollback.stderr).toBe('');
        expect(cliRollback.stdout).toContain(`Rollback snapshot complete: run=${runId}`);
        expect(cliRollback.stdout).toContain('clearedLocks=1');

        const crashRefMatch = new RegExp(`crashRef=(refs/berrycode/crash/${runId}/[^\\s]+)`).exec(cliRollback.stdout);
        expect(crashRefMatch?.[1], `Expected crash ref in output: ${cliRollback.stdout}`).toBeTruthy();
        const cliCrashRef = crashRefMatch![1]!;

        expect(existsSync(indexLockPath)).toBe(false);
        const crashCommitSha = gitSync(repoRoot, ['rev-parse', '--verify', cliCrashRef]);
        expect(crashCommitSha).toMatch(/^[0-9a-f]{40}$/);
        expect(gitSync(repoRoot, ['show', `${cliCrashRef}:src/engine.mjs`])).toContain('PARTIAL_SIGKILL_CORRUPTION');
        expect(gitSync(repoRoot, ['show', `${cliCrashRef}:notes/design.md`])).toBe(HUMAN_DESIGN_WIP.trimEnd());

        const headAfterRollback = gitSync(repoRoot, ['rev-parse', 'HEAD']);
        expect(Buffer.compare(Buffer.from(headAfterRollback, 'utf8'), Buffer.from(headShaBefore, 'utf8'))).toBe(0);
        expect(readFileSync(designWipPath, 'utf8')).toBe(HUMAN_DESIGN_WIP);

        // 4. Cold-restart fresh built packages/dsh-host/lib/index.js -> /berry resume -> complete u-1 -> P1-P4 closeout
        restartedHost = createCompiledHostHarness();
        hostMod.apply(restartedHost.ctx, { dshHome });
        const restartedState = hostMod.acquireRetainedState(hostMod.name).state;
        const restartedSession = 'sess-crash-interop-restarted';
        const restartedExec: MockExecCtx = {
          sessionId: restartedSession,
          workspaceRoot: repoRoot,
          agent: { id: 'lead-restarted', sessionId: restartedSession, workspaceRoot: repoRoot, cwd: repoRoot },
        };

        restartedHost.setWorkflowHandler(async (opts) => {
          expect(opts.args?.checkpoint).toBe('recovery');
          restartedHost!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-recovery-req',
            toolName: 'read',
            payload: { callId: 'rec-aud-1' },
          });
          restartedHost!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-recovery-ev',
            toolName: 'grep',
            payload: { callId: 'rec-aud-2' },
          });
          return {
            id: 'wf-recovery-crash-interop',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'CONTINUE',
              requirementAudit: [
                {
                  reqId: 'REQ-1',
                  status: 'PARTIAL',
                  evidenceRef: 'src/engine.mjs:1',
                  gap: 'Restored baseline after crash; implementation pending',
                },
                {
                  reqId: clarReqId,
                  status: 'PARTIAL',
                  evidenceRef: 'src/engine.mjs:1',
                  gap: 'Clamping pending u-1 implementation',
                },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: false, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        });

        const resumeReply = await restartedHost.runCommand('berry', 'resume', restartedExec);
        expect(resumeReply).toContain('EXECUTING -> PAUSED -> EXECUTING');
        const resumeJsonStart = resumeReply.indexOf('{');
        expect(resumeJsonStart).toBeGreaterThan(-1);
        const resumePayload = JSON.parse(resumeReply.slice(resumeJsonStart)) as {
          briefing: {
            crashRef: string | null;
            restoredPaths: string[];
            preservedWipPaths: string[];
          };
          assessment: { ok: boolean; verdict: string; mode: string };
        };
        expect(resumePayload.briefing.restoredPaths).toContain('src/engine.mjs');
        expect(resumePayload.briefing.preservedWipPaths).toContain('notes/design.md');
        // P3 truth-gate overrides recovery CONTINUE -> REMEDIATION_REQUIRED while u-1 oracle is still unverified
        expect(resumePayload.assessment).toMatchObject({
          ok: true,
          verdict: 'REMEDIATION_REQUIRED',
          mode: 'workflow',
        });
        expect(readFileSync(enginePath, 'utf8')).toBe(BASELINE_ENGINE);
        expect(readFileSync(designWipPath, 'utf8')).toBe(HUMAN_DESIGN_WIP);
        expect(gitSync(repoRoot, ['rev-parse', 'HEAD'])).toBe(headShaBefore);

        // Complete u-1 via real node --test
        const cleanEngineImpl = [
          'export function computeScore(metrics = []) {',
          '  const total = metrics.reduce((sum, item) => sum + item.value * item.weight, 0);',
          '  return total > 0 ? total : 0;',
          '}',
          '',
        ].join('\n');
        const writeRes = await restartedHost.dispatchWriteTool('src/engine.mjs', cleanEngineImpl, restartedExec);
        expect(writeRes.isError, writeRes.content).toBe(false);

        const submitRes = await restartedHost.callTool(
          'berry_step',
          {
            action: 'submit_unit',
            unitId: 'u-1',
            changedPaths: ['src/engine.mjs'],
            enforceCoverage: true,
            minCoverage: 0.8,
          },
          restartedExec,
        );
        expect(submitRes.isError, submitRes.content).toBe(false);
        const submitBody = parseToolJson<{
          ok: boolean;
          unitId: string;
          unitStatus: string;
          state: string;
          receipts: Array<{
            ok: boolean;
            exitCode: number | null;
            passedCount: number;
            failedCount: number;
            v8DiffCoverage: number | null;
          }>;
        }>(submitRes);
        expect(submitBody).toMatchObject({
          ok: true,
          unitId: 'u-1',
          unitStatus: 'done',
          state: 'VERIFYING',
        });
        expect(submitBody.receipts).toHaveLength(1);
        expect(submitBody.receipts[0]).toMatchObject({ ok: true, exitCode: 0, failedCount: 0 });
        expect(submitBody.receipts[0]!.passedCount).toBeGreaterThanOrEqual(1);

        // P1-P4 assess + close (IDLE / completed)
        restartedHost.setWorkflowHandler(async (opts) => {
          expect(opts.script).toBe(hostMod!.ASSESSMENT_WORKFLOW_SCRIPT);
          expect(opts.meta).toEqual(hostMod!.ASSESSMENT_WORKFLOW_META);
          restartedHost!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-final-req',
            toolName: 'read',
            payload: { callId: 'final-aud-1' },
          });
          restartedHost!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-final-ev',
            toolName: 'grep',
            payload: { callId: 'final-aud-2' },
          });
          return {
            id: 'wf-final-crash-interop',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/engine.mjs:1', evidenceSymbol: 'computeScore', gap: '' },
                { reqId: clarReqId, status: 'VERIFIED_100', evidenceRef: 'src/engine.mjs:3', evidenceSymbol: 'computeScore', gap: '' },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        });

        const assessRes = await restartedHost.callTool(
          'berry_step',
          { action: 'assess', checkpoint: 'final_100pct' },
          restartedExec,
        );
        expect(assessRes.isError, assessRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; verdict: string; workflowId: string }>(assessRes)).toMatchObject({
          ok: true,
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          workflowId: 'wf-final-crash-interop',
        });
        expect(hostMod.isHostAttestedWorkflowId(restartedState, runId, 'wf-final-crash-interop')).toBe(true);

        const closeRes = await restartedHost.callTool(
          'berry_step',
          {
            action: 'close',
            finalSummary: 'Recovered from SIGKILL via CLI rollback + host /berry resume and verified computeScore.',
          },
          restartedExec,
        );
        expect(closeRes.isError, closeRes.content).toBe(false);
        expect(parseToolJson<{ ok: boolean; runId: string; state: string; outcome: string }>(closeRes)).toMatchObject({
          ok: true,
          runId,
          state: 'IDLE',
          outcome: 'completed',
        });
        expect(readFileSync(designWipPath, 'utf8')).toBe(HUMAN_DESIGN_WIP);

        // 5. Compiled CLI `export --json --curia` -> eventChainValid === true -> real check-docs.mjs --strict (0 warnings)
        const cliExport = invokeCompiledCli(['export', '--json', '--curia'], repoRoot, dshHome);
        expect(cliExport.status, cliExport.stderr).toBe(0);
        expect(cliExport.stderr).toBe('');

        const exported = JSON.parse(cliExport.stdout) as ExportJsonOutput;
        expect(exported.eventChainValid).toBe(true);
        expect(existsSync(exported.jsonPath)).toBe(true);
        expect(existsSync(exported.mdPath)).toBe(true);
        expect(exported.curiaReportPath).toBeTruthy();
        expect(exported.curiaNotePath).toBeTruthy();
        expect(exported.curiaReportPath!.startsWith(join(repoRoot, '.agents', 'research'))).toBe(true);
        expect(exported.curiaNotePath!.startsWith(join(repoRoot, '.agents', 'notes', 'implemented'))).toBe(true);
        expect(existsSync(exported.curiaReportPath!)).toBe(true);
        expect(existsSync(exported.curiaNotePath!)).toBe(true);

        const flightJson = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
          run: { runId: string; tier: number; state: string; outcome: string | null };
          eventChain: { valid: boolean; count: number };
        };
        expect(flightJson.run).toMatchObject({ runId, tier: 3, state: 'IDLE', outcome: 'completed' });
        expect(flightJson.eventChain.valid).toBe(true);
        expect(flightJson.eventChain.count).toBeGreaterThanOrEqual(8);

        const checkDocsProc = spawnSync(process.execPath, [CHECK_DOCS_PATH, '--strict'], {
          cwd: repoRoot,
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(15000)),
        });
        expect(checkDocsProc.error).toBeUndefined();
        expect(checkDocsProc.signal).toBeNull();
        expect(
          checkDocsProc.status,
          `check-docs --strict failed:\nSTDOUT:\n${checkDocsProc.stdout}\nSTDERR:\n${checkDocsProc.stderr}`,
        ).toBe(0);
        expect(checkDocsProc.stderr.trim()).toBe('');
        expect(checkDocsProc.stdout).toMatch(/检查\s+2\s+篇\s*\/\s*告警\s+0\s+条/);
        expect(existsSync(join(repoRoot, '.dsh'))).toBe(false);
      } finally {
        initialHost?.dispose();
        restartedHost?.dispose();
        resetRetainedBucket(hostMod);
        if (existsSync(tmpRoot)) {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(30000)));

  it(
    'Scenario 2: Symmetric fail-closed tamper detection across both compiled Host and compiled CLI',
    async () => {
      expect(existsSync(HOST_BUNDLE_PATH), `Missing compiled host bundle: ${HOST_BUNDLE_PATH}`).toBe(true);
      expect(existsSync(CLI_BIN_PATH), `Missing compiled CLI bundle: ${CLI_BIN_PATH}`).toBe(true);

      const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-cli-host-tamper-s2-')));
      const repoRoot = join(tmpRoot, 'repo');
      const dshHome = join(tmpRoot, 'dsh-home');

      let hostMod: CompiledHostModule | undefined;
      let host: ReturnType<typeof createCompiledHostHarness> | undefined;

      try {
        expect(tmpRoot.startsWith(REPO_ROOT)).toBe(false);
        mkdirSync(join(repoRoot, 'src'), { recursive: true });
        mkdirSync(dshHome, { recursive: true });

        writeFileSync(join(repoRoot, 'src', 'config.mjs'), 'export const DEFAULT_TIMEOUT_MS = 5000;\n', 'utf8');

        gitSync(repoRoot, ['init', '-b', 'main']);
        gitSync(repoRoot, ['config', 'user.name', 'Berry Tamper Test']);
        gitSync(repoRoot, ['config', 'user.email', 'tamper@berrycode.local']);
        gitSync(repoRoot, ['add', '-A']);
        gitSync(repoRoot, ['commit', '-m', 'chore: seed tamper interop fixture']);

        hostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
        resetRetainedBucket(hostMod);

        host = createCompiledHostHarness();
        const service = hostMod.apply(host.ctx, { dshHome });
        const state = hostMod.acquireRetainedState(hostMod.name).state;
        const sessionId = 'sess-tamper-interop-t2';
        const execCtx: MockExecCtx = {
          sessionId,
          workspaceRoot: repoRoot,
          agent: { id: 'lead-tamper-t2', sessionId, workspaceRoot: repoRoot, cwd: repoRoot },
        };

        // 1. Start T2 run and pause via /berry pause
        const startReply = await host.runCommand(
          'berry',
          'Harden timeout validation in src/config.mjs',
          execCtx,
        );
        expect(startReply).toContain('Started T2 run');

        const activeSummary = service.getActiveRunSummary(sessionId);
        expect(activeSummary).not.toBeNull();
        const runId = String(activeSummary!.runId);
        expect(activeSummary!.tier).toBe(2);
        expect(activeSummary!.state).toBe('SCOPING');

        const pauseReply = await host.runCommand('berry', 'pause', execCtx);
        expect(pauseReply).toContain('SCOPING -> PAUSED');

        const store = state.stores.get(repoRoot);
        expect(store).toBeDefined();
        const dbPath = store!.dbPath;
        expect(existsSync(dbPath)).toBe(true);

        // Baseline sanity before tamper: both Host and CLI report PAUSED + Host sentinel=OK, CLI sentinel=PINNED@open
        const hostStatusClean = await host.runCommand('berry', 'status', execCtx);
        expect(hostStatusClean).toContain(`run=${runId}`);
        expect(hostStatusClean).toContain('state=PAUSED');
        expect(hostStatusClean).toContain('sentinel=OK');

        const cliStatusClean = invokeCompiledCli(['status'], repoRoot, dshHome);
        expect(cliStatusClean.status, cliStatusClean.stderr).toBe(0);
        expect(cliStatusClean.stdout).toContain(`run=${runId}`);
        expect(cliStatusClean.stdout).toContain('state=PAUSED');
        expect(cliStatusClean.stdout).toContain('sentinel=PINNED@open');

        // 2. Out-of-band DatabaseSync mutation on `events` row
        const oob = new DatabaseSync(dbPath);
        try {
          const mutated = oob
            .prepare('UPDATE events SET payload_json = ? WHERE run_id = ?')
            .run('{"tampered":true,"forged":"out-of-band"}', runId);
          expect(Number(mutated.changes)).toBeGreaterThanOrEqual(1);
        } finally {
          oob.close();
        }

        // 2a. Compiled Host detects tamper symmetrically across /berry status, /berry resume, and berry_step
        const hostStatusTampered = await host.runCommand('berry', 'status', execCtx);
        expect(hostStatusTampered).toContain('sentinel=TAMPERED');
        expect(hostStatusTampered).toContain('pauseReason=CONTROL_PLANE_TAMPERED');

        const hostResumeCmdRes = await hostMod.executeBerryCommand(
          '/berry resume',
          { sessionId, workspaceRoot: repoRoot, agent: execCtx.agent },
          { state, service, config: { dshHome } },
        );
        expect(hostResumeCmdRes.ok).toBe(false);
        expect(hostResumeCmdRes.code).toBe('CONTROL_PLANE_TAMPERED');
        expect(hostResumeCmdRes.text).toContain('Control-plane tamper detected');

        const hostResumeHandlerRes = await host.invokeCommandHandler('berry', 'resume', execCtx);
        expect(hostResumeHandlerRes.ok).toBe(false);
        expect(hostResumeHandlerRes.text).toContain('Control-plane tamper detected');

        // Both firewall guard layer AND berry_step direct handler fail closed with CONTROL_PLANE_TAMPERED
        const hostStepGuarded = await host.callTool('berry_step', { action: 'assess' }, execCtx);
        expect(hostStepGuarded.isError).toBe(true);
        expect(
          parseToolJson<{ ok: boolean; blocked: boolean; info: { code: string } }>(hostStepGuarded),
        ).toMatchObject({
          ok: false,
          blocked: true,
          info: { code: 'CONTROL_PLANE_TAMPERED' },
        });

        const hostStepDirect = await host.callToolDirect('berry_step', { action: 'assess' }, execCtx);
        expect(hostStepDirect.isError).toBe(true);
        expect(parseToolJson<{ ok: boolean; code: string; detail: string }>(hostStepDirect)).toMatchObject({
          ok: false,
          code: 'CONTROL_PLANE_TAMPERED',
        });

        const hostExportCmdRes = await hostMod.executeBerryCommand(
          '/berry export --json',
          { sessionId, workspaceRoot: repoRoot, agent: execCtx.agent },
          { state, service, config: { dshHome } },
        );
        expect(hostExportCmdRes.ok).toBe(false);
        expect(hostExportCmdRes.code).toBe('CONTROL_PLANE_TAMPERED');

        // 2b. Compiled CLI detects the exact same out-of-band `events` row mutation
        const cliStatusAfterEventTamper = invokeCompiledCli(['status'], repoRoot, dshHome);
        expect(cliStatusAfterEventTamper.status).toBe(1);
        expect(cliStatusAfterEventTamper.stderr).toContain('CONTROL_PLANE_TAMPERED');
        expect(cliStatusAfterEventTamper.stderr).toContain('Offline event hash chain tamper detected on open');

        // Forensic export on valid SQLite with broken hash chain flags eventChainValid=false without hiding tamper
        const cliExportAfterEventTamper = invokeCompiledCli(['export', '--json'], repoRoot, dshHome);
        if (cliExportAfterEventTamper.status === 1) {
          expect(cliExportAfterEventTamper.stderr).toContain('CONTROL_PLANE_TAMPERED');
        } else {
          expect(cliExportAfterEventTamper.status).toBe(0);
          const forensicExport = JSON.parse(cliExportAfterEventTamper.stdout) as ExportJsonOutput;
          expect(forensicExport.eventChainValid).toBe(false);
          const forensicJson = JSON.parse(readFileSync(forensicExport.jsonPath, 'utf8')) as {
            eventChain: { valid: boolean; brokenAtIndex: number | null };
          };
          expect(forensicJson.eventChain.valid).toBe(false);
          expect(forensicJson.eventChain.brokenAtIndex).toBe(0);
        }

        // 3. Out-of-band SQLite control-plane header tamper (`PRAGMA user_version = 0`):
        //    BOTH compiled CLI `status` AND `export --json` exit 1 with CONTROL_PLANE_TAMPERED,
        //    and compiled Host continues to fail closed identically.
        const oobHeader = new DatabaseSync(dbPath);
        try {
          oobHeader.exec('PRAGMA user_version = 0;');
        } finally {
          oobHeader.close();
        }

        const cliStatusHeaderTamper = invokeCompiledCli(['status'], repoRoot, dshHome);
        expect(cliStatusHeaderTamper.status).toBe(1);
        expect(cliStatusHeaderTamper.stderr).toContain('CONTROL_PLANE_TAMPERED');

        const cliExportHeaderTamper = invokeCompiledCli(['export', '--json'], repoRoot, dshHome);
        expect(cliExportHeaderTamper.status).toBe(1);
        expect(cliExportHeaderTamper.stderr).toContain('CONTROL_PLANE_TAMPERED');

        const hostStatusHeaderTamper = await host.runCommand('berry', 'status', execCtx);
        expect(hostStatusHeaderTamper).toContain('sentinel=TAMPERED');

        const hostResumeHeaderTamper = await hostMod.executeBerryCommand(
          '/berry resume',
          { sessionId, workspaceRoot: repoRoot, agent: execCtx.agent },
          { state, service, config: { dshHome } },
        );
        expect(hostResumeHeaderTamper.ok).toBe(false);
        expect(hostResumeHeaderTamper.code).toBe('CONTROL_PLANE_TAMPERED');

        const hostStepHeaderGuarded = await host.callTool('berry_step', { action: 'assess' }, execCtx);
        expect(hostStepHeaderGuarded.isError).toBe(true);
        expect(
          parseToolJson<{ ok: boolean; blocked: boolean; info: { code: string } }>(hostStepHeaderGuarded),
        ).toMatchObject({
          ok: false,
          blocked: true,
          info: { code: 'CONTROL_PLANE_TAMPERED' },
        });

        const hostStepHeaderDirect = await host.callToolDirect('berry_step', { action: 'assess' }, execCtx);
        expect(hostStepHeaderDirect.isError).toBe(true);
        expect(parseToolJson<{ ok: boolean; code: string }>(hostStepHeaderDirect)).toMatchObject({
          ok: false,
          code: 'CONTROL_PLANE_TAMPERED',
        });
      } finally {
        host?.dispose();
        resetRetainedBucket(hostMod);
        if (existsSync(tmpRoot)) {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      }
  }, Math.round(harnessBudget(30000)));
});
