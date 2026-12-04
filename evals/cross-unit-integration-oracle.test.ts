import { execFileSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { DshPreStepDecision, DshUserMessage } from '../packages/dsh-host/src/dsh-types.js';
import {
  verifyAssessmentTruth,
  type AssessmentAuditReport,
  type OracleRecord,
  type RequirementRecord,
} from '../packages/core/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST_BUNDLE_PATH = join(REPO_ROOT, 'packages', 'dsh-host', 'lib', 'index.js');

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
  readonly runInShortTx: <T>(
    fn: (tx: {
      readonly getRun: (id: string) => { readonly runId: string; readonly state: string; readonly outcome: string | null } | null;
      readonly listOracles: (id: string) => readonly OracleRecord[];
      readonly listRequirements: (id: string) => readonly RequirementRecord[];
    }) => T,
  ) => T;
}

interface CompiledHostService {
  readonly getActiveRunSummary: (sessionId: string) => Record<string, unknown> | null;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly disposeAllStores: () => void;
}

interface EvidenceRefCheckResult {
  readonly ok: boolean;
  readonly failures: readonly string[];
}

interface AttestationVerificationResult {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly detail?: string;
  readonly verdict: string;
  readonly truth: {
    readonly verdict: string;
    readonly declaredVerdict: string;
    readonly overridden: boolean;
    readonly blockingGaps: readonly string[];
    readonly uncoveredReqIds: readonly string[];
  };
  readonly envelope: {
    readonly p1AgentsOk: boolean;
    readonly p2ToolEvidenceOk: boolean;
    readonly p3TruthOverridden: boolean;
    readonly p4DiskEvidenceOk: boolean;
    readonly failures: readonly string[];
  };
}

interface CompiledHostModule {
  readonly name: string;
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
  readonly verifyEvidenceRefsOnDisk: (
    repoRoot: string,
    items: readonly {
      readonly reqId: string;
      readonly status: 'VERIFIED_100' | 'PARTIAL' | 'MISSING' | 'DRIFTED';
      readonly evidenceRef: string;
      readonly gap: string;
    }[],
  ) => EvidenceRefCheckResult;
  readonly verifyAttestationEnvelope: (input: {
    readonly workflowId: string;
    readonly mode?: 'workflow' | 'subagent_fallback';
    readonly repoRoot: string;
    readonly minAgents: number;
    readonly agentsStarted: number;
    readonly readOnlyViolations: number;
    readonly readOnlyToolCalls: number;
    readonly activeReqs: readonly RequirementRecord[];
    readonly oracles: readonly OracleRecord[];
    readonly report: AssessmentAuditReport;
  }) => AttestationVerificationResult;
}

interface OracleReceiptBody {
  readonly oracleId: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly coveredPaths: readonly string[];
  readonly errorCode?: string;
  readonly summary: string;
}

interface SubmitUnitBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly unitId?: string;
  readonly unitStatus?: string;
  readonly state?: string;
  readonly failedOracleId?: string;
  readonly retryRung?: number;
  readonly receipts?: readonly OracleReceiptBody[];
}

interface CloseBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly state?: string;
  readonly outcome?: string;
}

const tempRoots: string[] = [];
const hostCleanups: Array<() => void> = [];
let loadedHostMod: CompiledHostModule | undefined;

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

afterEach(() => {
  while (hostCleanups.length > 0) {
    try {
      hostCleanups.pop()?.();
    } catch {
      /* ignore teardown error */
    }
  }
  resetRetainedBucket(loadedHostMod);
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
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

function parseToolJson<T>(res: MockToolResult): T {
  return JSON.parse(res.content) as T;
}

function queryDepIndex(dbPath: string, runId: string): Map<string, string[]> {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare(
        "SELECT source_id, repo_path FROM dep_index WHERE run_id = ? AND source_kind = 'oracle' ORDER BY source_id, repo_path",
      )
      .all(runId) as Array<{ source_id: string; repo_path: string }>;
    const byOracle = new Map<string, string[]>();
    for (const row of rows) {
      const list = byOracle.get(row.source_id) ?? [];
      list.push(row.repo_path);
      byOracle.set(row.source_id, list);
    }
    return byOracle;
  } finally {
    ro.close();
  }
}

function queryOracleStatuses(dbPath: string, runId: string): Map<string, string> {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare('SELECT oracle_id, proof_status FROM oracles WHERE run_id = ? ORDER BY oracle_id')
      .all(runId) as Array<{ oracle_id: string; proof_status: string }>;
    return new Map(rows.map((r) => [r.oracle_id, r.proof_status]));
  } finally {
    ro.close();
  }
}

