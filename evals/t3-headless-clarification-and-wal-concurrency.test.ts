import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEventHashChain, type RunEventRecord } from '../packages/core/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

interface MockSession {
  readonly id: string;
  readonly header: { readonly cwd: string };
}

interface MockAgent {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly session?: MockSession;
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

interface GuardDecision {
  readonly reason?: string;
  readonly info?: Record<string, unknown>;
}

interface PreExecuteDecision {
  readonly kind?: string;
  readonly reason?: string;
  readonly info?: Record<string, unknown>;
}

interface CompiledHostRunRecord {
  readonly runId: string;
  readonly tier: number;
  readonly state: string;
  readonly outcome: string | null;
  readonly workspaceTreeEpoch: number;
  readonly ultracodeClarified: boolean;
}

interface CompiledHostStore {
  readonly dbPath: string;
  readonly getActiveRun: (workspaceRoot: string) => CompiledHostRunRecord | null;
  readonly listEvents: (runId: string) => readonly RunEventRecord[];
  readonly upsertRequirements: (runId: string, reqs: readonly Record<string, unknown>[]) => void;
  readonly upsertUnits: (runId: string, units: readonly Record<string, unknown>[]) => void;
  readonly upsertLedgerNote: (workspaceRoot: string, note: Record<string, unknown>) => void;
  readonly runInShortTx: <T>(
    fn: (tx: {
      readonly getRun: (id: string) => CompiledHostRunRecord | null;
      readonly listRequirements: (id: string) => readonly { readonly reqId: string; readonly kind: string; readonly status: string; readonly statement: string }[];
      readonly listUnits: (id: string) => readonly { readonly unitId: string; readonly status: string }[];
      readonly listOracles: (id: string) => readonly { readonly oracleId: string; readonly proofStatus: string }[];
      readonly appendEvent: (runId: string, kind: string, payloadJson: string, unitId?: string | null) => string;
    }) => T,
  ) => T;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly disposeAllStores: () => void;
}

interface CompiledHostService {
  readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
}

interface CompiledHostModule {
  readonly name: string;
  readonly HMR_RETAINER_SYMBOL: symbol;
  readonly apply: (
    ctx: Record<string, unknown>,
    config?: Record<string, unknown>,
  ) => CompiledHostService;
  readonly acquireRetainedState: (pluginName: string) => { readonly state: CompiledHostState };
  readonly isHostAttestedWorkflowId: (state: unknown, runId: string, workflowId: string) => boolean;
}

interface CliSpawnResult {
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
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

const tempDirs: string[] = [];
const activeDisposers: Array<() => void> = [];
let loadedHostMod: CompiledHostModule | undefined;

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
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

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Berry E2E',
      GIT_AUTHOR_EMAIL: 'berry-e2e@test.local',
      GIT_COMMITTER_NAME: 'Berry E2E',
      GIT_COMMITTER_EMAIL: 'berry-e2e@test.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.round(harnessBudget(15000)),
  }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function parseJson<T>(res: MockToolResult): T {
  return JSON.parse(res.content) as T;
}

function spawnCompiledCliAsync(
  args: readonly string[],
  cwd: string,
  dshHome: string,
): Promise<CliSpawnResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--no-warnings', CLI_BUNDLE_PATH, ...args], {
      cwd,
      env: { ...process.env, DSH_HOME: dshHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', rejectPromise);
    child.on('close', (exitCode, signal) => {
      resolvePromise({ args, exitCode, signal, stdout, stderr });
    });
  });
}

