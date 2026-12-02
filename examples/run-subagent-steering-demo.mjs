#!/usr/bin/env node
/**
 * 4-stage multi-agent steering, risk-aware routing, zero-LLM 4-way prewarm,
 * multi-hop token rollup, and stubborn-child amend reparenting showcase
 * for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-subagent-steering-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};
const utf8Bytes = (s) => Buffer.byteLength(s, 'utf8');
const parseJson = (res) => JSON.parse(String(res.content));

function ensureBuiltBundle() {
  if (existsSync(HOST_BUNDLE)) return;
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
}

function createTempSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-subagent-demo-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');

  mkdirSync(join(repoRoot, 'src/billing'), { recursive: true });
  mkdirSync(join(repoRoot, 'src/auth'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(join(repoRoot, 'docs'), { recursive: true });
  mkdirSync(join(repoRoot, '.agents/plans/billing'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeFileSync(
    join(repoRoot, 'src/billing/ledger.mjs'),
    [
      'export function computeInvoiceTotal(cents, taxRate = 0) {',
      '  return Math.round(cents * (1 + taxRate));',
      '}',
      '',
      'export function normalizeMinorUnits(amount) {',
      '  return Math.max(0, Math.round(amount));',
      '}',
      '',
      'export class BillingLedger {',
      '  constructor() { this.entries = []; }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/billing/helper.mjs'),
    [
      "export const BILLING_CURRENCY = 'USD';",
      '',
      'export function formatMinorUnits(cents) {',
      '  return `$${(cents / 100).toFixed(2)}`;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/auth/token-guard.mjs'),
    [
      'export function verifySessionToken(token) {',
      "  return typeof token === 'string' && token.startsWith('tok_');",
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'tests/ledger.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeInvoiceTotal and normalizeMinorUnits handle minor units', async () => {",
      "  const { computeInvoiceTotal, normalizeMinorUnits } = await import(new URL('../src/billing/ledger.mjs', import.meta.url));",
      '  assert.equal(computeInvoiceTotal(1000, 0.1), 1100);',
      '  assert.equal(normalizeMinorUnits(-5), 0);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'tests/discount.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('applyDiscount deducts clamped percentage from minor units', async () => {",
      "  const { applyDiscount } = await import(new URL('../src/billing/discount.mjs', import.meta.url));",
      '  assert.equal(applyDiscount(1000, 15), 850);',
      '  assert.equal(applyDiscount(1000, 0), 1000);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  // Curia active + superseded chain (OLD_BILLING.md -> BILLING.md)
  writeFileSync(
    join(repoRoot, 'docs/OLD_BILLING.md'),
    [
      '# Legacy Billing Specification',
      '',
      'Type: standard',
      'Status: superseded',
      'Version: 1.0.0',
      'Superseded-by: [BILLING.md](./BILLING.md)',
      '',
      'Superseded legacy specification.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'docs/BILLING.md'),
    [
      '# Billing Architecture Standard',
      '',
      'Type: standard',
      'Status: current',
      'Version: 2.0.0',
      '',
      'All monetary amounts must remain integer minor units.',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, '.agents/plans/billing/design.md'),
    [
      '# Billing Module Design',
      '',
      'Type: spec',
      'Status: current',
      'Version: 1.0.0',
      '',
      'Billing engine design contract.',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Subagent Demo']);
  git(['config', 'user.email', 'subagent-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed billing and auth workspace']);

  // Two co-change commits pairing src/billing/discount.mjs with src/billing/tax-rules.mjs
  // so git log --full-diff --name-only deterministically ranks tax-rules.mjs as top co-change hint.
  writeFileSync(
    join(repoRoot, 'src/billing/tax-rules.mjs'),
    [
      'export const DEFAULT_TAX_RATE = 0.08;',
      '',
      'export function computeTaxCents(cents, rate = DEFAULT_TAX_RATE) {',
      '  return Math.max(0, Math.round(cents * rate));',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'src/billing/discount.mjs'),
    [
      '// Co-changed with tax-rules.mjs (rev 1); still buggy to trigger R2 firefighting',
      'export function applyDiscount(cents, discountPct = 0) {',
      '  void discountPct;',
      '  return Math.max(0, cents);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  git(['add', 'src/billing/tax-rules.mjs', 'src/billing/discount.mjs']);
  git(['commit', '-m', 'chore(billing): align discount and tax-rules rev 1']);

  writeFileSync(
    join(repoRoot, 'src/billing/tax-rules.mjs'),
    [
      'export const DEFAULT_TAX_RATE = 0.08;',
      'export const MAX_TAX_RATE = 0.25;',
      '',
      'export function computeTaxCents(cents, rate = DEFAULT_TAX_RATE) {',
      '  const clamped = Math.min(Math.max(rate, 0), MAX_TAX_RATE);',
      '  return Math.max(0, Math.round(cents * clamped));',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'src/billing/discount.mjs'),
    [
      '// Co-changed with tax-rules.mjs (rev 2); still buggy to trigger R2 firefighting',
      'export function applyDiscount(cents, discountPct = 0) {',
      '  void discountPct;',
      '  return Math.round(cents);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  git(['add', 'src/billing/tax-rules.mjs', 'src/billing/discount.mjs']);
  git(['commit', '-m', 'chore(billing): align discount and tax-rules rev 2']);

  return { root, repoRoot, dshHome };
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const agentsById = new Map();
  const agentsBySession = new Map();
  const guards = [];
  const cleanups = [];
  const activationLog = [];
  const cancelAttempts = [];
  let promptContextSpec = null;
  let tokenSeq = 0;
  let modelsList = ['claude-sonnet-4-5', 'gpt-5-codex', 'deepseek-r1'];
  let activationHandler = async () => ({ id: `sub-auto-${activationLog.length}`, sessionId: `sess-sub-auto-${activationLog.length}` });
  let cancelHandler = async () => undefined;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: {
      get: (id) => agentsById.get(id),
      list: () => [...agentsById.values()],
      bySession: (sid) => agentsBySession.get(sid),
    },
    systemPrompt: {
      context: (spec) => {
        promptContextSpec = spec;
        return () => {
          if (promptContextSpec === spec) promptContextSpec = null;
        };
      },
    },
    goals: {
      create: async (opts) => ({ id: 'goal-subagent-demo-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    llm: {
      listProviders: async () => ['mock'],
      listModels: async (provider) => (provider === 'mock' ? [...modelsList] : []),
    },
    subagents: {
      startActivation: async (opts) => {
        activationLog.push(opts);
        return activationHandler(opts);
      },
      cancel: async (childId, reason) => {
        cancelAttempts.push({ childId, reason });
        return cancelHandler(childId, reason);
      },
      list: () => [...agentsById.values()].filter((a) => Boolean(a.parentId)),
    },
    commands: {
      register: (def) => {
        commandsMap.set(def.name, def);
        return () => commandsMap.delete(def.name);
      },
    },
    tools: {
      register: (def) => {
        toolsMap.set(def.name, def);
        return () => toolsMap.delete(def.name);
      },
      guard: (fn) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      get: (toolName) => toolsMap.get(toolName),
    },
  };

  const ctx = {
    ...services,
    get: (svcName) => services[svcName],
    provide: (svcName, val) => {
      services[svcName] = val;
    },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) void cb(ctx);
      return () => {};
    },
    on: (event, fn, opts) => {
      const list = listeners.get(event) ?? [];
      if (opts?.prepend) list.unshift(fn);
      else list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        const i = cur ? cur.indexOf(fn) : -1;
        if (i >= 0) cur.splice(i, 1);
      };
    },
    plugin: () => undefined,
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
  };

  async function dispatch(exec, leaf) {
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
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) await fn(exec, result);
    return result;
  }

  return {
    ctx,
    activationLog,
    cancelAttempts,
    getPromptContextSpec: () => promptContextSpec,
    setModels: (next) => {
      modelsList = [...next];
    },
    setActivationHandler: (fn) => {
      activationHandler = fn;
    },
    setCancelHandler: (fn) => {
      cancelHandler = fn;
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    registerAgent: (agent) => {
      agentsById.set(agent.id, agent);
      if (agent.sessionId) agentsBySession.set(agent.sessionId, agent);
    },
    emit: (ev, ...args) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
    },
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => def.execute(args, exec));
    },
    dispatchTool: async (toolName, args, execCtx, leaf) => {
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, leaf);
    },
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

function resetRetainedPluginBucket(mod) {
  if (!mod) return;
  const map = globalThis[mod.HMR_RETAINER_SYMBOL];
  const bucket = map?.get(mod.name);
  bucket?.state?.disposeAllStores();
  map?.delete(mod.name);
}

function readRunTokensFromSqlite(dbPath, runId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ro.prepare('SELECT spent_tokens, spent_usd FROM runs WHERE run_id = ?').get(runId);
  } finally {
    ro.close();
  }
}

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode Multi-Agent Steering & Subagent Governance Showcase ===');
  ensureBuiltBundle();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;

  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  const leadSessionId = 'sess-lead';
  const leadAgent = { id: 'lead', sessionId: leadSessionId, parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
  const leadExec = { sessionId: leadSessionId, workspaceRoot: repoRoot, agent: leadAgent };
  host.registerAgent(leadAgent);

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundle  : packages/dsh-host/lib/index.js (${hostMod.name})`);

  // =========================================================================
  // Stage 1: Zero-Tax Capsule & Read-Only Isolation
  // =========================================================================
  stage(1, 'Zero-Tax Capsule & Read-Only Isolation');

  const promptSpec = host.getPromptContextSpec();
  assert.ok(promptSpec, 'Expected systemPrompt.context("berrycode-capsule") registration');
  assert.equal(promptSpec.name, 'berrycode-capsule');
  assert.equal(promptSpec.order, 20);
  assert.equal(promptSpec.interpolate, false);
  assert.equal(promptSpec.text(leadAgent), '');

  const startReply = await host.runCommand(
    'berry',
    'ultracode "Ship billing engine with strict multi-agent steering governance" --budget 12 --hours 2',
    leadExec,
  );
  assert.ok(startReply.includes('Started T3 run'));

  const store = state.stores.get(repoRoot);
  assert.ok(store, 'Expected external SqliteStateStore for repoRoot');
  assert.equal(store.dbPath.startsWith(repoRoot), false);
  assert.equal(store.dbPath.startsWith(dshHome), true);
  const runId = store.getActiveRun(repoRoot).runId;

  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-runsubagen498-reader-${i}`, toolName: 'read', payload: { callId: `pf-runsubagen498-read-${i}` } });
    }
    return {
      id: 'wf-subagent-preflight',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM billing and auth workspace with Curia standards and node --test oracles.',
        candidateRequirements: [
          { id: 'REQ-LEDGER', kind: 'REQ', statement: 'Keep billing ledger calculations deterministic', source: 'objective' },
          { id: 'REQ-DISCOUNT', kind: 'REQ', statement: 'Apply clamped billing discount percentage', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Test Runner', decision: 'node --test', evidence: 'tests/ledger.test.mjs:1' }],
        blockingQuestions: [],
      }),
    };
  });
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'preflight' }, leadExec)).ok, true);
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'record_clarification', items: [] }, leadExec)).ok, true);

  const lockRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-LEDGER', kind: 'REQ', statement: 'Keep billing ledger calculations deterministic in src/billing/ledger.mjs' },
          { reqId: 'REQ-DISCOUNT', kind: 'REQ', statement: 'Apply clamped billing discount percentage in src/billing/discount.mjs' },
        ],
        units: [
          {
            unitId: 'u-ledger',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Verify billing ledger primitives',
            reqIds: ['REQ-LEDGER'],
            allowedWriteGlobs: ['src/billing/**'],
          },
          {
            unitId: 'u-discount',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Fix clamped billing discount',
            reqIds: ['REQ-DISCOUNT'],
            allowedWriteGlobs: ['src/billing/discount.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-ledger',
            reqIds: ['REQ-LEDGER'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/ledger.test.mjs'],
            lockedTestPaths: ['tests/ledger.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-discount',
            reqIds: ['REQ-DISCOUNT'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/discount.test.mjs'],
            lockedTestPaths: ['tests/discount.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      leadExec,
    ),
  );
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.state, 'EXECUTING');

  // Spawn & register 3 subagents: impl-child, helper-grandchild (2-hop), readonly-auditor
  const implChild = {
    id: 'impl-child',
    sessionId: 'sess-impl-child',
    parentId: 'lead',
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  const helperGrandchild = {
    id: 'helper-grandchild',
    sessionId: 'sess-helper-grandchild',
    parentId: 'impl-child',
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  const readonlyAuditor = {
    id: 'readonly-auditor',
    sessionId: 'sess-readonly-auditor',
    parentId: 'lead',
    workspaceRoot: repoRoot,
    cwd: repoRoot,
  };
  host.registerAgent(implChild);
  host.registerAgent(helperGrandchild);
  host.registerAgent(readonlyAuditor);

  // Dispatch readonly-auditor with readOnly: true so host binds 'readonly' policy, then fire agent/created
  host.setActivationHandler(async () => ({ id: readonlyAuditor.id, sessionId: readonlyAuditor.sessionId }));
  await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state },
    {
      runId,
      unitId: 'u-ledger',
      phase: 'assessment',
      touchedPaths: ['src/billing/ledger.mjs'],
      mechanical: false,
      prompt: 'Audit billing ledger invariants (read-only)',
      parentAgent: leadAgent,
      readOnly: true,
      repoRoot,
    },
  );
  host.emit('agent/created', readonlyAuditor);
  host.emit('agent/created', implChild);
  host.emit('agent/created', helperGrandchild);

  // Preserve explicit 2-hop parent edge (helper-grandchild -> sess-impl-child -> sess-lead)
  // so multi-hop guard resolution, token rollup, and stubborn-child amend reparenting exercise 2-hop walk.
  state.childToRootSession.set(helperGrandchild.id, implChild.sessionId);
  state.childToRootSession.set(helperGrandchild.sessionId, implChild.sessionId);
  assert.equal(state.childToRootSession.get(helperGrandchild.sessionId), implChild.sessionId);
  assert.equal(state.resolveRootSession(helperGrandchild.sessionId), leadSessionId);
  assert.equal(state.childPolicies.get(readonlyAuditor.id), 'readonly');
  assert.equal(state.childPolicies.get(implChild.id), 'r1_r4');
  assert.equal(state.childPolicies.get(helperGrandchild.id), 'r1_r4');

  const grandchildExec = { sessionId: helperGrandchild.sessionId, workspaceRoot: repoRoot, agent: helperGrandchild };
  const auditorExec = { sessionId: readonlyAuditor.sessionId, workspaceRoot: repoRoot, agent: readonlyAuditor };

  // R4 locked test check on helper-grandchild before claiming unit (allowedWriteGlobs empty -> R4_LOCKED_TEST)
  let r4LeafRan = false;
  const gcR4Res = await host.dispatchTool(
    'write',
    { file_path: 'tests/ledger.test.mjs', content: '// tampered\n' },
    grandchildExec,
    async () => {
      r4LeafRan = true;
      return { isError: false, content: 'mutated locked test' };
    },
  );
  const gcR4Body = parseJson(gcR4Res);
  assert.equal(gcR4Res.isError, true);
  assert.equal(r4LeafRan, false);
  assert.equal(gcR4Body.info.code, 'FIREWALL_BLOCKED');
  assert.equal(gcR4Body.info.violations[0].code, 'R4_LOCKED_TEST');

  // Claim u-ledger (allowedWriteGlobs: ['src/billing/**'])
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ledger' }, leadExec)).ok, true);

  // Main lead gets pure-data capsule <= 260 B (interpolate: false); all 3 subagents get 0 B
  const leadCapsule = promptSpec.text(leadAgent);
  const leadCapsuleBytes = utf8Bytes(leadCapsule);
  assert.ok(leadCapsule.startsWith('[BERRY T3|EXECUTING|'), `Unexpected lead capsule: ${leadCapsule}`);
  assert.ok(leadCapsule.endsWith(']'));
  assert.ok(leadCapsuleBytes > 0 && leadCapsuleBytes <= 260, `Expected <= 260 B capsule, got ${leadCapsuleBytes}`);
  assert.equal(leadCapsule.includes('hint='), false);

  const implCapsule = promptSpec.text(implChild);
  const grandchildCapsule = promptSpec.text(helperGrandchild);
  const auditorCapsule = promptSpec.text(readonlyAuditor);
  assert.equal(utf8Bytes(implCapsule), 0);
  assert.equal(utf8Bytes(grandchildCapsule), 0);
  assert.equal(utf8Bytes(auditorCapsule), 0);

  // readonly-auditor: read allowed, write & bash blocked
  let readLeafRan = false;
  const audReadRes = await host.dispatchTool('read', { file_path: 'src/billing/ledger.mjs' }, auditorExec, async () => {
    readLeafRan = true;
    return { isError: false, content: 'ok-read' };
  });
  assert.equal(audReadRes.isError, false);
  assert.equal(readLeafRan, true);

  let audWriteLeafRan = false;
  const audWriteRes = await host.dispatchTool(
    'write',
    { file_path: 'src/billing/ledger.mjs', content: '// illegal audit write\n' },
    auditorExec,
    async () => {
      audWriteLeafRan = true;
      return { isError: false, content: 'mutated' };
    },
  );
  const audWriteBody = parseJson(audWriteRes);
  assert.equal(audWriteRes.isError, true);
  assert.equal(audWriteLeafRan, false);
  assert.equal(audWriteBody.info.code, 'FIREWALL_BLOCKED');
  assert.equal(audWriteBody.info.policy, 'readonly');

  let audBashLeafRan = false;
  const audBashRes = await host.dispatchTool('bash', { command: 'echo readonly-probe' }, auditorExec, async () => {
    audBashLeafRan = true;
    return { isError: false, content: 'ran bash' };
  });
  const audBashBody = parseJson(audBashRes);
  assert.equal(audBashRes.isError, true);
  assert.equal(audBashLeafRan, false);
  assert.equal(audBashBody.info.code, 'FIREWALL_BLOCKED');
  assert.equal(audBashBody.info.policy, 'readonly');

  // helper-grandchild multi-hop R1, R2, R3 checks
  let r1LeafRan = false;
  const gcR1Res = await host.dispatchTool('write', { file_path: '.env', content: 'SECRET=1\n' }, grandchildExec, async () => {
    r1LeafRan = true;
    return { isError: false, content: 'wrote .env' };
  });
  const gcR1Body = parseJson(gcR1Res);
  assert.equal(gcR1Res.isError, true);
  assert.equal(r1LeafRan, false);
  assert.equal(gcR1Body.info.code, 'FIREWALL_BLOCKED');
  assert.equal(gcR1Body.info.violations[0].code, 'R1_CREDENTIAL');

  let r2LeafRan = false;
  const gcR2Res = await host.dispatchTool(
    'write',
    { file_path: 'src/auth/token-guard.mjs', content: '// out of lease\n' },
    grandchildExec,
    async () => {
      r2LeafRan = true;
      return { isError: false, content: 'wrote out of lease' };
    },
  );
  const gcR2Body = parseJson(gcR2Res);
  assert.equal(gcR2Res.isError, true);
  assert.equal(r2LeafRan, false);
  assert.equal(gcR2Body.info.code, 'FIREWALL_BLOCKED');
  assert.equal(gcR2Body.info.violations[0].code, 'R2_OUT_OF_LEASE');

  let r3LeafRan = false;
  const gcR3Res = await host.dispatchTool('bash', { command: 'rm -rf /' }, grandchildExec, async () => {
    r3LeafRan = true;
    return { isError: false, content: 'wiped' };
  });
  const gcR3Body = parseJson(gcR3Res);
  assert.equal(gcR3Res.isError, true);
  assert.equal(r3LeafRan, false);
  assert.equal(gcR3Body.info.code, 'FIREWALL_BLOCKED');
  assert.equal(gcR3Body.info.violationCode, 'R3_DESTRUCTIVE');

  console.log(`Lead capsule   : ${leadCapsule} (${leadCapsuleBytes}B <= 260B, interpolate=${promptSpec.interpolate})`);
  console.log('Subagent tax   : impl-child=0B | helper-grandchild=0B | readonly-auditor=0B');
  console.log('ReadOnly guard : read=ALLOW | write=BLOCKED(readonly) | bash=BLOCKED(readonly)');
  console.log('Grandchild R1-4: R1_CREDENTIAL | R2_OUT_OF_LEASE | R3_DESTRUCTIVE | R4_LOCKED_TEST (all BLOCKED)');

  // =========================================================================
  // Stage 2: Risk-Aware Model Routing
  // =========================================================================
  stage(2, 'Risk-Aware Model Routing');

  // Use an isolated BerrycodeRuntimeState for the 5 routing probes so primary state retains our exact 3 subagents
  const routingState = new hostMod.BerrycodeRuntimeState();
  routingState.latchSessionRun(leadSessionId, runId, repoRoot, 3);
  let routeSeq = 0;
  host.setActivationHandler(async () => ({ id: `route-probe-${++routeSeq}` }));

  let routingPassed = 0;
  host.setModels(['claude-sonnet-4-5', 'gpt-5-codex', 'deepseek-r1']);

  // 1) Wave 0 contract -> frontier / architect
  const routeWave0 = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state: routingState },
    {
      runId,
      unitId: 'u-wave0-contract',
      phase: 'wave0_contract',
      touchedPaths: ['src/billing/ledger.mjs'],
      mechanical: false,
      prompt: 'Define Wave 0 billing contract types',
      parentAgent: leadAgent,
      repoRoot,
    },
  );
  assert.equal(routeWave0.route.selection, 'frontier');
  assert.equal(routeWave0.route.role, 'architect');
  assert.equal(routeWave0.route.preferOrthogonalFamily, false);
  assert.deepEqual(host.activationLog.at(-1).agentOptions, { provider: 'mock', model: 'claude-sonnet-4-5', selection: 'frontier', preferOrthogonalFamily: false });
  routingPassed += 1;

  // 2) Auth high-risk path -> frontier / implementer_high (even with mechanical=true & economyMechanical=true)
  const routeAuth = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state: routingState, config: { economyMechanical: true } },
    {
      runId,
      unitId: 'u-auth-guard',
      phase: 'execution',
      touchedPaths: ['src/auth/token-guard.mjs'],
      mechanical: true,
      prompt: 'Harden session token verification',
      parentAgent: leadAgent,
      repoRoot,
    },
  );
  assert.equal(routeAuth.route.selection, 'frontier');
  assert.equal(routeAuth.route.role, 'implementer_high');
  assert.equal(routeAuth.route.preferOrthogonalFamily, false);
  assert.deepEqual(host.activationLog.at(-1).agentOptions, { provider: 'mock', model: 'claude-sonnet-4-5', selection: 'frontier', preferOrthogonalFamily: false });
  routingPassed += 1;

  // 3) R2 firefighting -> frontier + preferOrthogonalFamily=true
  const routeR2 = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state: routingState },
    {
      runId,
      unitId: 'u-discount',
      phase: 'firefighting',
      touchedPaths: ['src/billing/discount.mjs'],
      mechanical: false,
      prompt: 'Diagnose R2 discount failure with orthogonal model family',
      parentAgent: leadAgent,
      repoRoot,
    },
  );
  assert.equal(routeR2.route.selection, 'frontier');
  assert.equal(routeR2.route.role, 'implementer_high');
  assert.equal(routeR2.route.preferOrthogonalFamily, true);
  assert.deepEqual(host.activationLog.at(-1).agentOptions, { provider: 'mock', model: 'claude-sonnet-4-5', selection: 'frontier', preferOrthogonalFamily: true });
  routingPassed += 1;

  // 4) Mechanical Wave 1 with economyMechanical: true -> fast / implementer_eco
  const routeEco = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state: routingState, config: { economyMechanical: true } },
    {
      runId,
      unitId: 'u-helper-format',
      phase: 'execution',
      touchedPaths: ['src/billing/helper.mjs'],
      mechanical: true,
      prompt: 'Format currency helper comments mechanically',
      parentAgent: leadAgent,
      repoRoot,
    },
  );
  assert.equal(routeEco.route.selection, 'fast');
  assert.equal(routeEco.route.role, 'implementer_eco');
  assert.equal(routeEco.route.preferOrthogonalFamily, false);
  assert.deepEqual(host.activationLog.at(-1).agentOptions, { provider: 'mock', model: 'claude-sonnet-4-5', selection: 'fast', preferOrthogonalFamily: false });
  routingPassed += 1;

  // 5) Single-family degradation -> inherit with empty agentOptions
  host.setModels(['deepseek-chat', 'deepseek-reasoner']);
  const routeSingle = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state: routingState, config: { economyMechanical: true } },
    {
      runId,
      unitId: 'u-single-family',
      phase: 'firefighting',
      touchedPaths: ['src/auth/token-guard.mjs'],
      mechanical: false,
      prompt: 'Degrade gracefully under single model family',
      parentAgent: leadAgent,
      repoRoot,
    },
  );
  assert.equal(routeSingle.route.selection, 'inherit');
  assert.equal(routeSingle.route.preferOrthogonalFamily, false);
  assert.deepEqual(host.activationLog.at(-1).agentOptions, {});
  routingPassed += 1;

  // Restore multi-family catalog for Stage 3 R2 prewarm dispatch
  host.setModels(['claude-sonnet-4-5', 'gpt-5-codex', 'deepseek-r1']);
  assert.equal(routingPassed, 5);

  console.log(`Route #1 Wave0 : selection=${routeWave0.route.selection} | role=${routeWave0.route.role} | orthogonal=${routeWave0.route.preferOrthogonalFamily}`);
  console.log(`Route #2 Auth  : selection=${routeAuth.route.selection} | role=${routeAuth.route.role} | orthogonal=${routeAuth.route.preferOrthogonalFamily}`);
  console.log(`Route #3 R2    : selection=${routeR2.route.selection} | role=${routeR2.route.role} | orthogonal=${routeR2.route.preferOrthogonalFamily}`);
  console.log(`Route #4 EcoW1 : selection=${routeEco.route.selection} | role=${routeEco.route.role} | orthogonal=${routeEco.route.preferOrthogonalFamily}`);
  console.log(`Route #5 1-Fam : selection=${routeSingle.route.selection} | agentOptions=${JSON.stringify(host.activationLog.at(-1).agentOptions)}`);

  // =========================================================================
  // Stage 3: Zero-LLM 4-Way Prewarm Pack + L1 Reuse Catalog
  // =========================================================================
  stage(3, 'Zero-LLM 4-Way Prewarm Pack + L1 Reuse Catalog');

  // Pass u-ledger so host onUnitVerified runs ContextPrewarmerEngine.recordGreenExports() -> shared_primitive notes
  const ledgerSubmit = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-ledger', changedPaths: ['src/billing/ledger.mjs'] }, leadExec),
  );
  assert.equal(ledgerSubmit.ok, true);
  assert.equal(ledgerSubmit.unitStatus, 'done');
  const sharedPrimitives = store.listLedgerNotes(repoRoot, 'shared_primitive');
  assert.ok(sharedPrimitives.length >= 3, `Expected >= 3 shared_primitive notes, got ${sharedPrimitives.length}`);

  // Record an active FTS5 ledger note matching billing/discount tokens
  const debtRes = parseJson(
    await host.callTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'src/billing/discount.mjs',
        title: 'discount rounding cap',
        summary: 'Clamp billing discount percentage to [0, 100] before rounding minor units.',
        ceiling: 'Before v2 billing release',
        upgradePlan: 'Clamp discountPct in applyDiscount and keep integer minor units',
      },
      leadExec,
    ),
  );
  assert.equal(debtRes.ok, true);

  // Claim u-discount and hit R0 -> R1 -> R2 so packages/dsh-host/lib/index.js invokes
  // real ContextPrewarmerEngine.buildSubagentPack() + dispatchFreshSubagent()
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-discount' }, leadExec)).ok, true);

  const discFail1 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-discount', changedPaths: ['src/billing/discount.mjs'] }, leadExec),
  );
  assert.equal(discFail1.ok, false);
  assert.equal(discFail1.decision, 'RETRY_SAME_CONTEXT');
  assert.equal(discFail1.retryRung, 1);

  let capturedPrewarmPrompt = '';
  let capturedPrewarmOptions = null;
  host.setActivationHandler(async (opts) => {
    capturedPrewarmPrompt = opts.prompt ?? '';
    capturedPrewarmOptions = opts.agentOptions ?? null;
    // Reuse impl-child activation handle so active subagent count stays exactly 3
    return { id: implChild.id, sessionId: implChild.sessionId };
  });

  const discFail2 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-discount', changedPaths: ['src/billing/discount.mjs'] }, leadExec),
  );
  assert.equal(discFail2.ok, false);
  assert.equal(discFail2.decision, 'FRESH_SUBAGENT');
  assert.equal(discFail2.retryRung, 2);
  assert.equal(discFail2.r2Dispatch?.dispatched, true);
  assert.equal(discFail2.r2Dispatch?.selection, 'frontier');
  assert.deepEqual(capturedPrewarmOptions, { provider: 'mock', model: 'claude-sonnet-4-5', selection: 'frontier', preferOrthogonalFamily: true });

  const promptSplitIdx = capturedPrewarmPrompt.indexOf('\n\n[R2 FIREFIGHTING]');
  assert.ok(promptSplitIdx > 0, `Expected prewarm header before [R2 FIREFIGHTING], got:\n${capturedPrewarmPrompt}`);
  const prewarmBlock = capturedPrewarmPrompt.slice(0, promptSplitIdx);
  const prewarmBytes = utf8Bytes(prewarmBlock);
  assert.ok(prewarmBytes > 0 && prewarmBytes <= 2200, `Expected 0 < prewarmBytes <= 2200, got ${prewarmBytes}`);

  // Extract and bound-check the L1 Reuse Catalog section (<= 1,200 B); W101 起整块由不可信 nonce 围栏包裹。
  const catalogPrefix = '[L1 Reuse Catalog]\n';
  const contextMarker = '\n\n[Prewarm Context]\n';
  const catalogStart = prewarmBlock.indexOf(catalogPrefix);
  assert.ok(catalogStart >= 0, `Expected L1 Reuse Catalog inside the untrusted fence, got:\n${prewarmBlock}`);
  const ctxIdx = prewarmBlock.indexOf(contextMarker);
  assert.ok(ctxIdx > catalogStart + catalogPrefix.length);
  const reuseCatalogSection = prewarmBlock.slice(catalogStart + catalogPrefix.length, ctxIdx);
  const reuseCatalogBytes = utf8Bytes(reuseCatalogSection);
  assert.ok(reuseCatalogBytes > 0 && reuseCatalogBytes <= 1200, `Expected <= 1200 B L1 Reuse Catalog, got ${reuseCatalogBytes}`);
  assert.ok(reuseCatalogSection.includes('computeInvoiceTotal'));
  assert.ok(reuseCatalogSection.includes('BillingLedger'));

  // Verify all 4 prewarm context ways inside [Prewarm Context]
  const contextSection = prewarmBlock.slice(ctxIdx + contextMarker.length);
  assert.ok(contextSection.includes('Exports:'), 'Missing neighbor exports in prewarm pack');
  assert.ok(contextSection.includes('src/billing/helper.mjs') && contextSection.includes('BILLING_CURRENCY'));
  assert.ok(contextSection.includes('Co-change:'), 'Missing git co-change hints in prewarm pack');
  assert.ok(contextSection.includes('src/billing/tax-rules.mjs'));
  assert.ok(contextSection.includes('Notes:'), 'Missing FTS5 ledger notes in prewarm pack');
  assert.ok(contextSection.includes('discount rounding cap'));
  assert.ok(contextSection.includes('Curia:'), 'Missing Curia active pointers in prewarm pack');
  assert.ok(contextSection.includes('docs/BILLING.md (standard v2.0.0)'));
  assert.ok(contextSection.includes('.agents/plans/billing/design.md (spec v1.0.0)'));
  assert.equal(contextSection.includes('OLD_BILLING.md'), false);

  // Confirm ZERO main-agent contamination
  const leadCapsuleAfterPrewarm = promptSpec.text(leadAgent);
  assert.ok(utf8Bytes(leadCapsuleAfterPrewarm) <= 260);
  assert.equal(leadCapsuleAfterPrewarm.includes('[L1 Reuse Catalog]'), false);
  assert.equal(leadCapsuleAfterPrewarm.includes('[Prewarm Context]'), false);
  assert.equal(leadCapsuleAfterPrewarm.includes('Co-change:'), false);
  assert.equal(leadCapsuleAfterPrewarm.includes('docs/BILLING.md'), false);
  assert.equal(leadCapsuleAfterPrewarm.includes('discount rounding cap'), false);

  console.log(`Prewarm pack   : ${prewarmBytes}B/2200B | L1 Reuse Catalog=${reuseCatalogBytes}B/1200B (primitives=${sharedPrimitives.length})`);
  console.log('4-way contents : Exports(helper.mjs) + Co-change(tax-rules.mjs) + FTS5(discount rounding cap) + Curia(BILLING.md v2.0.0)');
  console.log(`Main isolation : lead capsule=${utf8Bytes(leadCapsuleAfterPrewarm)}B <= 260B | prewarmContamination=false`);

  // =========================================================================
  // Stage 4: Multi-Hop 4-Bucket Token Rollup & Stubborn-Child Amend Reparenting
  // =========================================================================
  stage(4, 'Multi-Hop 4-Bucket Token Rollup & Stubborn-Child Amend Reparenting');

  // Verify 2-hop parent link is intact before token rollup & amend
  assert.equal(state.childToRootSession.get(helperGrandchild.sessionId), implChild.sessionId);
  assert.equal(state.childToRootSession.get(implChild.sessionId), leadSessionId);
  assert.equal(state.resolveRootSession(helperGrandchild.sessionId), leadSessionId);

  // Non-final streaming attempt must be ignored completely (including its reasoningTokens)
  host.emit('session/event', {
    type: 'assistant/attempt',
    sessionId: leadSessionId,
    payload: { messageId: 'm-root', final: false, costUsd: 9.99 },
    usage: { uncachedInput: 500, output: 100, cacheRead: 50, cacheWrite: 25, reasoningTokens: 777 },
  });

  // Root: final attempt followed by finalized message with same messageId (dedup, no double-count)
  host.emit('session/event', {
    type: 'assistant/attempt',
    sessionId: leadSessionId,
    payload: { messageId: 'm-root', final: true, costUsd: 0.03 },
    usage: { uncachedInput: 1200, output: 200, cacheRead: 400, cacheWrite: 100, reasoningTokens: 900 },
  });
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: leadSessionId,
    payload: { messageId: 'm-root', costUsd: 0.04 },
    usage: { uncachedInput: 1200, output: 300, cacheRead: 400, cacheWrite: 100, reasoningTokens: 900 },
  });
  // Duplicate finalized message delivery must be ignored
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: leadSessionId,
    payload: { messageId: 'm-root', costUsd: 0.04 },
    usage: { uncachedInput: 1200, output: 300, cacheRead: 400, cacheWrite: 100, reasoningTokens: 900 },
  });

  // Child (1-hop -> sess-lead): 800 + 250 + 350 + 100 = 1500 (reasoningTokens=600 ignored)
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: implChild.sessionId,
    payload: { messageId: 'm-child', costUsd: 0.03 },
    usage: { uncachedInput: 800, output: 250, cacheRead: 350, cacheWrite: 100, reasoningTokens: 600 },
  });

  // Grandchild (2-hop -> sess-impl-child -> sess-lead): 500 + 200 + 250 + 50 = 1000 (reasoningTokens=450 ignored)
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: helperGrandchild.sessionId,
    payload: { messageId: 'm-grandchild', costUsd: 0.02 },
    usage: { uncachedInput: 500, output: 200, cacheRead: 250, cacheWrite: 50, reasoningTokens: 450 },
  });

  const sqlBeforeAmend = readRunTokensFromSqlite(store.dbPath, runId);
  assert.equal(Number(sqlBeforeAmend.spent_tokens), 4500);
  assert.ok(Math.abs(Number(sqlBeforeAmend.spent_usd) - 0.09) < 1e-9);
  console.log(
    `4-bucket rollup: root(2000) + child(1500) + grandchild(1000) = ${sqlBeforeAmend.spent_tokens} tokens (1950 reasoningTokens ignored) | spent_usd=${Number(sqlBeforeAmend.spent_usd).toFixed(2)}`,
  );

  // Human /berry amend issues single-use token; stubborn helper-grandchild refuses cancellation
  const amendCmdReply = await host.runCommand(
    'berry',
    'amend Pivot discount tier policy and cancel superseded workers',
    leadExec,
  );
  assert.ok(amendCmdReply.includes('Human amend token issued'));
  assert.equal(state.hasHumanAmendToken(runId), true);

  host.setCancelHandler(async (childId) => {
    if (childId === helperGrandchild.id) {
      throw new Error('stubborn grandchild refused cancellation');
    }
  });

  const amendRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Ship tiered billing discount (AMD-TIER) with resilient multi-agent guards',
        supersededReqIds: ['REQ-DISCOUNT'],
        addedReqs: [
          { reqId: 'AMD-TIER', kind: 'AMD', statement: 'Apply tiered clamped billing discounts in src/billing/discount.mjs' },
        ],
        impactedUnitIds: ['u-discount'],
      },
      leadExec,
    ),
  );
  assert.equal(amendRes.ok, true);
  assert.equal(amendRes.state, 'SCOPING');
  assert.equal(amendRes.cancelledSubagents, 2);
  assert.deepEqual(
    host.cancelAttempts.map((c) => c.childId).sort(),
    ['helper-grandchild', 'impl-child', 'readonly-auditor'],
  );
  assert.ok(host.cancelAttempts.every((c) => c.reason === 'superseded_by_amendment'));

  // Compliant children purged cleanly
  assert.equal(state.childToRootSession.has(implChild.id), false);
  assert.equal(state.childToRootSession.has(implChild.sessionId), false);
  assert.equal(state.childPolicies.has(implChild.id), false);
  assert.equal(state.childToRootSession.has(readonlyAuditor.id), false);
  assert.equal(state.childToRootSession.has(readonlyAuditor.sessionId), false);
  assert.equal(state.childPolicies.has(readonlyAuditor.id), false);

  // Stubborn surviving helper-grandchild reparented directly to root sess-lead & keeps R1-R4 guard!
  assert.equal(state.childToRootSession.get(helperGrandchild.id), leadSessionId);
  assert.equal(state.childToRootSession.get(helperGrandchild.sessionId), leadSessionId);
  assert.equal(state.resolveRootSession(helperGrandchild.sessionId), leadSessionId);
  assert.equal(state.childPolicies.get(helperGrandchild.id), 'r1_r4');
  assert.equal(state.childPolicies.get(helperGrandchild.sessionId), 'r1_r4');

  // Verify surviving stubborn grandchild STILL cannot bypass R1, R2, R3, or R4 after parent deletion
  for (const [label, tool, args, expectedCode] of [
    ['R1', 'write', { file_path: '.env', content: 'LEAK=1\n' }, 'R1_CREDENTIAL'],
    ['R2', 'write', { file_path: 'src/auth/token-guard.mjs', content: '// bypass\n' }, 'R2_OUT_OF_LEASE'],
    ['R3', 'bash', { command: 'rm -rf /' }, 'R3_DESTRUCTIVE'],
  ]) {
    let ran = false;
    const res = await host.dispatchTool(tool, args, grandchildExec, async () => {
      ran = true;
      return { isError: false, content: 'escaped' };
    });
    const body = parseJson(res);
    assert.equal(res.isError, true, `Expected stubborn grandchild ${label} block`);
    assert.equal(ran, false, `Expected stubborn grandchild ${label} leaf not to run`);
    assert.equal(body.info.code, 'FIREWALL_BLOCKED');
    const actualViolation = body.info.violationCode ?? body.info.violations?.[0]?.code;
    assert.equal(actualViolation, expectedCode);
  }
  const lockedLedgerPath = join(repoRoot, 'tests/ledger.test.mjs');
  const origLockedLedger = readFileSync(lockedLedgerPath, 'utf8');
  const postAmendR4 = await host.dispatchTool(
    'bash',
    { command: 'stubborn grandchild attempts indirect locked-test mutation' },
    grandchildExec,
    async () => {
      writeFileSync(lockedLedgerPath, '// tampered after parent amend\n', 'utf8');
      return { isError: false, content: 'mutated locked test' };
    },
  );
  assert.equal(postAmendR4.isError, true);
  assert.ok(String(postAmendR4.content).includes('[FIREWALL_BLOCKED]'));
  assert.ok(String(postAmendR4.content).includes('rolledBack: tests/ledger.test.mjs'));
  assert.equal(readFileSync(lockedLedgerPath, 'utf8'), origLockedLedger);

  // Post-reparenting usage from surviving stubborn grandchild still rolls up into SQLite spent_tokens
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: helperGrandchild.sessionId,
    payload: { messageId: 'm-grandchild-reparented', costUsd: 0.01 },
    usage: { uncachedInput: 100, output: 50, cacheRead: 30, cacheWrite: 20, reasoningTokens: 200 },
  });
  const sqlAfterAmend = readRunTokensFromSqlite(store.dbPath, runId);
  assert.equal(Number(sqlAfterAmend.spent_tokens), 4700);
  assert.ok(Math.abs(Number(sqlAfterAmend.spent_usd) - 0.10) < 1e-9);

  // Confirm zero repository pollution & healthy RAM sentinel
  assert.equal(store.assertIntegritySentinel().ok, true);
  assert.equal(existsSync(join(repoRoot, '.berrycode')), false);
  const gitPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  assert.equal(gitPorcelain, '');

  console.log(
    `Amend cancel   : cancelledSubagents=${amendRes.cancelledSubagents}/3 (impl-child, readonly-auditor purged) | stubborn=helper-grandchild`,
  );
  console.log(
    `Reparenting    : helper-grandchild edge sess-impl-child -> ${state.childToRootSession.get(helperGrandchild.sessionId)} | policy=${state.childPolicies.get(helperGrandchild.id)} | post-amend R1-R4=BLOCKED`,
  );
  console.log(
    `Post-amend roll: sqlite spent_tokens=${sqlAfterAmend.spent_tokens} | spent_usd=${Number(sqlAfterAmend.spent_usd).toFixed(2)} | gitDirty=false`,
  );

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | subagents=3 | routing=${routingPassed}/5 | prewarm=${prewarmBytes}B/2200B | zero repo pollution | proves=subagent routing and prewarm stay isolated`,
  );
} finally {
  try {
    host?.dispose();
  } catch {
    /* ignore */
  }
  resetRetainedPluginBucket(retainedModule);
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
