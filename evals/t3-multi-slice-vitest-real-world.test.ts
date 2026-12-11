import { execFileSync, spawnSync } from 'node:child_process';
import { harnessBudget } from '../examples/perf-budget.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REUSE_CATALOG_MAX_BYTES } from '../packages/core/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const HOST_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE_PATH = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');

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
  readonly getActiveRun: (workspaceRoot: string) => {
    readonly runId: string;
    readonly tier: number;
    readonly state: string;
    readonly outcome: string | null;
    readonly workspaceTreeEpoch: number;
    readonly ultracodeClarified: boolean;
  } | null;
  readonly runInShortTx: <T>(
    fn: (tx: {
      readonly getRun: (id: string) => {
        readonly runId: string;
        readonly tier: number;
        readonly state: string;
        readonly outcome: string | null;
        readonly workspaceTreeEpoch: number;
      } | null;
      readonly listUnits: (id: string) => readonly {
        readonly unitId: string;
        readonly parentId: string | null;
        readonly kind: string;
        readonly isSketch: boolean;
        readonly status: string;
        readonly reqIds: readonly string[];
      }[];
      readonly listOracles: (id: string) => readonly {
        readonly oracleId: string;
        readonly proofStatus: string;
        readonly dirtyEpoch: number;
        readonly provenEpoch: number | null;
      }[];
    }) => T,
  ) => T;
}

interface CompiledHostState {
  readonly stores: Map<string, CompiledHostStore>;
  readonly reuseCatalogs: Map<string, string>;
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

interface OracleReceiptBody {
  readonly oracleId: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly coveredPaths: readonly string[];
  readonly v8DiffCoverage: number | null;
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
  readonly sliceCloseoutRequired?: string;
  readonly receipts?: readonly OracleReceiptBody[];
}

interface AssessBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly checkpoint?: string;
  readonly verdict?: string;
  readonly workflowId?: string;
  readonly state?: string;
  readonly remediationTasks?: readonly unknown[];
}

interface CloseBody {
  readonly ok: boolean;
  readonly code?: string;
  readonly detail?: string;
  readonly runId?: string;
  readonly state?: string;
  readonly outcome?: string;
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

function queryOracleClosureHashes(
  dbPath: string,
  runId: string,
): Map<string, Record<string, string>> {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare('SELECT oracle_id, locked_closure_hashes_json FROM oracles WHERE run_id = ? ORDER BY oracle_id')
      .all(runId) as Array<{ oracle_id: string; locked_closure_hashes_json: string }>;
    return new Map(
      rows.map((r) => [r.oracle_id, JSON.parse(r.locked_closure_hashes_json || '{}') as Record<string, string>]),
    );
  } finally {
    ro.close();
  }
}

function queryOracleStates(
  dbPath: string,
  runId: string,
): Map<string, { readonly proofStatus: string; readonly dirtyEpoch: number; readonly provenEpoch: number | null }> {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare('SELECT oracle_id, proof_status, dirty_epoch, proven_epoch FROM oracles WHERE run_id = ? ORDER BY oracle_id')
      .all(runId) as Array<{
        oracle_id: string;
        proof_status: string;
        dirty_epoch: number;
        proven_epoch: number | null;
      }>;
    return new Map(
      rows.map((r) => [
        r.oracle_id,
        { proofStatus: r.proof_status, dirtyEpoch: r.dirty_epoch, provenEpoch: r.proven_epoch },
      ]),
    );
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
        id: 'goal-t3-multi-slice-vitest',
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
      const exec: Record<string, unknown> = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
    },
    dispatchTool: async (
      toolName: string,
      args: Record<string, unknown>,
      execCtx: MockExecCtx,
      leaf: () => Promise<MockToolResult> | MockToolResult,
    ): Promise<MockToolResult> => {
      const exec: Record<string, unknown> = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, leaf);
    },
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