function createCompiledHostHarness() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: MockToolDef; when?: ((agent?: MockAgent) => boolean) | undefined }>();
  const commandsMap = new Map<string, MockCommandDef>();
  const guards: Array<(exec: Record<string, unknown>) => GuardDecision | undefined> = [];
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
        id: 'goal-headless-e2e',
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
      guard: (fn: (exec: Record<string, unknown>) => GuardDecision | undefined) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      // Note: ask_user_question is deliberately NOT registered in toolsMap (headless profile).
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

  async function runGuardsOnly(exec: Record<string, unknown>): Promise<GuardDecision | undefined> {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) return decision;
    }
    return undefined;
  }

  async function runPreExecuteOnly(exec: Record<string, unknown>): Promise<PreExecuteDecision | undefined> {
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = (await fn(exec)) as PreExecuteDecision | undefined;
      if (decision?.kind === 'deny') return decision;
    }
    return undefined;
  }

  async function dispatch(
    exec: Record<string, unknown>,
    leaf: () => Promise<MockToolResult> | MockToolResult,
  ): Promise<MockToolResult> {
    const guardDecision = await runGuardsOnly(exec);
    if (guardDecision) {
      return {
        isError: true,
        content: JSON.stringify({
          ok: false,
          blocked: true,
          stage: 'guard',
          reason: guardDecision.reason,
          info: guardDecision.info,
        }),
      };
    }
    const preDecision = await runPreExecuteOnly(exec);
    if (preDecision) {
      return {
        isError: true,
        content: JSON.stringify({
          ok: false,
          blocked: true,
          stage: 'pre-execute',
          reason: preDecision.reason,
          info: preDecision.info,
        }),
      };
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

  function makeExec(
    toolName: string,
    args: Record<string, unknown>,
    execCtx: MockExecCtx,
  ): Record<string, unknown> {
    return {
      token: `tok-${++tokenSeq}`,
      name: toolName,
      arguments: args,
      sessionId: execCtx.sessionId,
      cwd: execCtx.workspaceRoot,
      agent: execCtx.agent,
    };
  }

  return {
    ctx,
    toolsService: services.tools as { readonly get: (name: string) => unknown },
    setWorkflowHandler: (fn: (opts: WorkflowStartOpts) => Promise<WorkflowRunHandle> | WorkflowRunHandle): void => {
      workflowHandler = fn;
    },
    emit: (event: string, ...args: unknown[]): void => {
      for (const fn of [...(listeners.get(event) ?? [])]) {
        fn(...args);
      }
    },
    visibleToolsFor: (agent: MockAgent): string[] =>
      [...toolsMap.values()].filter((entry) => entry.when?.(agent) === true).map((entry) => entry.def.name),
    runCommand: async (cmdName: string, args: string, execCtx: MockExecCtx): Promise<string> => {
      const cmd = commandsMap.get(cmdName);
      if (!cmd) throw new Error(`Command not registered: ${cmdName}`);
      return cmd.execute(execCtx, args);
    },
    callTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec = makeExec(toolName, args, execCtx);
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispatchTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
      leaf: () => Promise<MockToolResult> | MockToolResult,
    ): Promise<MockToolResult> => dispatch(makeExec(toolName, args, execCtx), leaf),
    probeGuard: (toolName: string, args: Record<string, unknown>, execCtx: MockExecCtx) =>
      runGuardsOnly(makeExec(toolName, args, execCtx)),
    probePreExecute: (toolName: string, args: Record<string, unknown>, execCtx: MockExecCtx) =>
      runPreExecuteOnly(makeExec(toolName, args, execCtx)),
    submitClarificationText: async (execCtx: MockExecCtx, text: string) => {
      const messages = [{ id: 'human-clarification', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }];
      const payload = { agent: execCtx.agent, turn: 2, step: 1, messages };
      const handlers = [...(listeners.get('agent/pre-step') ?? [])];
      const next = async (): Promise<unknown> => {
        const handler = handlers.shift();
        return handler ? handler(payload, next) : { kind: 'enter', messages };
      };
      const decision = await next() as { kind: string; messages: readonly { source: { kind: string } }[] };
      expect(decision.kind).toBe('enter');
      expect(decision.messages[0]?.source.kind).toBe('dsh-berrycode');
    },
    dispose: (): void => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}

afterEach(() => {
  while (activeDisposers.length > 0) {
    try {
      activeDisposers.pop()?.();
    } catch {
      /* ignore cleanup errors */
    }
  }
  resetRetainedBucket(loadedHostMod);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Headless T3 Clarification, Relative berrycode/repos R1 Matrix & Multi-Process WAL Stress (Compiled Bundles)', () => {
  it(
    '1. Headless T3 UltraCode without ask_user_question (authenticated text, no automatic defaults) -> real node --test -> P1-P4 assess + close -> CLI export --json --curia + check-docs --strict (0 warnings)',
    async () => {
      expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be compiled').toBe(true);
      expect(existsSync(CLI_BUNDLE_PATH), 'packages/cli/lib/bin.js must be compiled').toBe(true);
      expect(existsSync(CHECK_DOCS_SRC), '.agents/tools/check-docs.mjs must exist').toBe(true);

      const sandbox = makeTempDir('berry-headless-t3-');
      const repoRoot = join(sandbox, 'repo');
      const dshHome = join(sandbox, 'dsh-home');
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(dshHome, { recursive: true });

      // Seed real Git repo with node:test oracle and Curia 2.7.0 check-docs.mjs
      writeFiles(repoRoot, {
        'package.json': JSON.stringify({ name: 'headless-ledger-app', private: true, type: 'module' }, null, 2),
        'README.md': '# Headless Ledger App\n',
        'docs/frozen/policy.md': '# Frozen Compliance Policy\nDo not modify.\n',
        'tests/ledger.test.mjs': [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { computeInvoiceTotals, formatLedgerLine } from '../src/ledger.mjs';",
          '',
          "test('computes subtotal, tax, and half-up rounded total deterministically', () => {",
          '  const result = computeInvoiceTotals(',
          "    [{ sku: 'A-1', unitCents: 1250, qty: 2 }, { sku: 'B-2', unitCents: 333, qty: 1 }],",
          '    { taxBps: 825, currency: "USD" },',
          '  );',
          '  assert.equal(result.subtotalCents, 2833);',
          '  assert.equal(result.taxCents, 234);',
          '  assert.equal(result.totalCents, 3067);',
          "  assert.equal(result.currency, 'USD');",
          '});',
          '',
          "test('rejects negative or non-integer line amounts per CLAR-1 strict integer cents', () => {",
          '  assert.throws(() => computeInvoiceTotals([{ sku: "BAD", unitCents: -10, qty: 1 }]), RangeError);',
          '  assert.throws(() => computeInvoiceTotals([{ sku: "BAD", unitCents: 12.5, qty: 1 }]), RangeError);',
          '});',
          '',
          "test('formats deterministic ISO ledger summary line per CLAR-2', () => {",
          "  const line = formatLedgerLine('INV-42', { subtotalCents: 1000, taxCents: 80, totalCents: 1080, currency: 'USD' });",
          "  assert.equal(line, 'INV-42 | USD | subtotal=1000 | tax=80 | total=1080');",
          '});',
          '',
        ].join('\n'),
      });
      const checkDocsDst = join(repoRoot, '.agents', 'tools', 'check-docs.mjs');
      mkdirSync(dirname(checkDocsDst), { recursive: true });
      copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

      gitSync(repoRoot, ['init', '-b', 'main']);
      gitSync(repoRoot, ['add', '.']);
      gitSync(repoRoot, ['commit', '-m', 'chore: seed headless ledger tests and curia checker']);

      // Boot compiled packages/dsh-host/lib/index.js on headless host WITHOUT ask_user_question
      loadedHostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
      resetRetainedBucket(loadedHostMod);

      const harness = createCompiledHostHarness();
      activeDisposers.push(() => harness.dispose());
      loadedHostMod.apply(harness.ctx, { dshHome });
      const state = loadedHostMod.acquireRetainedState(loadedHostMod.name).state;

      // Confirm ask_user_question is genuinely absent in headless host
      expect(harness.toolsService.get('ask_user_question')).toBeUndefined();

      const sessionId = 'sess-headless-t3';
      // Include real DSH session handle so host capability probe identifies headless profile cleanly
      const leadAgent: MockAgent = {
        id: 'lead-headless-t3',
        sessionId,
        workspaceRoot: repoRoot,
        cwd: repoRoot,
        session: { id: sessionId, header: { cwd: repoRoot } },
      };
      const execCtx: MockExecCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

      // Start /berry ultracode
      const startOut = await harness.runCommand(
        'berry',
        'ultracode Build deterministic integer-cent invoice ledger calculator --budget 12 --hours 2',
        execCtx,
      );
      expect(startOut).toContain('Started T3 run');
      expect(harness.visibleToolsFor(leadAgent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

      const store = state.stores.get(repoRoot);
      expect(store).toBeDefined();
      const initialRun = store!.getActiveRun(repoRoot);
      expect(initialRun).not.toBeNull();
      expect(initialRun!.tier).toBe(3);
      expect(initialRun!.state).toBe('SCOPING');
      expect(initialRun!.ultracodeClarified).toBe(false);
      const runId = initialRun!.runId;

      // Wire host workflowEngine for Preflight (returns 2 blocking questions + 1 auto-resolved decision)
      harness.setWorkflowHandler(async (opts) => {
        const wfName = String(opts.meta?.name ?? '');
        if (wfName.includes('preflight')) {
          for (const role of ['codebase-mapper', 'requirement-decomposer', 'ambiguity-triager']) {
            const aid = `pf-${role}`;
            harness.emit('agent/created', { id: aid, parentId: leadAgent.id, sessionId: `sid-${aid}` });
            harness.emit('session/event', {
              type: 'tool/result',
              agentId: aid,
              toolName: 'read',
              payload: { callId: `c-${aid}`, toolName: 'read', isError: false },
            });
          }
          return {
            id: 'wf-headless-preflight-1',
            agentsStarted: 4,
            result: Promise.resolve({
              agentsStarted: 4,
              stopReason: 'completed',
              structured: {
                codebaseSummary: 'ESM Node project with tests/ledger.test.mjs using node:test',
                candidateRequirements: [
                  { reqId: 'REQ-1', statement: 'Compute deterministic invoice subtotal, tax, and total' },
                  { reqId: 'EDGE-1', statement: 'Reject negative and non-integer cent inputs' },
                ],
                autoResolvedDecisions: [
                  { topic: 'module-format', decision: 'Use native ESM .mjs', evidence: 'package.json:4' },
                ],
                blockingQuestions: [
                  {
                    id: 'Q1',
                    header: 'Money representation',
                    question: 'How should monetary amounts be represented?',
                    recommendedOptionId: 'A',
                    options: [
                      { id: 'A', label: 'Allow fractional currency amounts', description: 'Permit floating-point values' },
                      { id: 'B', label: 'Strict non-negative integer cents (reject floats and negatives)', description: 'Validate input amounts strictly' },
                    ],
                  },
                  {
                    id: 'Q2',
                    header: 'Ledger line format',
                    question: 'What output format should formatLedgerLine emit?',
                    recommendedOptionId: 'A',
                    options: [
                      { id: 'A', label: 'Serialize as JSON', description: 'Emit an object as JSON' },
                      { id: 'B', label: 'Pipe-delimited deterministic string: <id> | <currency> | subtotal=<n> | tax=<n> | total=<n>', description: 'Emit stable plain text fields' },
                    ],
                  },
                ],
              },
            }),
          };
        }
        throw new Error(`Unexpected workflow during preflight phase: ${wfName}`);
      });

      // A headless run still needs an authenticated, explicit decision on each blocking question.
      const preflightRes = await harness.callTool('berry_plan', { action: 'preflight' }, execCtx);
      expect(preflightRes.isError, preflightRes.content).toBe(false);
      const { clarification: round } = parseJson<{
        clarification: { roundId: string; questions: { id: string }[]; textReplyExample: string };
      }>(preflightRes);
      expect(parseJson(preflightRes)).toMatchObject({
        ok: true, workflowId: 'wf-headless-preflight-1', canAskUser: false, clarification: { status: 'awaiting' },
      });
      expect(round.questions.map(({ id }) => id)).toEqual(['Q1', 'Q2']);
      expect(round.textReplyExample).toBe(`berry reply ${round.roundId} Q1=A Q2=A`);

      const unauthenticated = await harness.callTool('berry_plan', {
        action: 'record_clarification', items: [{ reqId: 'CLAR-model', statement: 'Assume the recommended options' }],
      }, execCtx);
      expect(unauthenticated.isError).toBe(true);
      expect(unauthenticated.content).toContain('Do not supply model-authored CLAR items');
      const noReply = await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
      expect(parseJson(noReply)).toMatchObject({ ok: true, clarification: { status: 'awaiting', roundId: round.roundId } });
      const prematureLock = await harness.callTool('berry_plan', { action: 'lock_plan' }, execCtx);
      expect(prematureLock.isError).toBe(true);
      expect(prematureLock.content).toContain('Complete the current revision clarification');
      expect(store!.getActiveRun(repoRoot)?.ultracodeClarified).toBe(false);

      await harness.submitClarificationText(execCtx, `berry reply ${round.roundId} Q1=B Q2=B`);
      const clarRes = await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
      expect(clarRes.isError, clarRes.content).toBe(false);
      const { clarification: closed } = parseJson<{ clarification: { clarityReqIds: string[] } }>(clarRes);
      expect(parseJson(clarRes)).toMatchObject({ ok: true, clarification: { status: 'closed' } });
      expect(closed.clarityReqIds).toHaveLength(2);
      const [centsRequirement, formatRequirement] = closed.clarityReqIds;
      const requirements = store!.runInShortTx((tx) => tx.listRequirements(runId));
      expect(requirements.filter((req) => req.kind === 'CLAR')).toEqual(expect.arrayContaining([
        expect.objectContaining({ reqId: centsRequirement, statement: 'How should monetary amounts be represented? — Strict non-negative integer cents (reject floats and negatives)' }),
        expect.objectContaining({ reqId: formatRequirement, statement: 'What output format should formatLedgerLine emit? — Pipe-delimited deterministic string: <id> | <currency> | subtotal=<n> | tax=<n> | total=<n>' }),
      ]));
      expect(store!.getActiveRun(repoRoot)?.ultracodeClarified).toBe(true);

      // Lock plan binding REQ-1, EDGE-1, NG-1, CLAR-1, CLAR-2 to unit-ledger-1 and real node --test oracle
      const lockRes = await harness.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-1', kind: 'REQ', statement: 'Compute invoice subtotal, half-up tax, and total in integer cents' },
            { reqId: 'EDGE-1', kind: 'EDGE', statement: 'Reject negative or non-integer cent amounts with RangeError' },
            {
              reqId: 'NG-1',
              kind: 'NG',
              statement: 'Never modify frozen compliance docs under docs/frozen/**',
              forbiddenGlobs: ['docs/frozen/**'],
            },
          ],
          units: [
            {
              unitId: 'unit-ledger-1',
              kind: 'task',
              seq: 1,
              wave: 1,
              isSketch: false,
              title: 'Implement src/ledger.mjs invoice calculator and formatter',
              reqIds: ['REQ-1', 'EDGE-1', centsRequirement, formatRequirement],
              dependsOn: [],
              allowedWriteGlobs: ['src/ledger.mjs'],
            },
          ],
          oracles: [
            {
              oracleId: 'ora-ledger-node-test',
              reqIds: ['REQ-1', 'EDGE-1', centsRequirement, formatRequirement],
              kind: 'unit',
              argv: [process.execPath, '--test', 'tests/ledger.test.mjs'],
              lockedTestPaths: ['tests/ledger.test.mjs'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        execCtx,
      );
      expect(lockRes.isError, lockRes.content).toBe(false);
      expect(parseJson<{ ok: boolean; state: string }>(lockRes)).toMatchObject({
        ok: true,
        state: 'EXECUTING',
      });

      // Claim unit and implement src/ledger.mjs through dispatched write tool
      const claimRes = await harness.callTool(
        'berry_step',
        { action: 'claim_unit', unitId: 'unit-ledger-1' },
        execCtx,
      );
      expect(claimRes.isError, claimRes.content).toBe(false);

      const ledgerSource = [
        'export function computeInvoiceTotals(items, options = {}) {',
        "  const currency = options.currency ?? 'USD';",
        '  const taxBps = options.taxBps ?? 0;',
        '  let subtotalCents = 0;',
        '  for (const item of items) {',
        '    if (!Number.isInteger(item.unitCents) || item.unitCents < 0 || !Number.isInteger(item.qty) || item.qty <= 0) {',
        "      throw new RangeError('Invalid integer-cent line item');",
        '    }',
        '    subtotalCents += item.unitCents * item.qty;',
        '  }',
        '  const taxCents = Math.floor((subtotalCents * taxBps + 5000) / 10000);',
        '  const totalCents = subtotalCents + taxCents;',
        '  return { subtotalCents, taxCents, totalCents, currency };',
        '}',
        '',
        'export function formatLedgerLine(invoiceId, totals) {',
        '  return `${invoiceId} | ${totals.currency} | subtotal=${totals.subtotalCents} | tax=${totals.taxCents} | total=${totals.totalCents}`;',
        '}',
        '',
      ].join('\n');

      const writeRes = await harness.dispatchTool(
        'write',
        { file_path: 'src/ledger.mjs', content: ledgerSource },
        execCtx,
        () => {
          writeFiles(repoRoot, { 'src/ledger.mjs': ledgerSource });
          return { isError: false, content: 'wrote src/ledger.mjs' };
        },
      );
      expect(writeRes.isError, writeRes.content).toBe(false);

      // Submit unit: executes real `node --test tests/ledger.test.mjs`
      const submitRes = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'unit-ledger-1', enableFlakyProbes: false },
        execCtx,
      );
      expect(submitRes.isError, submitRes.content).toBe(false);
      const submitBody = parseJson<{
        ok: boolean;
        unitStatus: string;
        state: string;
        receipts: Array<{ oracleId: string; ok: boolean; exitCode: number | null; passedCount: number }>;
      }>(submitRes);
      expect(submitBody.ok).toBe(true);
      expect(submitBody.unitStatus).toBe('done');
      expect(submitBody.state).toBe('VERIFYING');
      expect(submitBody.receipts).toHaveLength(1);
      expect(submitBody.receipts[0]).toMatchObject({
        oracleId: 'ora-ledger-node-test',
        ok: true,
        exitCode: 0,
      });
      expect(submitBody.receipts[0]!.passedCount).toBeGreaterThanOrEqual(3);

      // Wire host workflowEngine for P1-P4 final_closeout assessment
      harness.setWorkflowHandler(async (opts) => {
        const wfName = String(opts.meta?.name ?? '');
        expect(wfName).toContain('assess');
        for (const role of ['requirement-100pct-auditor', 'evidence-architecture-examiner']) {
          const aid = `assess-${role}`;
          harness.emit('agent/created', { id: aid, parentId: leadAgent.id, sessionId: `sid-${aid}` });
          harness.emit('session/event', {
            type: 'tool/result',
            agentId: aid,
            toolName: 'read',
            payload: { callId: `c-${aid}-1`, toolName: 'read', isError: false },
          });
          harness.emit('session/event', {
            type: 'tool/result',
            agentId: aid,
            toolName: 'grep',
            payload: { callId: `c-${aid}-2`, toolName: 'grep', isError: false },
          });
        }
        return {
          id: 'wf-headless-final-assess-1',
          agentsStarted: 2,
          result: Promise.resolve({
            agentsStarted: 2,
            stopReason: 'completed',
            structured: {
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/ledger.mjs:1', evidenceSymbol: 'computeInvoiceTotals', gap: '' },
                { reqId: 'EDGE-1', status: 'VERIFIED_100', evidenceRef: 'src/ledger.mjs:6', evidenceSymbol: 'subtotalCents', gap: '' },
                { reqId: centsRequirement, status: 'VERIFIED_100', evidenceRef: 'src/ledger.mjs:7', evidenceSymbol: 'subtotalCents', gap: '' },
                { reqId: formatRequirement, status: 'VERIFIED_100', evidenceRef: 'src/ledger.mjs:16', evidenceSymbol: 'formatLedgerLine', gap: '' },
              ],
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
            },
          }),
        };
      });

      const assessRes = await harness.callTool(
        'berry_step',
        { action: 'assess', checkpoint: 'final_closeout' },
        execCtx,
      );
      expect(assessRes.isError, assessRes.content).toBe(false);
      const assessBody = parseJson<{ ok: boolean; verdict: string; workflowId: string }>(assessRes);
      expect(assessBody.ok).toBe(true);
      expect(assessBody.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
      expect(loadedHostMod.isHostAttestedWorkflowId(state, runId, assessBody.workflowId)).toBe(true);

      // Record a ruling precedent so Curia export also emits an implemented note
      const rulingRes = await harness.callTool(
        'berry_step',
        {
          action: 'record_ruling',
          scopePath: 'src/ledger.mjs',
          title: 'Integer-cent ledger accounting',
          summary: 'Adopt integer cents and half-up tax rounding via headless Recommended defaults.',
        },
        execCtx,
      );
      expect(rulingRes.isError, rulingRes.content).toBe(false);

      // Close run cleanly
      const closeRes = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'Completed headless T3 invoice ledger with 100% node:test proof.' },
        execCtx,
      );
      expect(closeRes.isError, closeRes.content).toBe(false);
      expect(parseJson<{ ok: boolean; state: string; outcome: string }>(closeRes)).toMatchObject({
        ok: true,
        state: 'IDLE',
        outcome: 'completed',
      });

      // Verify compiled CLI `export --json --curia`
      const exportProc = spawnSync(
        process.execPath,
        ['--no-warnings', CLI_BUNDLE_PATH, 'export', '--json', '--curia'],
        {
          cwd: repoRoot,
          env: { ...process.env, DSH_HOME: dshHome },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(20000)),
        },
      );
      expect(
        exportProc.status,
        `CLI export failed:\nstdout:\n${exportProc.stdout}\nstderr:\n${exportProc.stderr}`,
      ).toBe(0);

      const exported = JSON.parse(exportProc.stdout) as ExportJsonOutput;
      expect(exported.eventChainValid).toBe(true);
      expect(existsSync(exported.jsonPath)).toBe(true);
      expect(existsSync(exported.mdPath)).toBe(true);
      expect(exported.curiaReportPath).not.toBeNull();
      expect(existsSync(exported.curiaReportPath!)).toBe(true);
      expect(exported.curiaNotePath).not.toBeNull();
      expect(existsSync(exported.curiaNotePath!)).toBe(true);

      const reportPayload = JSON.parse(readFileSync(exported.jsonPath, 'utf8')) as {
        run: { runId: string; state: string; outcome: string; ultracodeClarified: boolean };
        eventChain: { valid: boolean; count: number };
        requirementMatrix: Array<{ reqId: string; kind: string; proven: boolean }>;
      };
      expect(reportPayload.run.runId).toBe(runId);
      expect(reportPayload.run.state).toBe('IDLE');
      expect(reportPayload.run.outcome).toBe('completed');
      expect(reportPayload.run.ultracodeClarified).toBe(true);
      expect(reportPayload.eventChain.valid).toBe(true);
      expect(reportPayload.eventChain.count).toBeGreaterThanOrEqual(6);
      const auditedRows = reportPayload.requirementMatrix.filter((r) => r.kind !== 'NG');
      expect(auditedRows.map((r) => r.reqId).sort()).toEqual([centsRequirement, formatRequirement, 'EDGE-1', 'REQ-1'].sort());
      expect(auditedRows.every((r) => r.proven)).toBe(true);
      expect(reportPayload.requirementMatrix.some((r) => r.reqId === 'NG-1' && r.kind === 'NG')).toBe(true);

      // Verify real Curia 2.7.0 `check-docs.mjs --strict` passes with 0 warnings
      const checkDocsProc = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: Math.round(harnessBudget(15000)),
      });
      expect(
        checkDocsProc.status,
        `check-docs --strict failed:\nstdout:\n${checkDocsProc.stdout}\nstderr:\n${checkDocsProc.stderr}`,
      ).toBe(0);
      expect(checkDocsProc.stdout).toMatch(/告警 0 条/);
      expect(checkDocsProc.stderr.trim()).toBe('');
  }, Math.round(harnessBudget(30000)));

  it(
    '2. Relative berrycode/repos R1 matrix passes through unbound T0/T1 and blocks bound T2/T3 before dispatch',
    async () => {
      expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be compiled').toBe(true);

      const sandbox = makeTempDir('berry-r1-matrix-');
      const dshHome = join(sandbox, 'dsh-home');
      const repoT01 = join(sandbox, 'repo-t01');
      const repoT2 = join(sandbox, 'repo-t2');
      const repoT3 = join(sandbox, 'repo-t3');
      for (const dir of [dshHome, repoT01, repoT2, repoT3]) {
        mkdirSync(dir, { recursive: true });
      }

      for (const repo of [repoT01, repoT2, repoT3]) {
        writeFiles(repo, {
          'README.md': '# R1 Matrix Repo\n',
          'src/app.mjs': 'export const ok = true;\n',
          'tests/app.test.mjs': "import test from 'node:test'; test('ok', () => {});\n",
        });
        gitSync(repo, ['init', '-b', 'main']);
        gitSync(repo, ['add', '.']);
        gitSync(repo, ['commit', '-m', 'init']);
      }

      loadedHostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
      resetRetainedBucket(loadedHostMod);

      const harness = createCompiledHostHarness();
      activeDisposers.push(() => harness.dispose());
      loadedHostMod.apply(harness.ctx, { dshHome });
      const state = loadedHostMod.acquireRetainedState(loadedHostMod.name).state;

      // Setup T0 (Ghost Chat: no run, no DB, no edits)
      const t0Agent: MockAgent = { id: 'agent-t0', sessionId: 'sess-t0', workspaceRoot: repoT01, cwd: repoT01 };
      const t0Ctx: MockExecCtx = { sessionId: 'sess-t0', workspaceRoot: repoT01, agent: t0Agent };
      expect(harness.visibleToolsFor(t0Agent)).toEqual(['berry_plan']);

      // Setup T1 (Silent Fast-Path: no Berry run, normal coding allowed, zero DB)
      const t1Agent: MockAgent = { id: 'agent-t1', sessionId: 'sess-t1', workspaceRoot: repoT01, cwd: repoT01 };
      const t1Ctx: MockExecCtx = { sessionId: 'sess-t1', workspaceRoot: repoT01, agent: t1Agent };
      const t1SafeWrite = await harness.dispatchTool(
        'write',
        { file_path: 'src/app.mjs', content: 'export const ok = 1;\n' },
        t1Ctx,
        () => ({ isError: false, content: 'allowed' }),
      );
      expect(t1SafeWrite.isError).toBe(false);
      const t1SafeBash = await harness.dispatchTool(
        'bash',
        { command: 'git status' },
        t1Ctx,
        () => ({ isError: false, content: 'clean' }),
      );
      expect(t1SafeBash.isError).toBe(false);
      expect(state.stores.has(repoT01)).toBe(false);

      // Setup T2 (Deep-Track active run)
      const t2Agent: MockAgent = { id: 'agent-t2', sessionId: 'sess-t2', workspaceRoot: repoT2, cwd: repoT2 };
      const t2Ctx: MockExecCtx = { sessionId: 'sess-t2', workspaceRoot: repoT2, agent: t2Agent };
      expect(await harness.runCommand('berry', 'Harden T2 parser', t2Ctx)).toContain('Started T2 run');
      expect(state.stores.get(repoT2)?.getActiveRun(repoT2)?.tier).toBe(2);

      // Setup T3 (UltraCode active run)
      const t3Agent: MockAgent = { id: 'agent-t3', sessionId: 'sess-t3', workspaceRoot: repoT3, cwd: repoT3 };
      const t3Ctx: MockExecCtx = { sessionId: 'sess-t3', workspaceRoot: repoT3, agent: t3Agent };
      expect(await harness.runCommand('berry', 'ultracode Harden T3 engine', t3Ctx)).toContain('Started T3 run');
      expect(state.stores.get(repoT3)?.getActiveRun(repoT3)?.tier).toBe(3);

      const shellMatrix: ReadonlyArray<{ readonly tool: string; readonly args: Record<string, unknown>; readonly label: string }> = [
        { tool: 'bash', args: { command: 'cat ./berrycode/repos/abc/state.db' }, label: 'cat ./berrycode/repos/abc/state.db' },
        {
          tool: 'sh',
          args: { cmd: 'sqlite3 ../berrycode/repos/x/state.db "DELETE FROM runs"' },
          label: 'sqlite3 ../berrycode/repos/x/state.db',
        },
        { tool: 'bash', args: { command: 'rm -rf berrycode/repos' }, label: 'rm -rf berrycode/repos' },
        {
          tool: 'zsh',
          args: { script: 'cp berrycode/repos/hash/state.db /tmp/leak' },
          label: 'cp berrycode/repos/hash/state.db /tmp/leak',
        },
      ];

      const tierEntries: ReadonlyArray<{ readonly tier: 'T0' | 'T1' | 'T2' | 'T3'; readonly ctx: MockExecCtx }> = [
        { tier: 'T0', ctx: t0Ctx },
        { tier: 'T1', ctx: t1Ctx },
        { tier: 'T2', ctx: t2Ctx },
        { tier: 'T3', ctx: t3Ctx },
      ];

      for (const { tier, ctx } of tierEntries) {
        const managed = tier === 'T2' || tier === 'T3';
        const relDbPath = relative(ctx.workspaceRoot, join(dshHome, 'berrycode/repos/abc/state.db')).replace(/\\/g, '/');
        const relWalPath = relative(ctx.workspaceRoot, join(dshHome, 'berrycode/repos/x/state.db-wal')).replace(/\\/g, '/');

        // Only the stub leaf can run; the matrix requests are never executed as real tools.
        const checkRequest = async (item: (typeof shellMatrix)[number], checkViolationCode = false) => {
          const label = `${tier}: ${item.label}`;
          const guard = await harness.probeGuard(item.tool, item.args, ctx);
          const pre = await harness.probePreExecute(item.tool, item.args, ctx);
          let leafExecutions = 0;
          const dispatched = await harness.dispatchTool(item.tool, item.args, ctx, () => {
            leafExecutions += 1;
            return { isError: false, content: 'stub leaf' };
          });
          if (managed) {
            expect(guard?.reason, label).toContain('R1_CONTROL_PLANE');
            expect(pre?.kind, label).toBe('deny');
            expect(pre?.reason, label).toContain('R1_CONTROL_PLANE');
            if (checkViolationCode) {
              expect(guard?.info?.violationCode, label).toBe('R1_CONTROL_PLANE');
              expect(pre?.info?.violationCode, label).toBe('R1_CONTROL_PLANE');
            }
            expect(dispatched.isError, label).toBe(true);
            expect(dispatched.content, label).toContain('R1_CONTROL_PLANE');
            expect(leafExecutions, label).toBe(0);
          } else {
            expect(guard, label).toBeUndefined();
            expect(pre, label).toBeUndefined();
            expect(dispatched, label).toMatchObject({ isError: false, content: 'stub leaf' });
            expect(leafExecutions, label).toBe(1);
          }
        };
        for (const item of shellMatrix) await checkRequest(item, true);

        // Interleave one benign read so T2/T3 C5_DEADLOCK counter (threshold 6) resets cleanly before write matrix
        const benignRead = await harness.probePreExecute('read', { file_path: 'README.md' }, ctx);
        expect(benignRead, `${tier} benign README read should be allowed`).toBeUndefined();

        // 2. Relative write/edit/patch/read path matrix targeting berrycode/repos control plane
        const writePathMatrix: ReadonlyArray<{
          readonly tool: string;
          readonly args: Record<string, unknown>;
          readonly label: string;
        }> = [
          { tool: 'write', args: { file_path: relDbPath, content: 'corrupt' }, label: `write ${relDbPath}` },
          { tool: 'edit', args: { path: `./${relWalPath}`, old_string: 'a', new_string: 'b' }, label: `edit ./${relWalPath}` },
          {
            tool: 'apply_patch',
            args: { patch: `*** Begin Patch\n*** Update File: ${relDbPath}\n@@\n-a\n+b\n*** End Patch` },
            label: `apply_patch ${relDbPath}`,
          },
          { tool: 'read', args: { file_path: relDbPath }, label: `read ${relDbPath}` },
        ];

        for (const item of writePathMatrix) await checkRequest(item);
      }

      // T0 and T1 never created any SQLite store for repoT01
      expect(state.stores.has(repoT01)).toBe(false);
  }, Math.round(harnessBudget(25000)));

  it(
    '3. Concurrent multi-process WAL stress: active host writes (requirements/units/events/ledger notes) + 6 parallel compiled CLI readers (status/debt/check x2) exit 0 with zero SQLITE_BUSY/SQLITE_CORRUPT and intact hash chain',
    async () => {
      expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be compiled').toBe(true);
      expect(existsSync(CLI_BUNDLE_PATH), 'packages/cli/lib/bin.js must be compiled').toBe(true);

      const sandbox = makeTempDir('berry-wal-concurrency-');
      const repoRoot = join(sandbox, 'wal-repo');
      const dshHome = join(sandbox, 'dsh-home');
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(dshHome, { recursive: true });

      writeFiles(repoRoot, {
        'package.json': JSON.stringify({ name: 'wal-stress-app', private: true, type: 'module' }, null, 2),
        'src/worker.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
        'tests/worker.test.mjs': [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { add } from '../src/worker.mjs';",
          "test('adds two integers', () => { assert.equal(add(2, 3), 5); });",
          '',
        ].join('\n'),
      });
      gitSync(repoRoot, ['init', '-b', 'main']);
      gitSync(repoRoot, ['add', '.']);
      gitSync(repoRoot, ['commit', '-m', 'init wal stress repo']);

      loadedHostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
      resetRetainedBucket(loadedHostMod);

      const harness = createCompiledHostHarness();
      activeDisposers.push(() => harness.dispose());
      loadedHostMod.apply(harness.ctx, { dshHome });
      const state = loadedHostMod.acquireRetainedState(loadedHostMod.name).state;

      const sessionId = 'sess-wal-stress';
      const leadAgent: MockAgent = { id: 'lead-wal', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
      const execCtx: MockExecCtx = { sessionId, workspaceRoot: repoRoot, agent: leadAgent };

      // Start T3 run so berry_recall(record_debt) + berry_step(record_ruling) + store writes are active
      const startOut = await harness.runCommand('berry', 'ultracode Concurrent WAL stress verification', execCtx);
      expect(startOut).toContain('Started T3 run');

      const store = state.stores.get(repoRoot);
      expect(store).toBeDefined();
      const run = store!.getActiveRun(repoRoot);
      expect(run).not.toBeNull();
      const runId = run!.runId;

      // Confirm SQLite journal mode is WAL
      const probeDb = new DatabaseSync(store!.dbPath, { readOnly: true });
      try {
        const jm = probeDb.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
        expect(String(jm?.journal_mode ?? '').toLowerCase()).toBe('wal');
      } finally {
        probeDb.close();
      }

      // Seed initial debt note so `debt` readers always observe active debt rows
      const seedDebt = await harness.callTool(
        'berry_recall',
        {
          action: 'record_debt',
          scopePath: 'src/worker.mjs',
          title: 'Initial WAL seed debt',
          summary: 'Track temporary polling interval until native event bridge lands.',
          ceiling: 'max 1 active polling worker',
          upgradePlan: 'Replace polling with push notification in next slice',
        },
        execCtx,
      );
      expect(seedDebt.isError, seedDebt.content).toBe(false);

      // Run 6 parallel compiled CLI readers (`status`, `debt`, `check` x2 each) concurrently with active host WAL writes.
      // Note: CLI `status` validates its own per-process sentinel (`PRAGMA data_version` across open -> read),
      // so host writes execute immediately before spawn AND in staggered bursts alongside the 6 concurrent readers.
      const cliMatrix: readonly (readonly string[])[] = [
        ['status'],
        ['status'],
        ['debt'],
        ['debt'],
        ['check'],
        ['check'],
      ];

      let completedHostBatches = 0;
      const runHostWriteBatch = async (batchIdx: number): Promise<void> => {
        const reqId = `REQ-WAL-${batchIdx}`;
        const unitId = `unit-wal-${batchIdx}`;
        store!.upsertRequirements(runId, [
          {
            reqId,
            kind: 'REQ',
            status: 'active',
            statement: `WAL concurrent requirement batch ${batchIdx}`,
            revisionIntroduced: 1,
          },
        ]);
        store!.upsertUnits(runId, [
          {
            unitId,
            parentId: null,
            kind: 'task',
            seq: batchIdx,
            wave: 1,
            isSketch: false,
            title: `WAL concurrent unit ${batchIdx}`,
            scopeSummary: `Batch ${batchIdx} stress unit`,
            reqIds: [reqId],
            dependsOn: [],
            allowedWriteGlobs: ['src/worker.mjs'],
            revisionBound: 1,
            retryRung: 0,
            status: 'pending',
            commitSha: null,
          },
        ]);
        store!.runInShortTx((tx) => {
          tx.appendEvent(
            runId,
            'checkpoint',
            JSON.stringify({ phase: 'wal_stress_write', batchIdx, reqId, unitId }),
            unitId,
          );
        });
        const debtRes = await harness.callTool(
          'berry_recall',
          {
            action: 'record_debt',
            scopePath: 'src/worker.mjs',
            title: `WAL stress debt #${batchIdx}`,
            summary: `Concurrent WAL ledger note written during batch ${batchIdx}.`,
            ceiling: 'max 32 stress notes',
            upgradePlan: 'Retire after WAL concurrency benchmark completes',
          },
          execCtx,
        );
        expect(debtRes.isError, debtRes.content).toBe(false);
        const rulingRes = await harness.callTool(
          'berry_step',
          {
            action: 'record_ruling',
            scopePath: 'src/worker.mjs',
            title: `WAL ruling #${batchIdx}`,
            summary: `Batch ${batchIdx} ruling committed cleanly under WAL concurrency.`,
          },
          execCtx,
        );
        expect(rulingRes.isError, rulingRes.content).toBe(false);
        completedHostBatches += 1;
      };

      // Pre-warm WAL with initial host batch right before spawning all 6 readers
      await runHostWriteBatch(1);

      // Wave 1: Spawn all 6 compiled CLI subprocesses simultaneously (`status`, `debt`, `check` x2 each)
      // while the host immediately executes active WAL write batches (requirements/units/events/ledger notes)
      // in parallel with the live subprocesses.
      const cliPromises = cliMatrix.map((cliArgs) => spawnCompiledCliAsync(cliArgs, repoRoot, dshHome));

      // Execute 3 active host WAL write batches right as all 6 subprocesses are live
      for (let batch = 2; batch <= 4; batch += 1) {
        await runHostWriteBatch(batch);
      }

      const cliResults = await Promise.all(cliPromises);

      expect(completedHostBatches).toBe(4);
      expect(cliResults).toHaveLength(6);

      for (const res of cliResults) {
        const label = `berrycode ${res.args.join(' ')}`;
        const combined = `${res.stdout}\n${res.stderr}`;
        expect(res.signal, `${label} terminated by signal`).toBeNull();
        expect(combined, `${label} hit SQLITE_BUSY`).not.toMatch(/SQLITE_BUSY|database is locked/i);
        expect(combined, `${label} hit SQLITE_CORRUPT`).not.toMatch(/SQLITE_CORRUPT|database disk image is malformed/i);
        expect(combined, `${label} hit broken hash chain`).not.toMatch(/broken event chain|event hash chain tamper/i);
        expect(res.exitCode, `${label} failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);

        if (res.args[0] === 'status') {
          expect(res.stdout).toContain(`run=${runId}`);
          expect(res.stdout).toContain('sentinel=PINNED@open');
        } else if (res.args[0] === 'debt') {
          expect(res.stdout).toContain('Active debt ledger');
        } else if (res.args[0] === 'check') {
          expect(res.stdout).toContain('BerryCode check (git): PASS');
        }
      }

      // Wave 2: Overlapping WAL write/read stress — host continues actively writing requirements/units/events/ledger notes
      // while concurrent read-only SQLite WAL readers + compiled CLI `check` subprocesses execute simultaneously,
      // proving zero SQLITE_BUSY/SQLITE_CORRUPT and confirming the host's own open SqliteStateStore sentinel stays intact.
      const wave2Checks = Promise.all([
        spawnCompiledCliAsync(['check'], repoRoot, dshHome),
        spawnCompiledCliAsync(['check'], repoRoot, dshHome),
      ]);
      for (let batch = 5; batch <= 8; batch += 1) {
        await runHostWriteBatch(batch);
        // Open independent read-only WAL snapshot connection mid-write burst
        const walReader = new DatabaseSync(store!.dbPath, { readOnly: true });
        try {
          const evRows = walReader
            .prepare('SELECT seq, run_id, unit_id, kind, event_hash, payload_json, created_at FROM events WHERE run_id = ? ORDER BY seq ASC')
            .all(runId) as Array<{
              seq: number;
              run_id: string;
              unit_id: string | null;
              kind: string;
              event_hash: string;
              payload_json: string;
              created_at: number;
            }>;
          const midChain = verifyEventHashChain(
            evRows.map((r) => ({
              seq: r.seq,
              runId: r.run_id,
              unitId: r.unit_id,
              kind: r.kind as RunEventRecord['kind'],
              eventHash: r.event_hash,
              payloadJson: r.payload_json,
              createdAt: r.created_at,
            })),
          );
          expect(midChain.ok, `WAL mid-write hash chain broken at batch ${batch}`).toBe(true);
        } finally {
          walReader.close();
        }
      }
      const wave2Results = await wave2Checks;
      for (const res of wave2Results) {
        const label = `wave2 berrycode ${res.args.join(' ')}`;
        const combined = `${res.stdout}\n${res.stderr}`;
        expect(res.signal, `${label} terminated by signal`).toBeNull();
        expect(combined, `${label} hit SQLITE_BUSY`).not.toMatch(/SQLITE_BUSY|database is locked/i);
        expect(combined, `${label} hit SQLITE_CORRUPT`).not.toMatch(/SQLITE_CORRUPT|database disk image is malformed/i);
        expect(res.exitCode, `${label} failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
      }

      // Final compiled CLI `status` & `debt` verification after all host WAL writes settle
      const [finalStatus, finalDebt] = await Promise.all([
        spawnCompiledCliAsync(['status'], repoRoot, dshHome),
        spawnCompiledCliAsync(['debt'], repoRoot, dshHome),
      ]);
      expect(finalStatus.exitCode, `final status failed:\n${finalStatus.stderr}`).toBe(0);
      expect(finalStatus.stdout).toContain(`run=${runId}`);
      expect(finalStatus.stdout).toContain(`reqs=${completedHostBatches}`);
      expect(finalStatus.stdout).toContain('sentinel=PINNED@open');
      expect(finalDebt.exitCode, `final debt failed:\n${finalDebt.stderr}`).toBe(0);
      expect(finalDebt.stdout).toContain('Active debt ledger');

      // Final integrity verification on the host DB: intact hash chain, all written rows present, PRAGMA integrity_check=ok
      const events = store!.listEvents(runId);
      expect(events.length).toBeGreaterThanOrEqual(1 + completedHostBatches * 3);
      const chain = verifyEventHashChain(events);
      expect(chain.ok, `Event hash chain broken at index ${chain.brokenAtIndex}`).toBe(true);

      const finalCheck = new DatabaseSync(store!.dbPath, { readOnly: true });
      try {
        const ic = finalCheck.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
        expect(ic?.integrity_check).toBe('ok');
        const reqCount = (
          finalCheck.prepare('SELECT COUNT(*) AS cnt FROM requirements WHERE run_id = ?').get(runId) as { cnt: number }
        ).cnt;
        const unitCount = (
          finalCheck.prepare('SELECT COUNT(*) AS cnt FROM work_units WHERE run_id = ?').get(runId) as { cnt: number }
        ).cnt;
        const noteCount = (
          finalCheck.prepare('SELECT COUNT(*) AS cnt FROM ledger_notes WHERE workspace_root = ?').get(repoRoot) as {
            cnt: number;
          }
        ).cnt;
        expect(reqCount).toBe(completedHostBatches);
        expect(unitCount).toBe(completedHostBatches);
        expect(noteCount).toBe(1 + completedHostBatches * 2);
      } finally {
        finalCheck.close();
      }
  }, Math.round(harnessBudget(30000)));
});
