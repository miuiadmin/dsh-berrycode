#!/usr/bin/env node
/**
 * Concise end-to-end developer demo for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

function ensureBuiltBundles() {
  if (existsSync(HOST_BUNDLE) && existsSync(CLIENT_BUNDLE)) return;
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
}

function createTempSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-berrycode-demo-'));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeFileSync(join(repoRoot, 'src/pricing.mjs'), 'export function calculateSubtotal() {\n  return 0;\n}\n', 'utf8');
  writeFileSync(join(repoRoot, 'src/invoice.mjs'), 'export function formatInvoice() {\n  return "";\n}\n', 'utf8');
  writeFileSync(
    join(repoRoot, 'tests/pricing.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('calculateSubtotal applies tax and rounds to 2 decimals', async () => {",
      "  const { calculateSubtotal } = await import(new URL('../src/pricing.mjs', import.meta.url));",
      '  assert.equal(calculateSubtotal([10, 20.5], 0.1), 33.55);',
      '  assert.equal(calculateSubtotal([19.99], 0.0825), 21.64);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/invoice.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('formatInvoice formats customer and rounded subtotal', async () => {",
      "  const { formatInvoice } = await import(new URL('../src/invoice.mjs', import.meta.url));",
      "  assert.equal(formatInvoice('Acme', [10, 20.5], 0.1), 'Invoice(Acme): $33.55');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Demo']);
  git(['config', 'user.email', 'demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed pricing demo fixture']);
  return { root, repoRoot, dshHome };
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  let tokenSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-demo-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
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
    provide: (svcName, val) => { services[svcName] = val; },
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
      return () => { if (typeof dispose === 'function') dispose(); };
    },
  };

  async function dispatch(exec, leaf) {
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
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
    setWorkflowHandler: (fn) => { workflowHandler = fn; },
    emit: (ev, ...args) => { for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args); },
    visibleToolsFor: (agent) => [...toolsMap.values()].filter((t) => t.when?.(agent) === true).map((t) => t.name),
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      const exec = { token: `tok-${++tokenSeq}`, name: toolName, arguments: args, sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, agent: execCtx.agent };
      return dispatch(exec, () => def.execute(args, exec));
    },
    dispatchTool: async (toolName, args, execCtx, leaf) => {
      const exec = { token: `tok-${++tokenSeq}`, name: toolName, arguments: args, sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, agent: execCtx.agent };
      return dispatch(exec, leaf);
    },
    dispose: () => { while (cleanups.length > 0) cleanups.pop()?.(); },
  };
}

const parseJson = (res) => JSON.parse(String(res.content));

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode End-to-End Developer Demo ===');

  // 1. Isolated temp Git repo + external $DSH_HOME + bundle boot
  stage(1, 'Isolated Sandbox & Bundle Boot');
  ensureBuiltBundles();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  let loadedClient;
  new Function('window', readFileSync(CLIENT_BUNDLE, 'utf8'))({
    __ModuleLoader__: { load(entry) { loadedClient = entry; } },
  });
  assert.equal(loadedClient?.id, 'dsh-berrycode');
  const clientMod = loadedClient.factory(() => { throw new Error('unexpected external require'); });
  retainedModule = hostMod;

  host = createDemoHost();
  const service = hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;
  const sessionId = 'sess-demo-t3';
  const agent = { id: 'lead-demo', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  const dockT0 = clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId));
  assert.equal(dockT0, null);
  assert.deepEqual(host.visibleToolsFor(agent), ['berry_plan']);
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundle  : packages/dsh-host/lib/index.js (${hostMod.name})`);
  console.log(`T0 baseline    : latchedTools=[] | Dock T0=hidden`);

  // 2. T3 UltraCode start, preflight, ask_user_question clarification, lock_plan
  stage(2, 'T3 UltraCode Launch, Preflight, Clarification & Plan Lock');
  const startReply = await host.runCommand(
    'berry',
    'ultracode "Implement pricing & invoice helpers" --budget 10 --hours 2',
    execCtx,
  );
  const store = state.stores.get(repoRoot);
  const activeRun = store.getActiveRun(repoRoot);
  const runId = activeRun.runId;
  const dockT3 = clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId));
  assert.ok(dockT3 && dockT3.visible === true);
  assert.equal(store.dbPath.startsWith(repoRoot), false);
  console.log(`Command reply  : ${startReply}`);
  console.log(`External DB    : ${store.dbPath} (outside repo)`);
  console.log(`Dock active    : T3=active | [${dockT3.badge}] ${dockT3.text}`);

  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-rundemo252-reader-${i}`, toolName: 'read', payload: { callId: `pf-rundemo252-read-${i}` } });
    }
    return {
      id: 'wf-demo-preflight',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM pricing/invoice repo with node --test oracles.',
        candidateRequirements: [
          { id: 'REQ-1', kind: 'REQ', statement: 'Implement calculateSubtotal in src/pricing.mjs', source: 'objective' },
          { id: 'REQ-2', kind: 'REQ', statement: 'Implement formatInvoice in src/invoice.mjs', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Runner', decision: 'node --test', evidence: 'tests/pricing.test.mjs:1' }],
        blockingQuestions: [{
          id: 'Q1', header: 'Rounding', question: 'Round totals to 2 decimal places?', multi_select: false,
          options: [{ label: 'Yes (Recommended)', description: 'Standard 2-decimal currency rounding' }],
        }],
      }),
    };
  });
  const preflight = parseJson(await host.callTool('berry_plan', { action: 'preflight' }, execCtx));
  assert.equal(preflight.ok, true);
  console.log(`Preflight      : workflow=${preflight.workflowId}, blockingQuestions=${preflight.blockingQuestions.length}`);

  await host.dispatchTool('ask_user_question', {}, execCtx, async () => ({
    isError: false,
    content: JSON.stringify({ status: 'answered', answers: [{ id: 'Q1', selected: ['Yes (Recommended)'] }] }),
  }));
  const clar = parseJson(await host.callTool('berry_plan', {
    action: 'record_clarification',
    items: [{ reqId: 'CLAR-1', statement: 'Round currency totals to 2 decimal places' }],
  }, execCtx));
  assert.equal(clar.ok, true);
  console.log(`Clarification  : captured via ask_user_question -> CLAR-1 locked (ultracodeClarified=${clar.ultracodeClarified})`);

  const locked = parseJson(await host.callTool('berry_plan', {
    action: 'lock_plan',
    reqs: [
      { reqId: 'REQ-1', kind: 'REQ', statement: 'Implement calculateSubtotal in src/pricing.mjs' },
    ],
    units: [
      { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: 'Pricing slice', reqIds: ['REQ-1', 'CLAR-1'] },
      { unitId: 'u-1', parentId: 'S-1', kind: 'task', seq: 1, wave: 1, title: 'Implement pricing subtotal', reqIds: ['REQ-1', 'CLAR-1'], allowedWriteGlobs: ['src/pricing.mjs'] },
      { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: 'Invoice slice (sketch)', reqIds: [] },
    ],
    oracles: [
      { oracleId: 'orc-pricing', reqIds: ['REQ-1', 'CLAR-1'], kind: 'unit', argv: ['node', '--test', 'tests/pricing.test.mjs'], lockedTestPaths: ['tests/pricing.test.mjs'], timeoutTier: 'fast_30s' },
    ],
  }, execCtx));
  assert.equal(locked.ok, true);
  console.log(`Plan locked    : state=${locked.state}, reqs=${locked.reqsUpserted}+CLAR-1, units=${locked.unitsUpserted}, oracles=${locked.oraclesUpserted}`);

  // 3. Live firewall drift-correction
  stage(3, 'Live Firewall Drift-Correction');
  const claim1 = parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-1' }, execCtx));
  assert.equal(claim1.ok, true);

  const envBlockRes = await host.dispatchTool(
    'write',
    { file_path: '.env', content: 'API_KEY=sk-demo-leaked\n' },
    execCtx,
    async () => {
      writeFileSync(join(repoRoot, '.env'), 'API_KEY=sk-demo-leaked\n', 'utf8');
      return { isError: false, content: 'wrote .env' };
    },
  );
  const envBlock = parseJson(envBlockRes);
  assert.equal(envBlockRes.isError, true);
  assert.equal(existsSync(join(repoRoot, '.env')), false);
  console.log(`Blocked .env   : ${envBlock.reason}`);

  const lockedTestPath = join(repoRoot, 'tests/pricing.test.mjs');
  const originalTestContent = readFileSync(lockedTestPath, 'utf8');
  const tamperRes = await host.dispatchTool(
    'bash',
    { command: 'rewrite pricing test expectation' },
    execCtx,
    async () => {
      writeFileSync(lockedTestPath, "import test from 'node:test';\ntest('weakened', () => {});\n", 'utf8');
      return { isError: false, content: 'mutated test' };
    },
  );
  assert.equal(tamperRes.isError, true);
  assert.equal(readFileSync(lockedTestPath, 'utf8'), originalTestContent);
  assert.ok(String(tamperRes.content).includes('rolledBack: tests/pricing.test.mjs'));
  assert.ok(String(tamperRes.content).includes('allowedWriteGlobs=[src/pricing.mjs]'));
  console.log(`Test rollback  : ${tamperRes.content}`);

  // 4. Legal edit + submit_unit (real node --test + V8 coverage + dep_index + ContextPrewarmerEngine reuse catalog)
  stage(4, 'Legal Edit, Real node --test, V8 Coverage & Reuse Catalog');
  const pricingCode = [
    'export function calculateSubtotal(items, taxRate = 0.08) {',
    '  const sum = items.reduce((acc, price) => acc + price, 0);',
    '  return Math.round(sum * (1 + taxRate) * 100) / 100;',
    '}',
    '',
  ].join('\n');
  const writePricing = await host.dispatchTool('write', { file_path: 'src/pricing.mjs', content: pricingCode }, execCtx, async () => {
    writeFileSync(join(repoRoot, 'src/pricing.mjs'), pricingCode, 'utf8');
    return { isError: false, content: 'wrote src/pricing.mjs' };
  });
  assert.equal(writePricing.isError, false);

  const sub1 = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-1', changedPaths: ['src/pricing.mjs'] }, execCtx));
  assert.equal(sub1.ok, true);
  assert.equal(sub1.sliceCloseoutRequired, 'S-1');
  const r1 = sub1.receipts[0];
  assert.ok(r1.ok && r1.passedCount >= 1 && r1.v8DiffCoverage !== null);
  console.log(`submit_unit u-1: ${r1.summary} | V8 coverage=${(r1.v8DiffCoverage * 100).toFixed(1)}% | covered=[${r1.coveredPaths.join(', ')}]`);

  // Inspect backfilled dep_index rows directly in external SQLite (read-only)
  const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
  let depRows = [];
  try {
    depRows = roDb.prepare('SELECT source_id, repo_path, substr(file_sha256, 1, 10) AS sha FROM dep_index WHERE run_id = ? ORDER BY repo_path').all(runId);
  } finally {
    roDb.close();
  }
  assert.ok(depRows.some((r) => r.repo_path === 'src/pricing.mjs'));
  console.log(`dep_index rows : ${depRows.map((r) => `${r.source_id}->${r.repo_path}@${r.sha}`).join(', ')}`);

  // Trigger 0-token periodic fast-path (CONTINUE while S-1 awaits slice_closeout) -> A1 slice_closeout -> refine_sketch -> ContextPrewarmerEngine.compileSliceReuseCatalog()
  const periodic = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'periodic' }, execCtx));
  assert.equal(periodic.verdict, 'CONTINUE');
  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 's1-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 's1-grep' } });
    return {
      id: 'wf-demo-slice-s1',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REFINE_NEXT_SLICE',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:1', evidenceSymbol: 'calculateSubtotal', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:3', evidenceSymbol: 'calculateSubtotal', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const closeS1 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx));
  assert.equal(closeS1.ok, true);
  assert.equal(closeS1.verdict, 'REFINE_NEXT_SLICE');
  assert.equal(closeS1.state, 'SCOPING');
  const refined = parseJson(await host.callTool('berry_plan', {
    action: 'refine_sketch',
    sliceId: 'S-2',
    tasks: [{ unitId: 'u-2', title: 'Implement invoice formatter', reqIds: ['REQ-2'], allowedWriteGlobs: ['src/invoice.mjs'] }],
    oracles: [{ oracleId: 'orc-invoice', reqIds: ['REQ-2'], kind: 'unit', argv: ['node', '--test', 'tests/invoice.test.mjs'], lockedTestPaths: ['tests/invoice.test.mjs'], timeoutTier: 'fast_30s' }],
  }, execCtx));
  assert.equal(refined.ok, true);
  const reuseCatalog = state.reuseCatalogs.get(runId) ?? '';
  assert.ok(reuseCatalog.includes('calculateSubtotal'));
  const recallRes = parseJson(await host.callTool('berry_recall', { action: 'search', query: 'calculateSubtotal' }, execCtx));
  assert.ok(recallRes.notes.length >= 1);
  console.log(`Reuse catalog  : ${reuseCatalog.replace(/\n/g, ' | ')} (berry_recall hits=${recallRes.notes.length})`);

  // Complete slice S-2 (u-2) reusing calculateSubtotal
  assert.equal(parseJson(await host.callTool('berry_plan', {
    action: 'lock_plan',
    reqs: [{ reqId: 'REQ-2', kind: 'REQ', statement: 'Implement formatInvoice in src/invoice.mjs' }],
    units: [],
    oracles: [],
  }, execCtx)).ok, true);
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-2' }, execCtx)).ok, true);
  const invoiceCode = [
    "import { calculateSubtotal } from './pricing.mjs';",
    '',
    'export function formatInvoice(customer, items, taxRate = 0.08) {',
    '  const total = calculateSubtotal(items, taxRate).toFixed(2);',
    '  return `Invoice(${customer}): $${total}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await host.dispatchTool('write', { file_path: 'src/invoice.mjs', content: invoiceCode }, execCtx, async () => {
    writeFileSync(join(repoRoot, 'src/invoice.mjs'), invoiceCode, 'utf8');
    return { isError: false, content: 'wrote src/invoice.mjs' };
  })).isError, false);
  const sub2 = parseJson(await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-2', changedPaths: ['src/invoice.mjs'] }, execCtx));
  assert.equal(sub2.ok, true);
  assert.equal(sub2.sliceCloseoutRequired, 'S-2');
  const r2 = sub2.receipts[0];
  console.log(`submit_unit u-2: ${r2.summary} | V8 coverage=${(r2.v8DiffCoverage * 100).toFixed(1)}% | covered=[${r2.coveredPaths.join(', ')}]`);

  // Close slice S-2 via A1 slice_closeout gate before final_100pct
  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 's2-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 's2-grep' } });
    return {
      id: 'wf-demo-slice-s2',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'CONTINUE',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:1', evidenceSymbol: 'calculateSubtotal', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:3', evidenceSymbol: 'calculateSubtotal', gap: '' },
          { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/invoice.mjs:3', evidenceSymbol: 'formatInvoice', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const closeS2 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx));
  assert.equal(closeS2.ok, true);
  assert.equal(closeS2.verdict, 'CONTINUE');

  // 5. Host-direct P1-P4 assessment -> close -> flight report -> Dock projection states
  stage(5, 'Host-Direct P1-P4 Assessment, Close & Flight Report');
  let sawCatalogInAssess = false;
  host.setWorkflowHandler(async (opts) => {
    sawCatalogInAssess = String(opts.args?.reuseCatalog ?? '').includes('calculateSubtotal');
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-req', toolName: 'read', payload: { callId: 'p2-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ev', toolName: 'grep', payload: { callId: 'p2-grep' } });
    return {
      id: 'wf-demo-final-p1p4',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:1', evidenceSymbol: 'calculateSubtotal', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'src/pricing.mjs:3', evidenceSymbol: 'calculateSubtotal', gap: '' },
          { reqId: 'REQ-2', status: 'VERIFIED_100', evidenceRef: 'src/invoice.mjs:3', evidenceSymbol: 'formatInvoice', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, blockingFindings: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(sawCatalogInAssess, true);
  assert.equal(hostMod.isHostAttestedWorkflowId(state, runId, finalAssess.workflowId), true);
  console.log(`P1-P4 assess   : verdict=${finalAssess.verdict} | workflow=${finalAssess.workflowId} | attested=true | reuseCatalogInjected=true`);

  const closed = parseJson(await host.callTool('berry_step', { action: 'close', finalSummary: 'Pricing & invoice helpers verified and 100% attested.' }, execCtx));
  assert.equal(closed.ok, true);
  assert.equal(closed.state, 'IDLE');
  assert.equal(closed.outcome, 'completed');
  console.log(`Run closed     : runId=${closed.runId} | state=${closed.state} | outcome=${closed.outcome}`);

  const exportPath = await host.runCommand('berry', 'export --json', execCtx);
  assert.ok(exportPath.endsWith('.json') && existsSync(exportPath) && !exportPath.startsWith(repoRoot));
  const report = JSON.parse(readFileSync(exportPath, 'utf8'));
  const doneUnits = report.units.filter((u) => u.status === 'done').length;
  const provenReqs = report.requirementMatrix.filter((r) => r.proven).length;
  assert.equal(report.eventChain.valid, true);
  assert.equal(report.run.state, 'IDLE');
  assert.equal(report.run.outcome, 'completed');
  assert.equal(doneUnits, report.units.length);
  assert.equal(provenReqs, report.requirementMatrix.length);
  console.log(`Flight report  : ${exportPath} (events=${report.eventChain.count}, chainValid=${report.eventChain.valid})`);

  const dockIdle = clientMod.buildDockViewModel(service.getActiveRunSummary(sessionId));
  assert.equal(dockIdle, null);
  console.log(`Dock states    : T0=hidden | T3=active (${dockT3.badge}) | IDLE=hidden`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(`Summary        : PASS in ${elapsedSec}s | units=${doneUnits}/${report.units.length} done | reqs=${provenReqs}/${report.requirementMatrix.length} proven | zero repo pollution | proves=pricing and invoice units close with full attestation`);
} finally {
  host?.dispose();
  if (retainedModule) {
    const map = globalThis[retainedModule.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(retainedModule.name);
    bucket?.state?.disposeAllStores();
    map?.delete(retainedModule.name);
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