function seedCommerceVitestRepo(repoRoot: string): void {
  writeFiles(repoRoot, {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify(
      {
        name: 't3-multi-slice-vitest-commerce',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
    'vitest.config.mjs': [
      'export default {',
      '  test: {',
      '    globals: true,',
      "    environment: 'node',",
      "    pool: 'threads',",
      '    poolOptions: { threads: { singleThread: true } },',
      "    setupFiles: ['./tests/setup.mjs'],",
      '  },',
      '};',
      '',
    ].join('\n'),
    'tests/setup.mjs': [
      'globalThis.__BERRY_COMMERCE_ENV__ = {',
      "  baseCurrency: 'USD',",
      '  rates: { USD: 1, EUR: 1.1, GBP: 1.25 },',
      '  taxRate: 0.08,',
      '};',
      '',
    ].join('\n'),
    'tests/currency.test.mjs': [
      "import { convertToBaseCurrency, roundMoney } from '../src/currency.mjs';",
      '',
      "describe('currency conversion helpers', () => {",
      "  it('converts EUR and GBP amounts into USD base currency using setup rates', () => {",
      '    const env = globalThis.__BERRY_COMMERCE_ENV__;',
      "    expect(env?.baseCurrency).toBe('USD');",
      "    expect(convertToBaseCurrency(100, 'EUR', env.rates)).toBe(110);",
      "    expect(convertToBaseCurrency(40, 'GBP', env.rates)).toBe(50);",
      "    expect(convertToBaseCurrency(19.995, 'USD', env.rates)).toBe(20);",
      '  });',
      '',
      "  it('rounds fractional currency amounts to 2 decimal places', () => {",
      '    expect(roundMoney(12.345)).toBe(12.35);',
      '    expect(roundMoney(12.344)).toBe(12.34);',
      '  });',
      '});',
      '',
    ].join('\n'),
    'tests/cart-integration.test.mjs': [
      "import { convertToBaseCurrency, roundMoney } from '../src/currency.mjs';",
      "import { addCartItem, calculateCartSubtotal, createCart } from '../src/cart.mjs';",
      '',
      "describe('cart + currency integration', () => {",
      "  it('aggregates multi-currency line items into USD subtotal', () => {",
      '    const env = globalThis.__BERRY_COMMERCE_ENV__;',
      '    let cart = createCart();',
      "    cart = addCartItem(cart, { sku: 'BOOK', unitPrice: 50, currency: 'EUR', qty: 2 });",
      "    cart = addCartItem(cart, { sku: 'MUG', unitPrice: 20, currency: 'GBP', qty: 1 });",
      '    const subtotal = calculateCartSubtotal(cart, env.rates);',
      "    const expected = roundMoney(convertToBaseCurrency(100, 'EUR', env.rates) + convertToBaseCurrency(20, 'GBP', env.rates));",
      '    expect(subtotal).toBe(135);',
      '    expect(subtotal).toBe(expected);',
      '  });',
      '});',
      '',
    ].join('\n'),
    'tests/discount.test.mjs': [
      "import { applyPromoDiscount } from '../src/discount.mjs';",
      '',
      "describe('discount rules', () => {",
      "  it('applies percentage promo codes with optional cap', () => {",
      "    expect(applyPromoDiscount(200, 'SAVE10')).toEqual({ discount: 20, discountedSubtotal: 180 });",
      "    expect(applyPromoDiscount(500, 'VIP20')).toEqual({ discount: 50, discountedSubtotal: 450 });",
      "    expect(applyPromoDiscount(100, 'NONE')).toEqual({ discount: 0, discountedSubtotal: 100 });",
      '  });',
      '});',
      '',
    ].join('\n'),
    'tests/checkout.test.mjs': [
      "import { buildCheckoutReceipt } from '../src/checkout.mjs';",
      '',
      "describe('end-to-end multi-currency checkout', () => {",
      "  it('combines currency conversion, cart subtotal, promo discount, and tax', () => {",
      '    const env = globalThis.__BERRY_COMMERCE_ENV__;',
      '    const receipt = buildCheckoutReceipt(',
      '      [',
      "        { sku: 'PRO-SEAT', unitPrice: 100, currency: 'EUR', qty: 2 },",
      "        { sku: 'SUPPORT', unitPrice: 40, currency: 'GBP', qty: 1 },",
      '      ],',
      "      { rates: env.rates, promoCode: 'SAVE10', taxRate: env.taxRate },",
      '    );',
      '    expect(receipt).toEqual({',
      "      currency: 'USD',",
      '      subtotal: 270,',
      '      discount: 27,',
      '      tax: 19.44,',
      '      total: 262.44,',
      '    });',
      '  });',
      '});',
      '',
    ].join('\n'),
  });

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry T3 Vitest E2E']);
  gitSync(repoRoot, ['config', 'user.email', 't3-vitest@berrycode.local']);
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: seed vitest multi-slice commerce oracles']);
}

const CURRENCY_IMPL_V1 = [
  'export function roundMoney(value) {',
  '  if (typeof value !== "number" || !Number.isFinite(value)) {',
  '    throw new TypeError("Monetary value must be a finite number");',
  '  }',
  '  return Math.round((value + Number.EPSILON) * 100) / 100;',
  '}',
  '',
  'export function convertToBaseCurrency(amount, currency, rates) {',
  '  const rate = rates?.[currency];',
  '  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {',
  '    throw new RangeError(`Unsupported currency: ${currency}`);',
  '  }',
  '  return roundMoney(amount * rate);',
  '}',
  '',
].join('\n');

const CURRENCY_IMPL_V2 = [
  'export function roundMoney(value) {',
  '  if (typeof value !== "number" || !Number.isFinite(value)) {',
  '    throw new TypeError("Monetary value must be a finite number");',
  '  }',
  '  return Math.round((value + Number.EPSILON) * 100) / 100;',
  '}',
  '',
  'export function convertToBaseCurrency(amount, currency, rates) {',
  '  const normalized = String(currency ?? "").trim().toUpperCase();',
  '  const rate = rates?.[normalized];',
  '  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {',
  '    throw new RangeError(`Unsupported currency: ${normalized}`);',
  '  }',
  '  return roundMoney(amount * rate);',
  '}',
  '',
].join('\n');

const CART_IMPL = [
  "import { convertToBaseCurrency, roundMoney } from './currency.mjs';",
  '',
  'export function createCart() {',
  '  return { items: [] };',
  '}',
  '',
  'export function addCartItem(cart, item) {',
  '  if (!item || typeof item.sku !== "string" || item.qty <= 0) {',
  '    throw new RangeError("Invalid cart line item");',
  '  }',
  '  return { items: [...cart.items, { ...item }] };',
  '}',
  '',
  'export function calculateCartSubtotal(cart, rates) {',
  '  const sum = cart.items.reduce(',
  '    (acc, item) => acc + convertToBaseCurrency(item.unitPrice * item.qty, item.currency, rates),',
  '    0,',
  '  );',
  '  return roundMoney(sum);',
  '}',
  '',
].join('\n');

const DISCOUNT_IMPL = [
  'const PROMO_RULES = Object.freeze({',
  '  SAVE10: { rate: 0.1, maxDiscount: Infinity },',
  '  VIP20: { rate: 0.2, maxDiscount: 50 },',
  '});',
  '',
  'export function applyPromoDiscount(subtotal, promoCode) {',
  '  const rule = PROMO_RULES[promoCode];',
  '  if (!rule) {',
  '    return { discount: 0, discountedSubtotal: Math.round(subtotal * 100) / 100 };',
  '  }',
  '  const rawDiscount = Math.min(subtotal * rule.rate, rule.maxDiscount);',
  '  const discount = Math.round((rawDiscount + Number.EPSILON) * 100) / 100;',
  '  const discountedSubtotal = Math.round((subtotal - discount + Number.EPSILON) * 100) / 100;',
  '  return { discount, discountedSubtotal };',
  '}',
  '',
].join('\n');

const CHECKOUT_IMPL = [
  "import { roundMoney } from './currency.mjs';",
  "import { addCartItem, calculateCartSubtotal, createCart } from './cart.mjs';",
  "import { applyPromoDiscount } from './discount.mjs';",
  '',
  'export function buildCheckoutReceipt(lineItems, options) {',
  '  let cart = createCart();',
  '  for (const item of lineItems) {',
  '    cart = addCartItem(cart, item);',
  '  }',
  '  const subtotal = calculateCartSubtotal(cart, options.rates);',
  '  const { discount, discountedSubtotal } = applyPromoDiscount(subtotal, options.promoCode);',
  '  const tax = roundMoney(discountedSubtotal * options.taxRate);',
  '  const total = roundMoney(discountedSubtotal + tax);',
  '  return {',
  "    currency: 'USD',",
  '    subtotal,',
  '    discount,',
  '    tax,',
  '    total,',
  '  };',
  '}',
  '',
].join('\n');

describe('T3 UltraCode 2-Slice 4-Unit Real-World Vitest E2E (Compiled dsh-host & cli)', () => {
  it(
    'executes 2-Slice 4-Unit T3 UltraCode lifecycle with real workspace Vitest, closure locking, deferred integration, L1 Reuse Catalog, cross-slice stale_by_ripple, P1-P4 closeout, and compiled CLI export --json',
    async () => {
      expect(existsSync(VITEST_BIN), 'Workspace vitest binary must exist').toBe(true);
      expect(existsSync(HOST_BUNDLE_PATH), 'packages/dsh-host/lib/index.js must be built').toBe(true);
      expect(existsSync(CLI_BUNDLE_PATH), 'packages/cli/lib/bin.js must be built').toBe(true);

      const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'berry-t3-vitest-real-')));
      const repoRoot = join(tempRoot, 'repo');
      const dshHome = join(tempRoot, 'dsh-home');
      let harness: ReturnType<typeof createCompiledHostHarness> | undefined;
      let hostMod: CompiledHostModule | undefined;

      try {
        // =====================================================================
        // 1. Seed temp Git repo with vitest.config.mjs, setupFiles, and tests
        // =====================================================================
        mkdirSync(repoRoot, { recursive: true });
        mkdirSync(dshHome, { recursive: true });
        seedCommerceVitestRepo(repoRoot);

        expect(existsSync(join(repoRoot, 'vitest.config.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'tests/setup.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'tests/currency.test.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'tests/cart-integration.test.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'tests/checkout.test.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'src/currency.mjs'))).toBe(false);
        expect(existsSync(join(repoRoot, 'src/cart.mjs'))).toBe(false);
        expect(existsSync(join(repoRoot, 'src/discount.mjs'))).toBe(false);
        expect(existsSync(join(repoRoot, 'src/checkout.mjs'))).toBe(false);

        // =====================================================================
        // 2. Boot built packages/dsh-host/lib/index.js, /berry ultracode,
        //    Preflight + Clarification + lock_plan (Slice 1 + Sketch S-2)
        // =====================================================================
        hostMod = (await import(/* @vite-ignore */ pathToFileURL(HOST_BUNDLE_PATH).href)) as CompiledHostModule;
        resetRetainedBucket(hostMod);

        harness = createCompiledHostHarness();
        const service = hostMod.apply(harness.ctx, { dshHome });
        const state = hostMod.acquireRetainedState(hostMod.name).state;

        const sessionId = 'sess-t3-multi-slice-vitest';
        const agent: MockAgent = { id: 'lead-t3-vitest', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
        const execCtx: MockExecCtx = { sessionId, workspaceRoot: repoRoot, agent };

        const startReply = await harness.runCommand(
          'berry',
          'ultracode "Build 2-slice multi-currency commerce engine" --budget 20 --hours 4',
          execCtx,
        );
        expect(startReply).toContain('Started T3 run');
        expect(harness.visibleToolsFor(agent)).toEqual(['berry_plan', 'berry_step', 'berry_recall']);

        const store = state.stores.get(repoRoot);
        expect(store).toBeDefined();
        expect(store!.dbPath.startsWith(dshHome)).toBe(true);
        expect(store!.dbPath.startsWith(repoRoot)).toBe(false);

        const activeRun = store!.getActiveRun(repoRoot);
        expect(activeRun).not.toBeNull();
        expect(activeRun!.tier).toBe(3);
        expect(activeRun!.state).toBe('SCOPING');
        const runId = activeRun!.runId;

        // Preflight workflow (3 read-only agents)
        harness.setWorkflowHandler(async () => {
          for (let i = 1; i <= 3; i += 1) {
            harness.emit('session/event', { type: 'tool/executed', agentId: `pf-t3multisli737-reader-${i}`, toolName: 'read', payload: { callId: `pf-t3multisli737-read-${i}` } });
          }
          return {
            id: 'wf-preflight-commerce',
            agentsStarted: 4,
            result: Promise.resolve({
              codebaseSummary: 'Vitest ESM commerce repo with setupFiles and multi-slice test oracles.',
              candidateRequirements: [
                { id: 'REQ-1', kind: 'REQ', statement: 'Implement currency conversion and rounding in src/currency.mjs', source: 'objective' },
                { id: 'REQ-2', kind: 'REQ', statement: 'Implement multi-currency cart subtotal in src/cart.mjs', source: 'objective' },
                { id: 'REQ-3', kind: 'REQ', statement: 'Implement promo discount rules in src/discount.mjs', source: 'objective' },
                { id: 'REQ-4', kind: 'REQ', statement: 'Implement checkout receipt builder in src/checkout.mjs', source: 'objective' },
              ],
              autoResolvedDecisions: [{ topic: 'Test runner', decision: 'vitest', evidence: 'vitest.config.mjs:1' }],
              blockingQuestions: [
                {
                  id: 'Q1',
                  header: 'Currency rounding',
                  question: 'Round all converted USD totals to 2 decimal places?',
                  multi_select: false,
                  recommendedOptionId: 'A',
                  options: [{ id: 'A', label: '2 decimals USD', description: 'Apply standard USD minor-unit rounding' }, { id: 'B', label: 'Preserve unrounded USD', description: 'Retain full computed precision' }],
                },
              ],
            }),
          };
        });
        const preflight = await harness.callTool('berry_plan', { action: 'preflight' }, execCtx);
        expect(preflight.isError, preflight.content).toBe(false);
        const { clarification: round } = parseJson<{ clarification: { roundId: string; questions: { id: string }[] } }>(preflight);
        expect(parseJson(preflight)).toMatchObject({ ok: true, workflowId: 'wf-preflight-commerce', clarification: { status: 'awaiting' } });
        expect(round.questions.map(({ id }) => id)).toEqual(['Q1']);

        // An unrelated tool result is not a host-issued answer receipt.
        await harness.dispatchTool('ask_user_question', {}, execCtx, async () => ({
          isError: false,
          content: JSON.stringify({ status: 'answered', answers: [{ id: 'Q1', selected: ['2 decimals USD'] }] }),
        }));
        const pending = await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
        expect(parseJson(pending)).toMatchObject({ ok: true, clarification: { status: 'awaiting', roundId: round.roundId } });

        await harness.submitClarificationText(execCtx, 'berry reply ' + round.roundId + ' Q1=A');
        const clarRes = await harness.callTool('berry_plan', { action: 'record_clarification' }, execCtx);
        expect(clarRes.isError, clarRes.content).toBe(false);
        const { clarification: closed } = parseJson<{ clarification: { status: string; clarityReqIds: string[] } }>(clarRes);
        expect(closed.status).toBe('closed');
        expect(closed.clarityReqIds).toHaveLength(1);
        const [roundingRequirement] = closed.clarityReqIds;

        // lock_plan: Slice 1 (u-1 [REQ-1, CLAR-1] + u-2 [REQ-2]) + Sketch Slice 2 (S-2 [REQ-3, REQ-4])
        const lockS1 = await harness.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            sliceId: 'S-1',
            reqs: [
              { reqId: 'REQ-1', kind: 'REQ', statement: 'Implement convertToBaseCurrency and roundMoney in src/currency.mjs' },
              { reqId: 'REQ-2', kind: 'REQ', statement: 'Implement multi-currency cart helpers in src/cart.mjs' },
            ],
            units: [
              {
                unitId: 'S-1',
                kind: 'slice',
                seq: 1,
                isSketch: false,
                title: 'Slice 1: Currency & Cart foundation',
                reqIds: ['REQ-1', 'REQ-2', roundingRequirement],
              },
              {
                unitId: 'u-1',
                parentId: 'S-1',
                kind: 'task',
                seq: 1,
                wave: 1,
                title: 'Implement src/currency.mjs',
                reqIds: ['REQ-1', roundingRequirement],
                allowedWriteGlobs: ['src/currency.mjs'],
              },
              {
                unitId: 'u-2',
                parentId: 'S-1',
                kind: 'task',
                seq: 2,
                wave: 1,
                title: 'Implement src/cart.mjs',
                reqIds: ['REQ-2'],
                allowedWriteGlobs: ['src/cart.mjs'],
              },
              {
                unitId: 'S-2',
                kind: 'slice',
                seq: 2,
                isSketch: true,
                title: 'Slice 2: Discounts & Checkout',
                reqIds: ['REQ-3', 'REQ-4'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-currency',
                kind: 'unit',
                reqIds: ['REQ-1', roundingRequirement],
                argv: [VITEST_BIN, 'run', 'tests/currency.test.mjs'],
                lockedTestPaths: ['tests/currency.test.mjs'],
                timeoutTier: 'fast_30s',
              },
              {
                oracleId: 'orc-cart-int',
                kind: 'integration',
                reqIds: ['REQ-1', 'REQ-2'],
                argv: [VITEST_BIN, 'run', 'tests/cart-integration.test.mjs'],
                lockedTestPaths: ['tests/cart-integration.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          execCtx,
        );
        expect(lockS1.isError, lockS1.content).toBe(false);
        expect(parseJson<Record<string, unknown>>(lockS1)).toMatchObject({
          ok: true,
          state: 'EXECUTING',
          unitsUpserted: 4,
          oraclesUpserted: 2,
        });

        // Verify BOTH vitest.config.mjs AND tests/setup.mjs are locked in closure for Slice 1 oracles
        const s1Closures = queryOracleClosureHashes(store!.dbPath, runId);
        for (const [oracleId, testPath] of [
          ['orc-currency', 'tests/currency.test.mjs'],
          ['orc-cart-int', 'tests/cart-integration.test.mjs'],
        ] as const) {
          const hashes = s1Closures.get(oracleId);
          expect(hashes, `Expected closure hashes for ${oracleId}`).toBeDefined();
          expect(hashes!['vitest.config.mjs']).toMatch(/^[0-9a-f]{64}$/);
          expect(hashes!['tests/setup.mjs']).toMatch(/^[0-9a-f]{64}$/);
          expect(hashes![testPath]).toMatch(/^[0-9a-f]{64}$/);
        }

        // =====================================================================
        // 3. Claim & submit u-1 (src/currency.mjs only; src/cart.mjs absent!)
        // =====================================================================
        const claimU1 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx);
        expect(claimU1.isError, claimU1.content).toBe(false);

        const writeCurrency = await harness.dispatchTool(
          'write',
          { file_path: 'src/currency.mjs', content: CURRENCY_IMPL_V1 },
          execCtx,
          async () => {
            writeFiles(repoRoot, { 'src/currency.mjs': CURRENCY_IMPL_V1 });
            return { isError: false, content: 'wrote src/currency.mjs' };
          },
        );
        expect(writeCurrency.isError, writeCurrency.content).toBe(false);
        expect(existsSync(join(repoRoot, 'src/currency.mjs'))).toBe(true);
        expect(existsSync(join(repoRoot, 'src/cart.mjs'))).toBe(false);

        const submitU1 = await harness.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-1', summary: 'Implemented src/currency.mjs' },
          execCtx,
        );
        expect(submitU1.isError, submitU1.content).toBe(false);
        const u1Body = parseJson<SubmitUnitBody>(submitU1);
        expect(u1Body).toMatchObject({ ok: true, unitId: 'u-1', unitStatus: 'done', state: 'EXECUTING' });

        // orc-currency passes via REAL Vitest while orc-cart-int is cleanly deferred
        expect((u1Body.receipts ?? []).map((r) => r.oracleId)).toEqual(['orc-currency']);
        const currencyReceipt = u1Body.receipts![0]!;
        expect(currencyReceipt.ok).toBe(true);
        expect(currencyReceipt.exitCode).toBe(0);
        expect(currencyReceipt.passedCount).toBeGreaterThanOrEqual(1);
        expect(currencyReceipt.failedCount).toBe(0);
        expect(currencyReceipt.skippedCount).toBe(0);
        expect(currencyReceipt.coveredPaths).toContain('src/currency.mjs');
        expect(currencyReceipt.v8DiffCoverage).not.toBeNull();
        expect(currencyReceipt.v8DiffCoverage!).toBeGreaterThan(0);

        const statesAfterU1 = queryOracleStates(store!.dbPath, runId);
        expect(statesAfterU1.get('orc-currency')?.proofStatus).toBe('proven');
        expect(statesAfterU1.get('orc-cart-int')?.proofStatus).toBe('unverified');
        const depAfterU1 = queryDepIndex(store!.dbPath, runId);
        expect(depAfterU1.get('orc-currency')).toContain('src/currency.mjs');
        expect(depAfterU1.get('orc-cart-int')).toBeUndefined();

        // =====================================================================
        // 4. Claim & submit u-2 (src/cart.mjs created!) -> orc-cart-int runs
        //    via REAL Vitest & backfills dep_index across BOTH modules
        // =====================================================================
        const claimU2 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx);
        expect(claimU2.isError, claimU2.content).toBe(false);

        const writeCart = await harness.dispatchTool(
          'write',
          { file_path: 'src/cart.mjs', content: CART_IMPL },
          execCtx,
          async () => {
            writeFiles(repoRoot, { 'src/cart.mjs': CART_IMPL });
            return { isError: false, content: 'wrote src/cart.mjs' };
          },
        );
        expect(writeCart.isError, writeCart.content).toBe(false);

        const submitU2 = await harness.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-2', summary: 'Implemented src/cart.mjs' },
          execCtx,
        );
        expect(submitU2.isError, submitU2.content).toBe(false);
        const u2Body = parseJson<SubmitUnitBody>(submitU2);
        expect(u2Body).toMatchObject({
          ok: true,
          unitId: 'u-2',
          unitStatus: 'done',
          state: 'VERIFYING',
          sliceCloseoutRequired: 'S-1',
        });

        expect((u2Body.receipts ?? []).map((r) => r.oracleId)).toEqual(expect.arrayContaining(['orc-cart-int', 'orc-currency']));
        const cartReceipt = u2Body.receipts!.find((r) => r.oracleId === 'orc-cart-int')!;
        expect(cartReceipt.ok).toBe(true);
        expect(cartReceipt.exitCode).toBe(0);
        expect(cartReceipt.passedCount).toBeGreaterThanOrEqual(1);
        expect(cartReceipt.coveredPaths).toEqual(expect.arrayContaining(['src/currency.mjs', 'src/cart.mjs']));

        const statesAfterU2 = queryOracleStates(store!.dbPath, runId);
        expect(statesAfterU2.get('orc-currency')?.proofStatus).toBe('proven');
        expect(statesAfterU2.get('orc-cart-int')?.proofStatus).toBe('proven');

        const depAfterU2 = queryDepIndex(store!.dbPath, runId);
        expect(depAfterU2.get('orc-cart-int')).toEqual(expect.arrayContaining(['src/currency.mjs', 'src/cart.mjs']));

        // =====================================================================
        // 5. A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch Slice 2 ->
        //    lock_plan -> verify L1 Reuse Catalog (<= 1,200 B) -> u-3 & u-4
        // =====================================================================
        harness.setWorkflowHandler(async () => {
          harness!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-req-s1',
            toolName: 'read',
            payload: { callId: 's1-read-1' },
          });
          harness!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-ev-s1',
            toolName: 'grep',
            payload: { callId: 's1-grep-1' },
          });
          return {
            id: 'wf-slice-closeout-s1',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'REFINE_NEXT_SLICE',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/currency.mjs:1', evidenceSymbol: 'roundMoney', gap: '' },
                { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/cart.mjs:1', evidenceSymbol: 'createCart', gap: '' },
                { reqId: roundingRequirement, status: 'VERIFIED_100', evidenceRef: 'src/currency.mjs:5', evidenceSymbol: 'convertToBaseCurrency', gap: '' },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        });

        const s1Closeout = parseJson<AssessBody>(
          await harness.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
        );
        expect(s1Closeout).toMatchObject({
          ok: true,
          checkpoint: 'slice_closeout',
          verdict: 'REFINE_NEXT_SLICE',
          state: 'SCOPING',
        });

        const s1Unit = store!.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'S-1');
        expect(s1Unit?.status).toBe('done');

        // refine_sketch Slice 2 (u-3 src/discount.mjs + u-4 src/checkout.mjs + orc-discount & orc-checkout)
        const refineS2 = await harness.callTool(
          'berry_plan',
          {
            action: 'refine_sketch',
            sliceId: 'S-2',
            reqIds: ['REQ-3', 'REQ-4'],
            tasks: [
              {
                unitId: 'u-3',
                seq: 1,
                wave: 1,
                title: 'Implement src/discount.mjs',
                reqIds: ['REQ-3'],
                allowedWriteGlobs: ['src/discount.mjs'],
              },
              {
                unitId: 'u-4',
                seq: 2,
                wave: 1,
                title: 'Implement src/checkout.mjs',
                reqIds: ['REQ-4'],
                dependsOn: ['u-3'],
                allowedWriteGlobs: ['src/checkout.mjs'],
              },
            ],
            oracles: [
              {
                oracleId: 'orc-discount',
                kind: 'unit',
                reqIds: ['REQ-3'],
                argv: [VITEST_BIN, 'run', 'tests/discount.test.mjs'],
                lockedTestPaths: ['tests/discount.test.mjs'],
                timeoutTier: 'fast_30s',
              },
              {
                oracleId: 'orc-checkout',
                kind: 'integration',
                reqIds: ['REQ-3', 'REQ-4'],
                argv: [VITEST_BIN, 'run', 'tests/checkout.test.mjs'],
                lockedTestPaths: ['tests/checkout.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          execCtx,
        );
        expect(refineS2.isError, refineS2.content).toBe(false);
        expect(parseJson<Record<string, unknown>>(refineS2)).toMatchObject({
          ok: true,
          sliceId: 'S-2',
          tasksUpserted: 2,
          oraclesUpserted: 2,
        });

        // Verify L1 Reuse Catalog compiled cleanly from Slice 1 green exports (<= 1,200 B)
        const reuseCatalog = state.reuseCatalogs.get(runId);
        expect(reuseCatalog, 'Expected L1 Reuse Catalog to compile on refine_sketch').toBeDefined();
        expect(reuseCatalog!.length).toBeGreaterThan(0);
        expect(Buffer.byteLength(reuseCatalog!, 'utf8')).toBeLessThanOrEqual(REUSE_CATALOG_MAX_BYTES);
        expect(reuseCatalog).toContain('src/currency.mjs');
        expect(reuseCatalog).toContain('convertToBaseCurrency');
        expect(reuseCatalog).toContain('src/cart.mjs');
        expect(reuseCatalog).toContain('calculateCartSubtotal');

        // Verify Slice 2 oracles also lock vitest.config.mjs and tests/setup.mjs
        const s2Closures = queryOracleClosureHashes(store!.dbPath, runId);
        expect(s2Closures.get('orc-checkout')?.['vitest.config.mjs']).toMatch(/^[0-9a-f]{64}$/);
        expect(s2Closures.get('orc-checkout')?.['tests/setup.mjs']).toMatch(/^[0-9a-f]{64}$/);

        // lock_plan for Slice 2 (adds REQ-3 & REQ-4 and transitions SCOPING -> EXECUTING)
        const lockS2 = await harness.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            sliceId: 'S-2',
            reqs: [
              { reqId: 'REQ-3', kind: 'REQ', statement: 'Implement promo discount rules in src/discount.mjs' },
              { reqId: 'REQ-4', kind: 'REQ', statement: 'Implement checkout receipt builder in src/checkout.mjs' },
            ],
          },
          execCtx,
        );
        expect(lockS2.isError, lockS2.content).toBe(false);
        expect(parseJson<Record<string, unknown>>(lockS2)).toMatchObject({ ok: true, state: 'EXECUTING' });

        // Complete u-3 (src/discount.mjs) via REAL Vitest
        const claimU3 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-3' }, execCtx);
        expect(claimU3.isError, claimU3.content).toBe(false);

        const writeDiscount = await harness.dispatchTool(
          'write',
          { file_path: 'src/discount.mjs', content: DISCOUNT_IMPL },
          execCtx,
          async () => {
            writeFiles(repoRoot, { 'src/discount.mjs': DISCOUNT_IMPL });
            return { isError: false, content: 'wrote src/discount.mjs' };
          },
        );
        expect(writeDiscount.isError, writeDiscount.content).toBe(false);

        const submitU3 = await harness.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-3', summary: 'Implemented src/discount.mjs' },
          execCtx,
        );
        expect(submitU3.isError, submitU3.content).toBe(false);
        const u3Body = parseJson<SubmitUnitBody>(submitU3);
        expect(u3Body).toMatchObject({ ok: true, unitId: 'u-3', unitStatus: 'done', state: 'EXECUTING' });
        expect((u3Body.receipts ?? []).map((r) => r.oracleId)).toEqual(expect.arrayContaining(['orc-discount']));
        const discountReceipt = u3Body.receipts!.find((r) => r.oracleId === 'orc-discount')!;
        expect(discountReceipt.ok).toBe(true);
        expect(discountReceipt.passedCount).toBeGreaterThanOrEqual(1);
        expect(discountReceipt.coveredPaths).toContain('src/discount.mjs');

        // Complete u-4 (src/checkout.mjs) via REAL Vitest
        const claimU4 = await harness.callTool('berry_step', { action: 'claim_unit', unitId: 'u-4' }, execCtx);
        expect(claimU4.isError, claimU4.content).toBe(false);

        const writeCheckout = await harness.dispatchTool(
          'write',
          { file_path: 'src/checkout.mjs', content: CHECKOUT_IMPL },
          execCtx,
          async () => {
            writeFiles(repoRoot, { 'src/checkout.mjs': CHECKOUT_IMPL });
            return { isError: false, content: 'wrote src/checkout.mjs' };
          },
        );
        expect(writeCheckout.isError, writeCheckout.content).toBe(false);

        const submitU4 = await harness.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: 'u-4', summary: 'Implemented src/checkout.mjs' },
          execCtx,
        );
        expect(submitU4.isError, submitU4.content).toBe(false);
        const u4Body = parseJson<SubmitUnitBody>(submitU4);
        expect(u4Body).toMatchObject({
          ok: true,
          unitId: 'u-4',
          unitStatus: 'done',
          state: 'VERIFYING',
          sliceCloseoutRequired: 'S-2',
        });
        expect((u4Body.receipts ?? []).map((r) => r.oracleId)).toEqual(expect.arrayContaining(['orc-checkout']));
        const checkoutReceipt = u4Body.receipts!.find((r) => r.oracleId === 'orc-checkout')!;
        expect(checkoutReceipt.ok).toBe(true);
        expect(checkoutReceipt.passedCount).toBeGreaterThanOrEqual(1);
        expect(checkoutReceipt.coveredPaths).toEqual(
          expect.arrayContaining(['src/currency.mjs', 'src/cart.mjs', 'src/discount.mjs', 'src/checkout.mjs']),
        );

        // =====================================================================
        // 6. Change request on src/currency.mjs. VERIFYING denies every workspace write (V2-R04), so the
        //    legal path is: assess -> REMEDIATION_REQUIRED -> EXECUTING -> claim rem-* -> edit under its lease
        //    -> cross-slice stale_by_ripple -> premature close BLOCKED -> submit re-verifies via REAL Vitest
        //    -> P1-P4 final_100pct -> close (IDLE / completed) -> CLI export --json
        // =====================================================================
        const editArgs = {
          file_path: 'src/currency.mjs',
          old_string: 'const rate = rates?.[currency];',
          new_string: 'const normalized = String(currency ?? "").trim().toUpperCase();\n  const rate = rates?.[normalized];',
        };
        const applyCurrencyEdit = async () => {
          writeFiles(repoRoot, { 'src/currency.mjs': CURRENCY_IMPL_V2 });
          return { isError: false, content: 'edited src/currency.mjs' };
        };

        // A direct edit while VERIFYING is denied (R2_OUT_OF_LEASE) and changes nothing on disk
        expect(store!.getActiveRun(repoRoot)?.state).toBe('VERIFYING');
        const currencyBeforeChange = readFileSync(join(repoRoot, 'src/currency.mjs'), 'utf8');
        const epochAtVerifying = store!.getActiveRun(repoRoot)!.workspaceTreeEpoch;
        const verifyingEdit = await harness.dispatchTool('edit', editArgs, execCtx, applyCurrencyEdit);
        expect(verifyingEdit.isError).toBe(true);
        expect(String(verifyingEdit.content)).toContain('R2_OUT_OF_LEASE');
        expect(readFileSync(join(repoRoot, 'src/currency.mjs'), 'utf8')).toBe(currencyBeforeChange);
        expect(store!.getActiveRun(repoRoot)!.workspaceTreeEpoch).toBe(epochAtVerifying);

        // Change-request assessment returns REMEDIATION_REQUIRED, injects the L1 Reuse Catalog,
        // and creates a remediation unit transitioning VERIFYING -> EXECUTING
        const seenAssessWfArgs: Array<Record<string, unknown>> = [];
        harness.setWorkflowHandler(async (opts) => {
          seenAssessWfArgs.push(opts.args ?? {});
          harness!.emit('session/event', { type: 'tool/executed', agentId: 'aud-req-change', toolName: 'read', payload: { callId: 'change-read-1' } });
          harness!.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev-change', toolName: 'grep', payload: { callId: 'change-grep-1' } });
          return {
            id: 'wf-currency-change-request',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'REMEDIATION_REQUIRED',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'PARTIAL', evidenceRef: 'src/currency.mjs:1', evidenceSymbol: 'roundMoney', gap: 'currency codes are not normalized before rate lookup' },
                { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/cart.mjs:1', evidenceSymbol: 'createCart', gap: '' },
                { reqId: roundingRequirement, status: 'VERIFIED_100', evidenceRef: 'src/currency.mjs:5', evidenceSymbol: 'convertToBaseCurrency', gap: '' },
                { reqId: 'REQ-3', status: 'VERIFIED_100', evidenceRef: 'src/discount.mjs:1', evidenceSymbol: 'PROMO_RULES', gap: '' },
                { reqId: 'REQ-4', status: 'VERIFIED_100', evidenceRef: 'src/checkout.mjs:1', evidenceSymbol: 'roundMoney', gap: '' },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [
                {
                  title: 'Normalize currency codes in src/currency.mjs before rate lookup',
                  reason: 'mixed-case currency codes miss the rate table',
                  reqIds: ['REQ-1'],
                  priority: 'P0',
                },
              ],
            }),
          };
        });
        const changeAssess = parseJson<AssessBody>(
          await harness.callTool('berry_step', { action: 'assess', checkpoint: 'manual' }, execCtx),
        );
        expect(changeAssess).toMatchObject({ ok: true, verdict: 'REMEDIATION_REQUIRED', state: 'EXECUTING' });
        expect(seenAssessWfArgs.length).toBeGreaterThanOrEqual(1);
        expect(String(seenAssessWfArgs[0]?.reuseCatalog ?? '')).toBe(reuseCatalog);

        const remUnit = store!
          .runInShortTx((tx) => tx.listUnits(runId))
          .find((u) => u.unitId.startsWith('rem-') && u.status === 'pending');
        expect(remUnit, 'Expected remediation unit created for the currency change request').toBeDefined();
        expect(remUnit!.allowedWriteGlobs).toContain('src/currency.mjs');

        const claimRem = await harness.callTool('berry_step', { action: 'claim_unit', unitId: remUnit!.unitId }, execCtx);
        expect(claimRem.isError, claimRem.content).toBe(false);

        // Legal edit of src/currency.mjs under the remediation lease
        const epochBeforeEdit = store!.getActiveRun(repoRoot)!.workspaceTreeEpoch;
        const legalEdit = await harness.dispatchTool('edit', editArgs, execCtx, applyCurrencyEdit);
        expect(legalEdit.isError, legalEdit.content).toBe(false);

        const epochAfterEdit = store!.getActiveRun(repoRoot)!.workspaceTreeEpoch;
        expect(epochAfterEdit).toBeGreaterThan(epochBeforeEdit);

        // Verify cross-slice stale_by_ripple invalidates orc-cart-int (plus orc-currency & orc-checkout)
        const statesAfterRipple = queryOracleStates(store!.dbPath, runId);
        expect(statesAfterRipple.get('orc-cart-int')?.proofStatus).toBe('stale_by_ripple');
        expect(statesAfterRipple.get('orc-cart-int')?.dirtyEpoch).toBe(epochAfterEdit);
        expect(statesAfterRipple.get('orc-currency')?.proofStatus).toBe('stale_by_ripple');
        expect(statesAfterRipple.get('orc-checkout')?.proofStatus).toBe('stale_by_ripple');
        expect(statesAfterRipple.get('orc-discount')?.proofStatus).toBe('proven');

        // Premature close MUST be BLOCKED while orc-cart-int is stale_by_ripple. On the legal path the stale
        // proofs exist only while EXECUTING, where the FSM refuses close (all_invariants_closed) outright.
        const prematureClose = await harness.callTool(
          'berry_step',
          { action: 'close', finalSummary: 'Premature close attempt with stale cross-slice oracle' },
          execCtx,
        );
        expect(prematureClose.isError).toBe(true);
        const prematureBody = parseJson<CloseBody>(prematureClose);
        expect(prematureBody.ok).toBe(false);
        expect(prematureBody.code).toBe('INVALID_TRANSITION');
        expect(String(prematureBody.detail)).toContain('all_invariants_closed');
        expect(queryOracleStates(store!.dbPath, runId).get('orc-cart-int')?.proofStatus).toBe('stale_by_ripple');
        expect(store!.getActiveRun(repoRoot)?.state).toBe('EXECUTING');

        // Submit remediation unit -> re-verifies orc-cart-int (and orc-currency, orc-checkout) via REAL Vitest
        const submitRem = await harness.callTool(
          'berry_step',
          { action: 'submit_unit', unitId: remUnit!.unitId, summary: 'Normalized currency codes and re-verified rippled oracles' },
          execCtx,
        );
        expect(submitRem.isError, submitRem.content).toBe(false);
        const remBody = parseJson<SubmitUnitBody>(submitRem);
        expect(remBody).toMatchObject({ ok: true, unitId: remUnit!.unitId, unitStatus: 'done', state: 'VERIFYING' });

        const remOracleIds = (remBody.receipts ?? []).map((r) => r.oracleId).sort();
        expect(remOracleIds).toEqual(['orc-cart-int', 'orc-checkout', 'orc-currency', 'orc-discount']);
        const reVerifiedCart = remBody.receipts!.find((r) => r.oracleId === 'orc-cart-int')!;
        expect(reVerifiedCart.ok).toBe(true);
        expect(reVerifiedCart.exitCode).toBe(0);
        expect(reVerifiedCart.passedCount).toBeGreaterThanOrEqual(1);

        const statesAfterReverify = queryOracleStates(store!.dbPath, runId);
        for (const id of ['orc-currency', 'orc-cart-int', 'orc-discount', 'orc-checkout'] as const) {
          const st = statesAfterReverify.get(id);
          expect(st?.proofStatus, `Expected ${id} proven after re-verification`).toBe('proven');
          expect(st!.provenEpoch).not.toBeNull();
          expect(st!.provenEpoch!).toBeGreaterThanOrEqual(st!.dirtyEpoch);
        }

        // P1-P4 final_100pct closeout attestation
        harness.setWorkflowHandler(async () => {
          harness!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-req-final',
            toolName: 'read',
            payload: { callId: 'final-read-1' },
          });
          harness!.emit('session/event', {
            type: 'tool/executed',
            agentId: 'aud-ev-final',
            toolName: 'grep',
            payload: { callId: 'final-grep-1' },
          });
          return {
            id: 'wf-final-100pct-commerce',
            agentsStarted: 2,
            result: Promise.resolve({
              verdict: 'READY_FOR_100PCT_CLOSEOUT',
              requirementAudit: [
                { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/currency.mjs:1', evidenceSymbol: 'roundMoney', gap: '' },
                { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/cart.mjs:1', evidenceSymbol: 'createCart', gap: '' },
                { reqId: roundingRequirement, status: 'VERIFIED_100', evidenceRef: 'src/currency.mjs:5', evidenceSymbol: 'convertToBaseCurrency', gap: '' },
                { reqId: 'REQ-3', status: 'VERIFIED_100', evidenceRef: 'src/discount.mjs:1', evidenceSymbol: 'PROMO_RULES', gap: '' },
                { reqId: 'REQ-4', status: 'VERIFIED_100', evidenceRef: 'src/checkout.mjs:1', evidenceSymbol: 'roundMoney', gap: '' },
              ],
              evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
              planMandatedDefects: [],
              remediationTasks: [],
            }),
          };
        });

        const finalAssess = parseJson<AssessBody>(
          await harness.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
        );
        expect(finalAssess).toMatchObject({
          ok: true,
          checkpoint: 'final_100pct',
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          state: 'VERIFYING',
        });
        expect(hostMod.isHostAttestedWorkflowId(state, runId, finalAssess.workflowId!)).toBe(true);

        // Final close -> IDLE / completed
        const finalClose = await harness.callTool(
          'berry_step',
          {
            action: 'close',
            finalSummary: '2-Slice 4-Unit T3 UltraCode commerce engine verified end-to-end with real Vitest.',
          },
          execCtx,
        );
        expect(finalClose.isError, finalClose.content).toBe(false);
        expect(parseJson<CloseBody>(finalClose)).toMatchObject({
          ok: true,
          runId,
          state: 'IDLE',
          outcome: 'completed',
        });
        expect(service.getActiveRunSummary(sessionId)).toBeNull();
        expect(harness.visibleToolsFor(agent)).toEqual(['berry_plan']);

        const closedRun = store!.runInShortTx((tx) => tx.getRun(runId));
        expect(closedRun).toMatchObject({ runId, tier: 3, state: 'IDLE', outcome: 'completed' });

        // Run compiled CLI packages/cli/lib/bin.js export --json
        const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE_PATH, 'export', '--json'], {
          cwd: repoRoot,
          env: { ...process.env, DSH_HOME: dshHome },
          encoding: 'utf8',
          timeout: Math.round(harnessBudget(15000)),
        });
        expect(
          cliExport.status,
          `CLI export --json failed:\nstdout:\n${cliExport.stdout}\nstderr:\n${cliExport.stderr}`,
        ).toBe(0);

        const cliJson = JSON.parse(cliExport.stdout) as {
          readonly jsonPath: string;
          readonly mdPath: string;
          readonly eventChainValid: boolean;
        };
        expect(cliJson.eventChainValid).toBe(true);
        expect(existsSync(cliJson.jsonPath)).toBe(true);
        expect(existsSync(cliJson.mdPath)).toBe(true);
        expect(cliJson.jsonPath.startsWith(dshHome)).toBe(true);

        const exportedReport = JSON.parse(readFileSync(cliJson.jsonPath, 'utf8')) as {
          readonly run: { readonly runId: string; readonly tier: number; readonly state: string; readonly outcome: string };
          readonly eventChain: { readonly valid: boolean };
        };
        expect(exportedReport.run).toMatchObject({
          runId,
          tier: 3,
          state: 'IDLE',
          outcome: 'completed',
        });
        expect(exportedReport.eventChain.valid).toBe(true);
      } finally {
        try {
          harness?.dispose();
        } catch {
          /* ignore teardown error */
        }
        resetRetainedBucket(hostMod);
        rmSync(tempRoot, { recursive: true, force: true });
      }
  }, Math.round(harnessBudget(60000)));
});