function createCompiledHostHarness() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const toolsMap = new Map<string, { def: MockToolDef; when?: ((agent?: MockAgent) => boolean) | undefined }>();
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
        id: 'goal-cross-unit-e2e',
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
    submitHumanText: async (agent: MockAgent, turn: number, text: string): Promise<DshPreStepDecision> => {
      const preStep = listeners.get('agent/pre-step')?.[0];
      if (!preStep) throw new Error('Host did not register the pre-step bridge');
      const messages: DshUserMessage[] = [{
        id: `user-turn-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
      }];
      return await preStep({ agent, messages, turn, step: 1 }, async () => ({ kind: 'enter', messages })) as DshPreStepDecision;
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
    callTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
    ): Promise<MockToolResult> => {
      const entry = toolsMap.get(toolName);
      if (!entry) throw new Error(`Tool not registered: ${toolName}`);
      const exec: Record<string, unknown> = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        toolName,
        args,
        sessionId: execCtx.sessionId,
        workspaceRoot: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispose: (): void => {
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    },
  };
}

/**
 * Seeds a realistic git repository containing ONLY the locked test oracles before lock_plan.
 * Neither `src/auth.mjs` nor `src/billing.mjs` exists yet when the plan is locked!
 */
function seedCrossUnitRepo(prefix: string): { readonly root: string; readonly repoRoot: string; readonly dshHome: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeFiles(repoRoot, {
    'package.json': JSON.stringify(
      {
        name: 'cross-unit-auth-billing-fixture',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
    'tests/auth.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { authenticateUser, parseAuthHeader } from '../src/auth.mjs';",
      '',
      "test('authenticateUser issues bearer header for standard tiers', () => {",
      "  const session = authenticateUser('acct-42', 'pro');",
      '  assert.equal(session.ok, true);',
      "  assert.equal(session.accountId, 'acct-42');",
      "  assert.equal(session.tier, 'pro');",
      "  assert.equal(session.header, 'Bearer acct-42:pro');",
      '});',
      '',
      "test('parseAuthHeader extracts principal and rejects malformed tokens', () => {",
      "  assert.deepEqual(parseAuthHeader('Bearer acct-42:pro'), { accountId: 'acct-42', tier: 'pro' });",
      "  assert.equal(parseAuthHeader('Basic invalid'), null);",
      '});',
      '',
    ].join('\n'),
    'tests/billing.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { calculateInvoice, formatReceipt } from '../src/billing.mjs';",
      '',
      "test('calculateInvoice prices seats by tier', () => {",
      "  const invoice = calculateInvoice({ accountId: 'acct-42', tier: 'pro' }, 3);",
      "  assert.equal(invoice.accountId, 'acct-42');",
      '  assert.equal(invoice.unitPriceCents, 2500);',
      '  assert.equal(invoice.totalCents, 7500);',
      '});',
      '',
      "test('formatReceipt serializes deterministic billing receipt', () => {",
      "  const invoice = calculateInvoice({ accountId: 'acct-10', tier: 'starter' }, 2);",
      "  assert.equal(formatReceipt(invoice), 'acct-10:starter:2000');",
      '});',
      '',
    ].join('\n'),
    'tests/integration.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { authenticateUser, parseAuthHeader } from '../src/auth.mjs';",
      "import { calculateInvoice, formatReceipt } from '../src/billing.mjs';",
      '',
      "test('auth session flows cleanly into enterprise billing invoice and receipt', () => {",
      "  const session = authenticateUser('acct-99', 'enterprise');",
      '  const principal = parseAuthHeader(session.header);',
      '  assert.ok(principal !== null);',
      "  assert.equal(principal.accountId, 'acct-99');",
      "  assert.equal(principal.tier, 'enterprise');",
      '  const invoice = calculateInvoice(principal, 4);',
      '  assert.equal(invoice.unitPriceCents, 5000);',
      '  assert.equal(invoice.totalCents, 20000);',
      "  assert.equal(formatReceipt(invoice), 'acct-99:enterprise:20000');",
      '});',
      '',
    ].join('\n'),
  });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry Cross-Unit Eval']);
  gitSync(repoRoot, ['config', 'user.email', 'eval@berrycode.local']);
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: seed auth/billing test oracles']);

  return { root, repoRoot, dshHome };
}

const VALID_AUTH_SOURCE = [
  "const VALID_TIERS = new Set(['starter', 'pro', 'enterprise']);",
  '',
  'export function authenticateUser(accountId, tier = \'starter\') {',
  "  if (!accountId || typeof accountId !== 'string') throw new TypeError('accountId required');",
  "  const normalizedTier = VALID_TIERS.has(tier) ? tier : 'starter';",
  '  return {',
  '    ok: true,',
  '    accountId,',
  '    tier: normalizedTier,',
  '    header: `Bearer ${accountId}:${normalizedTier}`,',
  '  };',
  '}',
  '',
  'export function parseAuthHeader(header) {',
  "  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;",
  "  const [accountId, tier] = header.slice('Bearer '.length).split(':');",
  '  if (!accountId || !tier || !VALID_TIERS.has(tier)) return null;',
  '  return { accountId, tier };',
  '}',
  '',
].join('\n');

/**
 * Satisfies `tests/auth.test.mjs` (`pro` tier + malformed header) while breaking
 * the cross-unit integration contract (`enterprise` tier is downgraded to `pro`).
 */
const BROKEN_INTEGRATION_AUTH_SOURCE = [
  "const SUPPORTED_TIERS = new Set(['starter', 'pro']);",
  '',
  "export function authenticateUser(accountId, tier = 'starter') {",
  "  if (!accountId || typeof accountId !== 'string') throw new TypeError('accountId required');",
  "  const normalizedTier = SUPPORTED_TIERS.has(tier) ? tier : 'pro';",
  '  return {',
  '    ok: true,',
  '    accountId,',
  '    tier: normalizedTier,',
  '    header: `Bearer ${accountId}:${normalizedTier}`,',
  '  };',
  '}',
  '',
  'export function parseAuthHeader(header) {',
  "  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;",
  "  const [accountId, tier] = header.slice('Bearer '.length).split(':');",
  '  if (!accountId || !tier || !SUPPORTED_TIERS.has(tier)) return null;',
  '  return { accountId, tier };',
  '}',
  '',
].join('\n');

const VALID_BILLING_SOURCE = [
  'const TIER_PRICE_CENTS = Object.freeze({',
  '  starter: 1000,',
  '  pro: 2500,',
  '  enterprise: 5000,',
  '});',
  '',
  'export function calculateInvoice(principal, seats) {',
  "  if (!principal || typeof principal.accountId !== 'string') throw new TypeError('principal required');",
  '  if (!Number.isInteger(seats) || seats <= 0) throw new RangeError(\'seats must be positive integer\');',
  '  const unitPriceCents = TIER_PRICE_CENTS[principal.tier];',
  '  if (unitPriceCents === undefined) throw new RangeError(`unknown tier: ${principal.tier}`);',
  '  return {',
  '    accountId: principal.accountId,',
  '    tier: principal.tier,',
  '    seats,',
  '    unitPriceCents,',
  '    totalCents: unitPriceCents * seats,',
  '  };',
  '}',
  '',
  'export function formatReceipt(invoice) {',
  '  return `${invoice.accountId}:${invoice.tier}:${invoice.totalCents}`;',
  '}',
  '',
].join('\n');

function buildCrossUnitPlanArgs(extraReqIds: readonly string[] = []) {
  return {
    action: 'lock_plan',
    reqs: [
      {
        reqId: 'REQ-1',
        kind: 'REQ',
        statement: 'Implement authenticateUser and parseAuthHeader in src/auth.mjs supporting starter/pro/enterprise tiers',
      },
      {
        reqId: 'REQ-2',
        kind: 'REQ',
        statement: 'Implement calculateInvoice and formatReceipt in src/billing.mjs pricing seats by principal tier',
      },
    ],
    units: [
      {
        unitId: 'u-1',
        kind: 'task',
        seq: 1,
        wave: 1,
        title: 'Implement auth module (src/auth.mjs)',
        reqIds: ['REQ-1', ...extraReqIds],
        dependsOn: [],
        allowedWriteGlobs: ['src/auth.mjs'],
      },
      {
        unitId: 'u-2',
        kind: 'task',
        seq: 2,
        wave: 1,
        title: 'Implement billing module (src/billing.mjs)',
        reqIds: ['REQ-2'],
        dependsOn: [],
        allowedWriteGlobs: ['src/billing.mjs'],
      },
    ],
    oracles: [
      {
        oracleId: 'orc-auth',
        kind: 'unit',
        reqIds: ['REQ-1', ...extraReqIds],
        argv: [process.execPath, '--test', 'tests/auth.test.mjs'],
        lockedTestPaths: ['tests/auth.test.mjs'],
        timeoutTier: 'fast_30s',
      },
      {
        oracleId: 'orc-billing',
        kind: 'unit',
        reqIds: ['REQ-2'],
        argv: [process.execPath, '--test', 'tests/billing.test.mjs'],
        lockedTestPaths: ['tests/billing.test.mjs'],
        timeoutTier: 'fast_30s',
      },
      {
        oracleId: 'orc-integration',
        kind: 'integration',
        reqIds: ['REQ-1', 'REQ-2'],
        argv: [process.execPath, '--test', 'tests/integration.test.mjs'],
        lockedTestPaths: ['tests/integration.test.mjs'],
        timeoutTier: 'fast_30s',
      },
    ],
  };
}

async function bootRealBuiltHost(dshHome: string) {
  expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be built').toBe(true);
  const mod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
  loadedHostMod = mod;
  resetRetainedBucket(mod);

  const harness = createCompiledHostHarness();
  hostCleanups.push(() => harness.dispose());
  const service = mod.apply(harness.ctx, { dshHome });
  const state = mod.acquireRetainedState(mod.name).state;
  return { mod, harness, service, state };
}

describe('Cross-Unit Deferred Integration Oracles & P4 Bare evidenceRef (Built packages/dsh-host/lib/index.js)', () => {
  it(
    'Scenario 1: defers cross-unit orc-integration on u-1 when src/billing.mjs is missing, executes both orc-billing & orc-integration on u-2, backfills dep_index across both modules, and closes to IDLE/completed',
    async () => {
      const { repoRoot, dshHome } = seedCrossUnitRepo('berry-cross-unit-s1-');
      const { harness, service, state } = await bootRealBuiltHost(dshHome);

      const sessionId = 'sess-cross-unit-s1';
      const execCtx: MockExecCtx = {
        sessionId,
        workspaceRoot: repoRoot,
        agent: { id: 'lead-s1', sessionId, workspaceRoot: repoRoot, cwd: repoRoot },
      };

      // 1. Start T2 run via /berry
      const startReply = await harness.runCommand(
        'berry',
        'Implement auth (src/auth.mjs) and billing (src/billing.mjs) with cross-unit integration',
        execCtx,
      );
      expect(startReply).toContain('Started T2 run');
      const preflight = await harness.callTool('berry_plan', {
        action: 'preflight', evidence: ['Fixture defines auth, billing, and the shared integration contract'], blockingQuestions: [],
      }, execCtx);
      expect(JSON.parse(preflight.content)).toMatchObject({ ok: true, clarification: { status: 'closed' } });

      const summary = service.getActiveRunSummary(sessionId);
      expect(summary).not.toBeNull();
      const runId = String(summary!.runId);
      expect(summary!.state).toBe('SCOPING');

      const store = state.stores.get(repoRoot);
      expect(store).toBeDefined();

      // 2. Lock plan with REQ-1, REQ-2, orc-auth, orc-billing, and cross-unit orc-integration ([REQ-1, REQ-2])
      expect(existsSync(join(repoRoot, 'src/auth.mjs'))).toBe(false);
      expect(existsSync(join(repoRoot, 'src/billing.mjs'))).toBe(false);

      const lockRes = await harness.callTool('berry_plan', buildCrossUnitPlanArgs(), execCtx);
      expect(lockRes.isError, lockRes.content).toBe(false);
      expect(parseToolJson<Record<string, unknown>>(lockRes)).toMatchObject({
        ok: true,
        state: 'EXECUTING',
        reqsUpserted: 2,
        unitsUpserted: 2,
        oraclesUpserted: 3,
      });

      // 3. Claim u-1 and create ONLY src/auth.mjs (src/billing.mjs still does NOT exist!)
      const claimU1 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx);
      expect(claimU1.isError, claimU1.content).toBe(false);

      writeFiles(repoRoot, { 'src/auth.mjs': VALID_AUTH_SOURCE });
      expect(existsSync(join(repoRoot, 'src/auth.mjs'))).toBe(true);
      expect(existsSync(join(repoRoot, 'src/billing.mjs'))).toBe(false);

      // 4. Submit u-1 -> MUST SUCCEED: executes orc-auth and DEFERS orc-integration (no missing-module failure!)
      const submitU1 = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-1', summary: 'Implemented src/auth.mjs' },
        execCtx,
      );
      expect(submitU1.isError, submitU1.content).toBe(false);
      const u1Body = parseToolJson<SubmitUnitBody>(submitU1);
      expect(u1Body).toMatchObject({
        ok: true,
        unitId: 'u-1',
        unitStatus: 'done',
        state: 'EXECUTING',
      });

      const u1OracleIds = (u1Body.receipts ?? []).map((r) => r.oracleId);
      expect(u1OracleIds).toEqual(['orc-auth']);
      expect(u1Body.receipts?.[0]?.ok).toBe(true);
      expect(u1Body.receipts?.[0]?.passedCount).toBe(2);

      // Confirm SQLite oracle states: orc-auth proven, orc-billing & orc-integration still unverified (deferred)
      const statusesAfterU1 = queryOracleStatuses(store!.dbPath, runId);
      expect(statusesAfterU1.get('orc-auth')).toBe('proven');
      expect(statusesAfterU1.get('orc-billing')).toBe('unverified');
      expect(statusesAfterU1.get('orc-integration')).toBe('unverified');

      const depIndexAfterU1 = queryDepIndex(store!.dbPath, runId);
      expect(depIndexAfterU1.get('orc-auth')).toEqual(expect.arrayContaining(['src/auth.mjs']));
      expect(depIndexAfterU1.get('orc-integration')).toBeUndefined();

      // 5. Claim u-2, create src/billing.mjs, and submit u-2
      const claimU2 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx);
      expect(claimU2.isError, claimU2.content).toBe(false);

      writeFiles(repoRoot, { 'src/billing.mjs': VALID_BILLING_SOURCE });
      expect(existsSync(join(repoRoot, 'src/billing.mjs'))).toBe(true);

      const submitU2 = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-2', summary: 'Implemented src/billing.mjs' },
        execCtx,
      );
      expect(submitU2.isError, submitU2.content).toBe(false);
      const u2Body = parseToolJson<SubmitUnitBody>(submitU2);
      expect(u2Body).toMatchObject({
        ok: true,
        unitId: 'u-2',
        unitStatus: 'done',
        state: 'VERIFYING',
      });

      // Assert BOTH orc-billing AND deferred orc-integration executed and passed on u-2!
      const u2Receipts = u2Body.receipts ?? [];
      expect(u2Receipts.map((r) => r.oracleId).sort()).toEqual(['orc-billing', 'orc-integration']);
      const billingReceipt = u2Receipts.find((r) => r.oracleId === 'orc-billing')!;
      const integrationReceipt = u2Receipts.find((r) => r.oracleId === 'orc-integration')!;
      expect(billingReceipt.ok).toBe(true);
      expect(billingReceipt.passedCount).toBe(2);
      expect(integrationReceipt.ok).toBe(true);
      expect(integrationReceipt.passedCount).toBe(1);
      expect(integrationReceipt.coveredPaths).toEqual(expect.arrayContaining(['src/auth.mjs', 'src/billing.mjs']));

      // Confirm SQLite oracles all proven and dep_index backfilled across BOTH modules
      const statusesAfterU2 = queryOracleStatuses(store!.dbPath, runId);
      expect(statusesAfterU2.get('orc-auth')).toBe('proven');
      expect(statusesAfterU2.get('orc-billing')).toBe('proven');
      expect(statusesAfterU2.get('orc-integration')).toBe('proven');

      const depIndex = queryDepIndex(store!.dbPath, runId);
      expect(depIndex.get('orc-auth')).toEqual(expect.arrayContaining(['src/auth.mjs']));
      expect(depIndex.get('orc-billing')).toEqual(expect.arrayContaining(['src/billing.mjs']));
      expect(depIndex.get('orc-integration')).toEqual(expect.arrayContaining(['src/auth.mjs', 'src/billing.mjs']));

      // 6. Close succeeds -> Run transitions VERIFYING -> IDLE / completed
      const closeRes = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'Auth, billing, and cross-unit integration verified.' },
        execCtx,
      );
      expect(closeRes.isError, closeRes.content).toBe(false);
      expect(parseToolJson<CloseBody>(closeRes)).toMatchObject({
        ok: true,
        state: 'IDLE',
        outcome: 'completed',
      });

      const finalRun = store!.runInShortTx((tx) => tx.getRun(runId));
      expect(finalRun).toMatchObject({ state: 'IDLE', outcome: 'completed' });
  }, Math.round(harnessBudget(30000)));

  it(
    'Scenario 2: supports out-of-order execution (u-2 before u-1), fails u-1 with ORACLE_FAILED on broken integration contract, blocks close until fixed and re-proven',
    async () => {
      const { repoRoot, dshHome } = seedCrossUnitRepo('berry-cross-unit-s2-');
      const { harness, service, state } = await bootRealBuiltHost(dshHome);

      const sessionId = 'sess-cross-unit-s2';
      const execCtx: MockExecCtx = {
        sessionId,
        workspaceRoot: repoRoot,
        agent: { id: 'lead-s2', sessionId, workspaceRoot: repoRoot, cwd: repoRoot },
      };

      const startReply = await harness.runCommand(
        'berry',
        'Out-of-order billing before auth with cross-unit integration gate',
        execCtx,
      );
      expect(startReply).toContain('Started T2 run');
      const preflight = await harness.callTool('berry_plan', {
        action: 'preflight', evidence: ['Fixture defines auth, billing, and the shared integration contract'], blockingQuestions: [],
      }, execCtx);
      expect(JSON.parse(preflight.content)).toMatchObject({ ok: true, clarification: { status: 'closed' } });

      const runId = String(service.getActiveRunSummary(sessionId)!.runId);
      const store = state.stores.get(repoRoot)!;

      const lockRes = await harness.callTool('berry_plan', buildCrossUnitPlanArgs(), execCtx);
      expect(lockRes.isError, lockRes.content).toBe(false);

      // 1. Out-of-order: Claim & submit u-2 FIRST (src/billing.mjs exists, src/auth.mjs does NOT exist!)
      const claimU2 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx);
      expect(claimU2.isError, claimU2.content).toBe(false);

      writeFiles(repoRoot, { 'src/billing.mjs': VALID_BILLING_SOURCE });
      expect(existsSync(join(repoRoot, 'src/billing.mjs'))).toBe(true);
      expect(existsSync(join(repoRoot, 'src/auth.mjs'))).toBe(false);

      const submitU2 = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-2', summary: 'Implemented src/billing.mjs first' },
        execCtx,
      );
      expect(submitU2.isError, submitU2.content).toBe(false);
      const u2Body = parseToolJson<SubmitUnitBody>(submitU2);
      expect(u2Body).toMatchObject({
        ok: true,
        unitId: 'u-2',
        unitStatus: 'done',
        state: 'EXECUTING',
      });
      // Only orc-billing ran; orc-integration was deferred!
      expect((u2Body.receipts ?? []).map((r) => r.oracleId)).toEqual(['orc-billing']);
      expect(queryOracleStatuses(store.dbPath, runId).get('orc-integration')).toBe('unverified');

      // 2. Claim u-1 and write src/auth.mjs with a BROKEN integration contract (downgrades enterprise -> pro)
      const claimU1 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx);
      expect(claimU1.isError, claimU1.content).toBe(false);

      writeFiles(repoRoot, { 'src/auth.mjs': BROKEN_INTEGRATION_AUTH_SOURCE });

      // Submit u-1 -> orc-auth PASSES locally, then orc-integration EXECUTES and FAILS with ORACLE_FAILED!
      const brokenSubmit = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-1', summary: 'Implemented src/auth.mjs without enterprise tier' },
        execCtx,
      );
      expect(brokenSubmit.isError).toBe(true);
      const brokenBody = parseToolJson<SubmitUnitBody>(brokenSubmit);
      expect(brokenBody).toMatchObject({
        ok: false,
        code: 'ORACLE_FAILED',
        failedOracleId: 'orc-integration',
        state: 'EXECUTING',
        retryRung: 1,
      });
      // V2 起宿主对**首次 ORACLE_FAILED** 自动触发 Flaky 确认探针（autoFlakyProbe 默认 true），
      // 探针会为同一个 oracle 追加 1-2 条证据，因此这里钉的是「哪些 oracle 被请求过、谁失败」，
      // 而不是把探针证据当成重复请求。断言强度不降：顺序、集合、成败、上界都在。
      const brokenIds = (brokenBody.receipts ?? []).map((r) => r.oracleId);
      expect([...new Set(brokenIds)]).toEqual(['orc-auth', 'orc-integration']);
      expect(brokenIds[0]).toBe('orc-auth');
      expect(brokenIds.filter((id) => id === 'orc-integration').length).toBeLessThanOrEqual(3); // 1 次真实运行 + 至多 2 次探针
      expect(brokenIds).not.toContain('orc-billing');
      expect(brokenBody.receipts?.[0]?.ok).toBe(true);
      expect(brokenBody.receipts?.[1]?.ok).toBe(false);

      const statusesWhileBroken = queryOracleStatuses(store.dbPath, runId);
      expect(statusesWhileBroken.get('orc-auth')).toBe('proven');
      expect(statusesWhileBroken.get('orc-billing')).toBe('proven');
      expect(statusesWhileBroken.get('orc-integration')).toBe('failed');

      // 3. Attempting close while orc-integration is failed MUST BE BLOCKED!
      const blockedClose = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'Attempt premature close despite integration failure' },
        execCtx,
      );
      expect(blockedClose.isError).toBe(true);
      const blockedCloseBody = parseToolJson<CloseBody>(blockedClose);
      expect(blockedCloseBody.ok).toBe(false);
      expect(['INVALID_TRANSITION', 'GUARD_BLOCKED']).toContain(blockedCloseBody.code);
      expect(store.runInShortTx((tx) => tx.getRun(runId))?.state).toBe('EXECUTING');

      // 4. Fix src/auth.mjs integration contract and re-submit u-1
      writeFiles(repoRoot, { 'src/auth.mjs': VALID_AUTH_SOURCE });

      const fixedSubmit = await harness.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-1', summary: 'Fixed enterprise tier contract in src/auth.mjs' },
        execCtx,
      );
      expect(fixedSubmit.isError, fixedSubmit.content).toBe(false);
      const fixedBody = parseToolJson<SubmitUnitBody>(fixedSubmit);
      expect(fixedBody).toMatchObject({
        ok: true,
        unitId: 'u-1',
        unitStatus: 'done',
        state: 'VERIFYING',
      });
      const fixedIds = (fixedBody.receipts ?? []).map((r) => r.oracleId);
      expect([...new Set(fixedIds)]).toEqual(['orc-auth', 'orc-integration']);
      expect(fixedBody.receipts?.every((r) => r.ok)).toBe(true);

      // Confirm orc-integration is now proven and dep_index spans both src/auth.mjs & src/billing.mjs
      expect(queryOracleStatuses(store.dbPath, runId).get('orc-integration')).toBe('proven');
      expect(queryDepIndex(store.dbPath, runId).get('orc-integration')).toEqual(
        expect.arrayContaining(['src/auth.mjs', 'src/billing.mjs']),
      );

      // 5. Close NOW succeeds -> IDLE / completed
      const closeRes = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'Out-of-order units fixed and cross-unit integration re-proven.' },
        execCtx,
      );
      expect(closeRes.isError, closeRes.content).toBe(false);
      expect(parseToolJson<CloseBody>(closeRes)).toMatchObject({
        ok: true,
        state: 'IDLE',
        outcome: 'completed',
      });
      expect(store.runInShortTx((tx) => tx.getRun(runId))).toMatchObject({
        state: 'IDLE',
        outcome: 'completed',
      });
  }, Math.round(harnessBudget(30000)));

  it(
    'Scenario 3: enforces P4 bare path:line evidenceRef — accepts src/auth.mjs:1 and rejects hallucinated/out-of-range/non-bare refs with SHELL_WORKFLOW_REJECTED',
    async () => {
      const { repoRoot, dshHome } = seedCrossUnitRepo('berry-cross-unit-s3-');
      const { mod, harness, service, state } = await bootRealBuiltHost(dshHome);

      // Confirm the built host workflow prompt explicitly instructs bare path:line evidenceRef
      expect(mod.ASSESSMENT_WORKFLOW_SCRIPT).toContain('SINGLE bare repo-relative path:line');

      const sessionId = 'sess-cross-unit-s3';
      const execCtx: MockExecCtx = {
        sessionId,
        workspaceRoot: repoRoot,
        agent: { id: 'lead-s3', sessionId, workspaceRoot: repoRoot, cwd: repoRoot },
      };

      // 1. Boot a T3 UltraCode run through preflight -> clarification -> lock_plan -> u-1 & u-2 -> VERIFYING
      const startReply = await harness.runCommand(
        'berry',
        'ultracode "Implement auth and billing modules with strict P4 closeout proof" --budget 10 --hours 1',
        execCtx,
      );
      expect(startReply).toContain('Started T3 run');

      const runId = String(service.getActiveRunSummary(sessionId)!.runId);
      const store = state.stores.get(repoRoot)!;

      harness.setWorkflowHandler(async (opts) => {
        expect(opts.script).toBe(mod.PREFLIGHT_WORKFLOW_SCRIPT);
        for (let i = 1; i <= 3; i += 1) {
          harness.emit('session/event', { type: 'tool/executed', agentId: `pf-crossuniti999-reader-${i}`, toolName: 'read', payload: { callId: `pf-crossuniti999-read-${i}` } });
        }
        return {
          id: 'wf-preflight-s3',
          agentsStarted: 4,
          result: Promise.resolve({
            codebaseSummary: 'Auth and billing ESM fixture with node --test oracles.',
            candidateRequirements: [
              { id: 'REQ-1', kind: 'REQ', statement: 'Auth module in src/auth.mjs', source: 'objective' },
              { id: 'REQ-2', kind: 'REQ', statement: 'Billing module in src/billing.mjs', source: 'objective' },
            ],
            autoResolvedDecisions: [
              { topic: 'Test runner', decision: 'Use node --test', evidence: 'tests/auth.test.mjs:1' },
            ],
            blockingQuestions: [{
              id: 'Q1', header: 'Supported tiers', question: 'Which billing tiers must auth and billing support?',
              recommendedOptionId: 'A', multi_select: false, options: [
                { id: 'A', label: 'Starter and pro only', description: 'Exclude enterprise from this release' },
                { id: 'B', label: 'Starter, pro, and enterprise', description: 'Apply the same tier contract in both modules' },
              ],
            }],
          }),
        };
      });

      const preflightRes = await harness.callTool('berry_plan', { action: 'preflight' }, execCtx);
      expect(preflightRes.isError, preflightRes.content).toBe(false);
      const preflight = JSON.parse(preflightRes.content) as { clarification: { roundId: string } };
      expect(preflight).toMatchObject({ ok: true, workflowId: 'wf-preflight-s3', clarification: { status: 'awaiting' } });

      const reply = await harness.submitHumanText(execCtx.agent, 2, `berry reply ${preflight.clarification.roundId} Q1=B`);
      expect(reply).toMatchObject({ kind: 'enter', messages: [{ content: [{ text: expect.stringContaining('authenticated clarification reply') }] }] });
      const clarityReqId = `CLAR-${runId}-1-Q1`;
      const clarRes = await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
      expect(clarRes.isError, clarRes.content).toBe(false);
      expect(JSON.parse(clarRes.content)).toMatchObject({ ok: true, clarification: { status: 'closed', clarityReqIds: [clarityReqId] } });


      const lockRes = await harness.callTool('berry_plan', buildCrossUnitPlanArgs([clarityReqId]), execCtx);
      expect(lockRes.isError, lockRes.content).toBe(false);

      // Execute u-1 then u-2 so all oracles (including orc-integration) are proven and run reaches VERIFYING
      expect((await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx)).isError).toBe(
        false,
      );
      writeFiles(repoRoot, { 'src/auth.mjs': VALID_AUTH_SOURCE });
      expect((await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'u-1' }, execCtx)).isError).toBe(
        false,
      );

      expect((await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).isError).toBe(
        false,
      );
      writeFiles(repoRoot, { 'src/billing.mjs': VALID_BILLING_SOURCE });
      const u2Res = await harness.callTool('berry_step', { action: 'submit_unit', unitId: 'u-2' }, execCtx);
      expect(u2Res.isError, u2Res.content).toBe(false);
      expect(parseToolJson<SubmitUnitBody>(u2Res).state).toBe('VERIFYING');

      const { activeReqs, oracles } = store.runInShortTx((tx) => ({
        activeReqs: tx.listRequirements(runId).filter((r) => r.status === 'active'),
        oracles: tx.listOracles(runId),
      }));

      const makeReport = (authRef: string, billingRef = 'src/billing.mjs:1'): AssessmentAuditReport => ({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: authRef, evidenceSymbol: 'authenticateUser', gap: '' },
          { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: billingRef, evidenceSymbol: 'TIER_PRICE_CENTS', gap: '' },
          { reqId: clarityReqId, status: 'VERIFIED_100', evidenceRef: authRef, evidenceSymbol: 'authenticateUser', gap: '' },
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
        remediationTasks: [],
      });

      // 2. Direct P3 (verifyAssessmentTruth) + P4 (verifyEvidenceRefsOnDisk / verifyAttestationEnvelope) checks
      const bareReport = makeReport('src/auth.mjs:1', 'src/billing.mjs:1');
      const truthCheck = verifyAssessmentTruth(activeReqs, oracles, bareReport);
      expect(truthCheck).toMatchObject({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        overridden: false,
        blockingGaps: [],
        uncoveredReqIds: [],
      });

      expect(mod.verifyEvidenceRefsOnDisk(repoRoot, bareReport.requirementAudit)).toEqual({
        ok: true,
        failures: [],
      });

      const bareEnvelope = mod.verifyAttestationEnvelope({
        workflowId: 'wf-direct-bare-ok',
        repoRoot,
        minAgents: 2,
        agentsStarted: 2,
        readOnlyViolations: 0,
        readOnlyToolCalls: 2,
        activeReqs,
        oracles,
        report: bareReport,
      });
      expect(bareEnvelope.ok).toBe(true);
      expect(bareEnvelope.verdict).toBe('READY_FOR_100PCT_CLOSEOUT');
      expect(bareEnvelope.envelope.p4DiskEvidenceOk).toBe(true);

      // Reject hallucinated, out-of-range, and non-bare evidenceRef variants with SHELL_WORKFLOW_REJECTED
      const badRefs = [
        { label: 'hallucinated missing file', ref: 'src/ghost.mjs:99', expectedFragment: 'file not found' },
        { label: 'out-of-range line number', ref: 'src/auth.mjs:9999', expectedFragment: 'out of range' },
        { label: 'non-bare parenthetical note', ref: 'src/auth.mjs:1 (exports authenticateUser)', expectedFragment: 'invalid evidenceRef' },
        { label: 'non-bare line range', ref: 'src/auth.mjs:1-5', expectedFragment: 'invalid evidenceRef' },
        { label: 'non-bare multi-ref comma list', ref: 'src/auth.mjs:1, src/billing.mjs:1', expectedFragment: 'file not found' },
        { label: 'missing line number', ref: 'src/auth.mjs', expectedFragment: 'invalid evidenceRef' },
        { label: 'zero line number', ref: 'src/auth.mjs:0', expectedFragment: 'invalid evidenceRef' },
        { label: 'repo escape path', ref: '../outside.mjs:1', expectedFragment: 'escapes repoRoot' },
      ] as const;

      for (const { label, ref, expectedFragment } of badRefs) {
        const res = mod.verifyAttestationEnvelope({
          workflowId: `wf-direct-bad-${label.replace(/\s+/g, '-')}`,
          repoRoot,
          minAgents: 2,
          agentsStarted: 2,
          readOnlyViolations: 0,
          readOnlyToolCalls: 2,
          activeReqs,
          oracles,
          report: makeReport(ref),
        });
        expect(res.ok, `Expected P4 rejection for ${label} (${ref})`).toBe(false);
        expect(res.errorCode, `Expected SHELL_WORKFLOW_REJECTED for ${label}`).toBe('SHELL_WORKFLOW_REJECTED');
        expect(res.envelope.p4DiskEvidenceOk).toBe(false);
        expect(res.detail ?? '').toContain(expectedFragment);
      }

      // 3. Full host E2E via berry_step(action='assess', checkpoint='final_100pct') on built bundle
      const runAssessWithRef = async (workflowId: string, authRef: string, billingRef = 'src/billing.mjs:1') => {
        harness.setWorkflowHandler(async (opts) => {
          expect(opts.script).toBe(mod.ASSESSMENT_WORKFLOW_SCRIPT);
          expect(opts.meta).toEqual(mod.ASSESSMENT_WORKFLOW_META);
          harness.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-req',
            toolName: 'read',
            payload: { callId: `${workflowId}-1` },
          });
          harness.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-ev',
            toolName: 'grep',
            payload: { callId: `${workflowId}-2` },
          });
          return {
            id: workflowId,
            agentsStarted: 2,
            result: Promise.resolve(makeReport(authRef, billingRef)),
          };
        });
        return harness.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx);
      };

      // 3a. Hallucinated file src/ghost.mjs:99 -> SHELL_WORKFLOW_REJECTED (P4 file not found)
      const ghostAssess = await runAssessWithRef('wf-e2e-ghost', 'src/ghost.mjs:99');
      expect(ghostAssess.isError).toBe(true);
      const ghostBody = parseToolJson<{ ok: boolean; code?: string; detail?: string }>(ghostAssess);
      expect(ghostBody).toMatchObject({
        ok: false,
        code: 'SHELL_WORKFLOW_REJECTED',
      });
      expect(ghostBody.detail ?? '').toContain('file not found');
      expect(mod.isHostAttestedWorkflowId(state, runId, 'wf-e2e-ghost')).toBe(false);

      // 3b. Out-of-range line src/auth.mjs:9999 -> SHELL_WORKFLOW_REJECTED (P4 out of range)
      const oobAssess = await runAssessWithRef('wf-e2e-oob', 'src/auth.mjs:9999');
      expect(oobAssess.isError).toBe(true);
      const oobBody = parseToolJson<{ ok: boolean; code?: string; detail?: string }>(oobAssess);
      expect(oobBody).toMatchObject({
        ok: false,
        code: 'SHELL_WORKFLOW_REJECTED',
      });
      expect(oobBody.detail ?? '').toContain('out of range');
      expect(mod.isHostAttestedWorkflowId(state, runId, 'wf-e2e-oob')).toBe(false);

      // 3c. Non-bare annotated ref src/auth.mjs:1 (exports authenticateUser) -> SHELL_WORKFLOW_REJECTED (P4 invalid evidenceRef)
      const nonBareAssess = await runAssessWithRef('wf-e2e-nonbare', 'src/auth.mjs:1 (exports authenticateUser)');
      expect(nonBareAssess.isError).toBe(true);
      const nonBareBody = parseToolJson<{ ok: boolean; code?: string; detail?: string }>(nonBareAssess);
      expect(nonBareBody).toMatchObject({
        ok: false,
        code: 'SHELL_WORKFLOW_REJECTED',
      });
      expect(nonBareBody.detail ?? '').toContain('invalid evidenceRef');
      expect(mod.isHostAttestedWorkflowId(state, runId, 'wf-e2e-nonbare')).toBe(false);

      // Premature close before passing P4 must still be blocked!
      const blockedClose = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'Attempt close before valid bare evidenceRef' },
        execCtx,
      );
      expect(blockedClose.isError).toBe(true);
      expect(parseToolJson<CloseBody>(blockedClose)).toMatchObject({
        ok: false,
        code: 'ULTRACODE_ASSESSMENT_REQUIRED',
      });

      // 3d. Valid bare refs src/auth.mjs:1 & src/billing.mjs:1 -> ACCEPTED & attested!
      const validAssess = await runAssessWithRef('wf-e2e-bare-ok', 'src/auth.mjs:1', 'src/billing.mjs:1');
      expect(validAssess.isError, validAssess.content).toBe(false);
      expect(parseToolJson<Record<string, unknown>>(validAssess)).toMatchObject({
        ok: true,
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        workflowId: 'wf-e2e-bare-ok',
      });
      expect(mod.isHostAttestedWorkflowId(state, runId, 'wf-e2e-bare-ok')).toBe(true);

      // 4. Close now succeeds with IDLE / completed!
      const closeRes = await harness.callTool(
        'berry_step',
        { action: 'close', finalSummary: 'T3 closeout verified with bare P4 evidenceRef proofs.' },
        execCtx,
      );
      expect(closeRes.isError, closeRes.content).toBe(false);
      expect(parseToolJson<CloseBody>(closeRes)).toMatchObject({
        ok: true,
        state: 'IDLE',
        outcome: 'completed',
      });
  }, Math.round(harnessBudget(30000)));
});
