#!/usr/bin/env node
/**
 * Mid-run amendment, 2-probe flaky discrimination, restart-resilient lastFailureSig R0->R2,
 * and human-authorized debt retirement demo for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-amend-flaky-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewAmendedT3Fixture, reviewT3Fixture } from './lib/clarification-fixture.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

function ensureBuiltBundle() {
  if (existsSync(HOST_BUNDLE)) return;
  execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
}

function createTempSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-berrycode-amend-flaky-demo-'));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  const probeStateDir = join(root, 'probe-state');
  const unrelatedCounterPath = join(probeStateDir, 'unrelated-flake.count');
  const raceCounterPath = join(probeStateDir, 'loyalty-race.count');

  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(probeStateDir, { recursive: true });

  writeFileSync(
    join(repoRoot, 'src/legacy.mjs'),
    ['export function applyLegacyCoupon(price) {', '  return Math.max(0, price - 5);', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/legacy.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('applyLegacyCoupon deducts flat 5 units', async () => {",
      "  const { applyLegacyCoupon } = await import(new URL('../src/legacy.mjs', import.meta.url));",
      '  assert.equal(applyLegacyCoupon(20), 15);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/unrelated-widget.mjs'),
    ['export function formatWidgetTag(id) {', '  return `widget-${id}`;', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/unrelated-flake.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      '',
      `const COUNTER_FILE = ${JSON.stringify(unrelatedCounterPath)};`,
      '',
      "test('unrelated widget tag formatting tolerates external jitter', async () => {",
      "  const { formatWidgetTag } = await import(new URL('../src/unrelated-widget.mjs', import.meta.url));",
      "  const prev = existsSync(COUNTER_FILE) ? Number(readFileSync(COUNTER_FILE, 'utf8').trim()) : 0;",
      '  const next = prev + 1;',
      "  writeFileSync(COUNTER_FILE, String(next), 'utf8');",
      '  if (next === 1) {',
      "    assert.fail('transient external cache jitter on unrelated widget probe');",
      '  }',
      "  assert.equal(formatWidgetTag(7), 'widget-7');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/loyalty.mjs'),
    ['export function computeLoyaltyTotal(price) {', '  return price;', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/loyalty-race.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeLoyaltyTotal applies 15% gold discount deterministically', async () => {",
      "  const { computeLoyaltyTotal } = await import(new URL('../src/loyalty.mjs', import.meta.url));",
      "  assert.equal(computeLoyaltyTotal(100, 'gold'), 85);",
      "  assert.equal(computeLoyaltyTotal(100, 'standard'), 100);",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/retry-calc.mjs'),
    ['export function computeTierBonus(points) {', '  return points + 1;', '}', ''].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/retry-calc.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeTierBonus doubles earned loyalty points', async () => {",
      "  const { computeTierBonus } = await import(new URL('../src/retry-calc.mjs', import.meta.url));",
      '  assert.equal(computeTierBonus(10), 20);',
      '  assert.equal(computeTierBonus(25), 50);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Amend Flaky Demo']);
  git(['config', 'user.email', 'amend-flaky-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed amend-flaky self-healing fixture']);

  return { root, repoRoot, dshHome, raceCounterPath };
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  const subagentActivations = [];
  const cancelledSubagentCalls = [];
  let tokenSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-amend-flaky-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    llm: {
      listProviders: async () => ['anthropic', 'openai'],
      listModels: async (provider) =>
        provider === 'anthropic'
          ? [{ id: 'claude-sonnet-4-5', family: 'claude' }]
          : provider === 'openai'
            ? [{ id: 'gpt-5-codex', family: 'openai' }]
            : [],
    },
    subagents: {
      startActivation: async (opts) => {
        subagentActivations.push(opts);
        const idx = subagentActivations.length;
        const id = idx === 1 ? 'sub-legacy-worker' : `sub-r2-firefighter-${idx}`;
        return { id };
      },
      cancel: async (childId, reason) => {
        cancelledSubagentCalls.push({ childId, reason });
      },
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
    subagentActivations,
    cancelledSubagentCalls,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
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

const parseJson = (res) => JSON.parse(String(res.content));

function writeViaTool(host, repoRoot, relPath, content, execCtx) {
  return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
    writeFileSync(join(repoRoot, relPath), content, 'utf8');
    return { isError: false, content: `wrote ${relPath}` };
  });
}

function queryDepIndexPaths(dbPath, runId, oracleId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ro
      .prepare("SELECT repo_path FROM dep_index WHERE run_id = ? AND source_kind = 'oracle' AND source_id = ? ORDER BY repo_path")
      .all(runId, oracleId)
      .map((r) => String(r.repo_path));
  } finally {
    ro.close();
  }
}

function queryUnitRow(dbPath, runId, unitId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ro
      .prepare('SELECT unit_id, retry_rung, last_failure_sig, status FROM work_units WHERE run_id = ? AND unit_id = ?')
      .get(runId, unitId);
  } finally {
    ro.close();
  }
}

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode Mid-Run Amendment, Flaky Discrimination & Self-Healing Demo ===');
  ensureBuiltBundle();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome, raceCounterPath } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;

  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  const sessionId = 'sess-amend-flaky-demo';
  const agent = {
    id: 'lead-amend-flaky',
    sessionId,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
    model: 'claude-sonnet-4-5',
  };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundle  : packages/dsh-host/lib/index.js (${hostMod.name})`);

  // Stage 1: Mid-Run /berry amend + A3 Gate + Subagent Cancel + dep_index Cleanup
  stage(1, 'Mid-Run /berry amend, A3 Gate, Subagent Cancel & dep_index Cleanup');
  const startReply = await host.runCommand(
    'berry',
    'ultracode "Ship pricing engine with legacy coupon and widget baseline" --budget 12 --hours 2',
    execCtx,
  );
  assert.ok(startReply.includes('Started T3 run'));
  const store = state.stores.get(repoRoot);
  const runId = store.getActiveRun(repoRoot).runId;
  assert.equal(store.dbPath.startsWith(repoRoot), false);

  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-runamendfl394-reader-${i}`, toolName: 'read', payload: { callId: `pf-runamendfl394-read-${i}` } });
    }
    return {
      id: 'wf-amend-flaky-preflight',
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'Pricing & loyalty ESM project with node --test oracles.',
        candidateRequirements: [
          { id: 'REQ-OLD', kind: 'REQ', statement: 'Apply flat legacy coupon discount', source: 'objective' },
          { id: 'REQ-CORE', kind: 'REQ', statement: 'Preserve unrelated widget tag helper', source: 'objective' },
        ],
        autoResolvedDecisions: [
          { topic: 'Test Runner', decision: 'Use node --test with V8 coverage', evidence: 'tests/legacy.test.mjs:1' },
        ],
        blockingQuestions: [],
      }),
    };
  });
  await reviewT3Fixture(host, execCtx);

  const initialLock = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-OLD', kind: 'REQ', statement: 'Apply legacy flat coupon discount in src/legacy.mjs' },
          { reqId: 'REQ-CORE', kind: 'REQ', statement: 'Keep unrelated widget formatting stable' },
        ],
        units: [
          { unitId: 'u-old', kind: 'task', seq: 1, wave: 1, title: 'Verify legacy coupon', reqIds: ['REQ-OLD'], allowedWriteGlobs: ['src/legacy.mjs'] },
          { unitId: 'u-core', kind: 'task', seq: 2, wave: 1, title: 'Verify widget & loyalty baseline', reqIds: ['REQ-CORE'], allowedWriteGlobs: ['src/loyalty.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-old', reqIds: ['REQ-OLD'], kind: 'unit', argv: [process.execPath, '--test', 'tests/legacy.test.mjs'], lockedTestPaths: ['tests/legacy.test.mjs'], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-core', reqIds: ['REQ-CORE'], kind: 'unit', argv: [process.execPath, '--test', 'tests/unrelated-flake.test.mjs'], lockedTestPaths: ['tests/unrelated-flake.test.mjs'], timeoutTier: 'fast_30s' },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(initialLock.ok, true);
  assert.equal(initialLock.state, 'EXECUTING');

  // Run u-old first so orc-old populates dep_index rows before /berry amend retires it
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-old' }, execCtx)).ok, true);
  const oldSubmit = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-old', changedPaths: ['src/legacy.mjs'] }, execCtx),
  );
  assert.equal(oldSubmit.ok, true);
  assert.equal(oldSubmit.state, 'EXECUTING');
  const oldDepsBefore = queryDepIndexPaths(store.dbPath, runId, 'orc-old');
  assert.ok(oldDepsBefore.includes('src/legacy.mjs'));
  assert.ok(oldDepsBefore.includes('tests/legacy.test.mjs'));

  // Register an active child subagent under the run
  const childDispatch = await hostMod.dispatchFreshSubagent(
    host.ctx,
    { state },
    {
      runId,
      unitId: 'u-old',
      phase: 'execution',
      touchedPaths: ['src/legacy.mjs'],
      mechanical: false,
      prompt: 'Maintain legacy coupon flow for REQ-OLD',
      parentAgent: agent,
      repoRoot,
    },
  );
  assert.equal(childDispatch.activation?.id, 'sub-legacy-worker');
  assert.equal(state.childToRootSession.get('sub-legacy-worker'), sessionId);
  console.log(`Active child   : registered sub-legacy-worker under ${sessionId} | dep_index(orc-old)=[${oldDepsBefore.join(', ')}]`);

  // Unauthorized model berry_plan(amend) must be blocked with GUARD_BLOCKED
  const unauthAmend = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Unauthorized pivot away from REQ-OLD',
        supersededReqIds: ['REQ-OLD'],
        addedReqs: [{ reqId: 'AMD-1', kind: 'AMD', statement: 'Loyalty gold 15% discount' }],
        impactedUnitIds: ['u-old'],
      },
      execCtx,
    ),
  );
  assert.equal(unauthAmend.ok, false);
  assert.equal(unauthAmend.code, 'GUARD_BLOCKED');
  assert.ok(String(unauthAmend.detail).includes('/berry amend'));
  assert.equal(host.cancelledSubagentCalls.length, 0);
  console.log(`Unauth amend   : BLOCKED (${unauthAmend.code}) -> ${unauthAmend.detail}`);

  // Human /berry amend issues single-use token
  const amendCmdReply = await host.runCommand(
    'berry',
    'amend Supersede REQ-OLD legacy coupon with AMD-1 loyalty tier discount',
    execCtx,
  );
  assert.ok(amendCmdReply.includes('Human amend token issued'));
  assert.equal(state.hasHumanAmendToken(runId), true);
  console.log(`Human /berry   : ${amendCmdReply}`);

  // Authorized berry_plan(amend) supersedes REQ-OLD, adds AMD-1, retires orc-old, cleans dep_index, cancels subagent, runs A3 gate
  const amendRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Ship loyalty tier discount (AMD-1) and deterministic bonus calculator',
        supersededReqIds: ['REQ-OLD'],
        addedReqs: [
          { reqId: 'AMD-1', kind: 'AMD', statement: 'Apply 15% gold loyalty discount without race conditions in src/loyalty.mjs' },
        ],
        impactedUnitIds: ['u-old'],
      },
      execCtx,
    ),
  );
  assert.equal(amendRes.ok, true);
  assert.equal(amendRes.state, 'SCOPING');
  assert.equal(amendRes.objectiveRevision, 2);
  assert.deepEqual(amendRes.retiredReqIds, ['REQ-OLD']);
  assert.deepEqual(amendRes.retiredUnitIds, ['u-old']);
  assert.deepEqual(amendRes.retiredOracleIds, ['orc-old']);
  assert.equal(amendRes.deletedDepIndexCount, oldDepsBefore.length);
  assert.equal(amendRes.cancelledSubagents, 1);
  assert.equal(amendRes.a3Verdict, 'CONTINUE');
  assert.equal(state.hasHumanAmendToken(runId), false);
  assert.equal(state.childToRootSession.has('sub-legacy-worker'), false);
  assert.deepEqual(host.cancelledSubagentCalls, [{ childId: 'sub-legacy-worker', reason: 'superseded_by_amendment' }]);
  assert.deepEqual(queryDepIndexPaths(store.dbPath, runId, 'orc-old'), []);

  const a3Event = store
    .listEvents(runId)
    .filter((e) => e.kind === 'assessment')
    .map((e) => JSON.parse(e.payloadJson))
    .find((p) => p.checkpoint === 'amendment');
  assert.ok(a3Event, 'Expected A3 amendment assessment event in SQLite events');
  assert.equal(a3Event.verdict, 'CONTINUE');
  console.log(
    `Amended rev=2  : superseded=[${amendRes.retiredReqIds.join(',')}] added=[AMD-1] retiredOracle=[${amendRes.retiredOracleIds.join(',')}] dep_index deleted=${amendRes.deletedDepIndexCount} cancelledSubagents=${amendRes.cancelledSubagents} A3=${a3Event.checkpoint}/${amendRes.a3Verdict}`,
  );

  // Re-lock amended plan in SCOPING -> EXECUTING with units for AMD-1 & REQ-RETRY
  await reviewAmendedT3Fixture(host, execCtx, {
    id: 'wf-amend-r2-preflight',
    summary: 'The amended objective and locked race oracle specify the loyalty discount without open decisions.',
    evidence: 'tests/loyalty-race.test.mjs',
  });
  const relockRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-RETRY', kind: 'REQ', statement: 'Double earned loyalty points deterministically in src/retry-calc.mjs' },
        ],
        units: [
          { unitId: 'u-race', kind: 'task', seq: 3, wave: 1, title: 'Implement race-free gold loyalty discount', reqIds: ['AMD-1'], allowedWriteGlobs: ['src/loyalty.mjs'] },
          { unitId: 'u-retry', kind: 'task', seq: 4, wave: 1, title: 'Implement deterministic tier bonus', reqIds: ['REQ-RETRY'], allowedWriteGlobs: ['src/retry-calc.mjs'] },
        ],
        oracles: [
          { oracleId: 'orc-race', reqIds: ['AMD-1'], kind: 'unit', argv: [process.execPath, '--test', 'tests/loyalty-race.test.mjs'], lockedTestPaths: ['tests/loyalty-race.test.mjs'], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-retry', reqIds: ['REQ-RETRY'], kind: 'unit', argv: [process.execPath, '--test', 'tests/retry-calc.test.mjs'], lockedTestPaths: ['tests/retry-calc.test.mjs'], timeoutTier: 'fast_30s' },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(relockRes.ok, true);
  assert.equal(relockRes.state, 'EXECUTING');

  // Stage 2: 2-Probe Flaky Discrimination (SUSPECTED_FLAKE vs FLAKY_REGRESSION)
  stage(2, '2-Probe Flaky Discrimination (SUSPECTED_FLAKE vs FLAKY_REGRESSION)');

  // Write racy loyalty implementation so ONLY src/loyalty.mjs is dirty in git
  const racyLoyaltyCode = [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    '',
    `const RACE_COUNTER = ${JSON.stringify(raceCounterPath)};`,
    '',
    'export function computeLoyaltyTotal(price, tier = "standard") {',
    '  if (tier !== "gold") return price;',
    "  const prev = existsSync(RACE_COUNTER) ? Number(readFileSync(RACE_COUNTER, 'utf8').trim()) : 0;",
    '  const next = prev + 1;',
    "  writeFileSync(RACE_COUNTER, String(next), 'utf8');",
    '  if (next === 1) return price;',
    '  return Math.round(price * 0.85);',
    '}',
    '',
  ].join('\n');

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-core' }, execCtx)).ok, true);
  assert.equal((await writeViaTool(host, repoRoot, 'src/loyalty.mjs', racyLoyaltyCode, execCtx)).isError, false);

  // Case 2a: Unrelated stateful flaky test -> SUSPECTED_FLAKE -> ISOLATE_DEBT (flake-*) WITHOUT spending retry_rung
  const flakeSubmit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-core', changedPaths: ['src/loyalty.mjs'], checkFlaky: true },
      execCtx,
    ),
  );
  assert.equal(flakeSubmit.ok, false);
  assert.equal(flakeSubmit.decision, 'ISOLATE_DEBT');
  assert.equal(flakeSubmit.retryRung, 0);
  assert.equal(flakeSubmit.receipts.length, 2);
  assert.equal(flakeSubmit.receipts[0].ok, false);
  assert.equal(flakeSubmit.receipts[1].ok, true);
  assert.equal(queryUnitRow(store.dbPath, runId, 'u-core').retry_rung, 0);

  const flakeEv = store
    .listEvents(runId)
    .filter((e) => e.kind === 'verification' && e.unitId === 'u-core')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(flakeEv?.failureCategory, 'SUSPECTED_FLAKE');

  const flakeDebts = store.listLedgerNotes(repoRoot, 'debt').filter((n) => n.noteId.startsWith('flake-'));
  assert.equal(flakeDebts.length, 1);
  const flakeNote = flakeDebts[0];
  assert.equal(flakeNote.status, 'active');
  console.log(
    `Case 2a flake  : category=${flakeEv.failureCategory} | decision=${flakeSubmit.decision} | retryRung=${flakeSubmit.retryRung} (unspent) | debt=${flakeNote.noteId}`,
  );

  // Stabilized re-run of u-core succeeds cleanly
  const corePass = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-core', changedPaths: ['src/loyalty.mjs'] }, execCtx),
  );
  assert.equal(corePass.ok, true);
  assert.equal(corePass.unitStatus, 'done');

  // Case 2b: Changed-surface race -> FLAKY_REGRESSION -> FIX_RACE (spends retry_rung, no flake debt)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-race' }, execCtx)).ok, true);
  const raceSubmit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-race', changedPaths: ['src/loyalty.mjs'], checkFlaky: true },
      execCtx,
    ),
  );
  assert.equal(raceSubmit.ok, false);
  assert.equal(raceSubmit.decision, 'FIX_RACE');
  assert.equal(raceSubmit.retryRung, 1);
  assert.equal(raceSubmit.receipts.length, 2);
  assert.equal(raceSubmit.receipts[0].ok, false);
  assert.equal(raceSubmit.receipts[1].ok, true);

  const raceEv = store
    .listEvents(runId)
    .filter((e) => e.kind === 'verification' && e.unitId === 'u-race')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(raceEv?.failureCategory, 'FLAKY_REGRESSION');
  assert.equal(store.listLedgerNotes(repoRoot, 'debt').filter((n) => n.noteId.startsWith('flake-')).length, 1);
  console.log(
    `Case 2b race   : category=${raceEv.failureCategory} | decision=${raceSubmit.decision} | retryRung=${raceSubmit.retryRung} | no flake debt added`,
  );

  // Fix race condition in src/loyalty.mjs and verify u-race passes cleanly
  const cleanLoyaltyCode = [
    'export function computeLoyaltyTotal(price, tier = "standard") {',
    '  return tier === "gold" ? Math.round(price * 0.85) : price;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'src/loyalty.mjs', cleanLoyaltyCode, execCtx)).isError, false);
  const raceFixed = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-race', changedPaths: ['src/loyalty.mjs'] }, execCtx),
  );
  assert.equal(raceFixed.ok, true);
  assert.equal(raceFixed.unitStatus, 'done');

  // Stage 3: Restart-Resilient lastFailureSig R0 -> R2 Fresh Subagent
  stage(3, 'Restart-Resilient lastFailureSig R0 -> R2 Fresh Subagent (frontier Orthogonal Routing)');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-retry' }, execCtx)).ok, true);

  // First deterministic failure persists last_failure_sig in SQLite
  const fail1 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-retry', changedPaths: ['src/retry-calc.mjs'] }, execCtx),
  );
  assert.equal(fail1.ok, false);
  assert.equal(fail1.decision, 'RETRY_SAME_CONTEXT');
  assert.equal(fail1.retryRung, 1);

  const retryRow1 = queryUnitRow(store.dbPath, runId, 'u-retry');
  assert.match(String(retryRow1.last_failure_sig), /^[0-9a-f]{64}$/);
  console.log(`Failure #1     : decision=${fail1.decision} | retryRung=${fail1.retryRung} | sqlite last_failure_sig=${String(retryRow1.last_failure_sig).slice(0, 16)}...`);

  // Simulate HMR / restart: preserve retained SQLite store while wiping in-memory tool failSigs
  host.emit('internal/plugin', { reason: 'replacement', uid: 'hmr-reload-1', callback: hostMod.apply });
  host.dispose();
  hostMod.apply(host.ctx, { dshHome });

  // Hydrate unit back at R0 with its persisted SQLite lastFailureSig to verify R0 -> R2 jump with empty failSigs
  const hydratedUnit = store.runInShortTx((tx) => tx.listUnits(runId)).find((u) => u.unitId === 'u-retry');
  assert.equal(hydratedUnit.lastFailureSig, retryRow1.last_failure_sig);
  store.upsertUnits(runId, [{ ...hydratedUnit, retryRung: 0 }]);
  assert.equal(queryUnitRow(store.dbPath, runId, 'u-retry').retry_rung, 0);

  const activationsBeforeR2 = host.subagentActivations.length;
  const fail2 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-retry', changedPaths: ['src/retry-calc.mjs'] }, execCtx),
  );
  assert.equal(fail2.ok, false);
  assert.equal(fail2.decision, 'FRESH_SUBAGENT');
  assert.equal(fail2.retryRung, 2);
  assert.equal(fail2.r2Dispatch?.dispatched, true);
  assert.equal(fail2.r2Dispatch?.selection, 'frontier');
  assert.equal(host.subagentActivations.length, activationsBeforeR2 + 1);
  const r2Activation = host.subagentActivations[host.subagentActivations.length - 1];
  assert.equal(r2Activation.agentOptions?.selection, 'frontier');
  assert.equal(r2Activation.agentOptions?.preferOrthogonalFamily, true);
  console.log(
    `After HMR R0->R2: decision=${fail2.decision} | retryRung=${fail2.retryRung} | selection=${r2Activation.agentOptions.selection} | preferOrthogonalFamily=${r2Activation.agentOptions.preferOrthogonalFamily}`,
  );

  // Fresh subagent fixes src/retry-calc.mjs -> unit passes -> run transitions EXECUTING -> VERIFYING
  const cleanRetryCode = ['export function computeTierBonus(points) {', '  return points * 2;', '}', ''].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'src/retry-calc.mjs', cleanRetryCode, execCtx)).isError, false);
  const retryPass = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-retry', changedPaths: ['src/retry-calc.mjs'] }, execCtx),
  );
  assert.equal(retryPass.ok, true);
  assert.equal(retryPass.unitStatus, 'done');
  assert.equal(retryPass.state, 'VERIFYING');
  console.log(`u-retry green  : unitStatus=${retryPass.unitStatus} | state=${retryPass.state}`);

  // Stage 4: Human-Authorized /berry retire-debt <noteId> & P1-P4 Closeout
  stage(4, 'Human-Authorized /berry retire-debt <noteId> & P1–P4 Closeout');

  // Model self-retiring flake-* debt is blocked
  const unauthRetire = parseJson(
    await host.callTool('berry_recall', { action: 'retire_debt', noteId: flakeNote.noteId }, execCtx),
  );
  assert.equal(unauthRetire.ok, false);
  assert.equal(unauthRetire.code, 'GUARD_BLOCKED');
  assert.ok(String(unauthRetire.detail).includes(`/berry retire-debt ${flakeNote.noteId}`));
  console.log(`Unauth retire  : BLOCKED (${unauthRetire.code}) -> ${unauthRetire.detail}`);

  // Human /berry retire-debt <noteId> issues single-use token
  const retireCmdReply = await host.runCommand('berry', `retire-debt ${flakeNote.noteId}`, execCtx);
  assert.ok(retireCmdReply.includes(`Human debt-retire token issued for ${flakeNote.noteId}`));
  console.log(`Human /berry   : ${retireCmdReply}`);

  // Authorized berry_recall(action="retire_debt") retires debt cleanly
  const retireRes = parseJson(
    await host.callTool('berry_recall', { action: 'retire_debt', noteId: flakeNote.noteId }, execCtx),
  );
  assert.equal(retireRes.ok, true);
  assert.equal(retireRes.status, 'retired');
  assert.equal(retireRes.noteId, flakeNote.noteId);
  const retiredNote = store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === flakeNote.noteId);
  assert.equal(retiredNote?.status, 'retired');
  console.log(`Debt retired   : noteId=${retireRes.noteId} | status=${retiredNote.status}`);

  // P1-P4 final_100pct assessment & closeout
  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'final-read-1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'final-grep-2' } });
    return {
      id: 'wf-amend-flaky-final',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-CORE', status: 'VERIFIED_100', evidenceRef: 'src/unrelated-widget.mjs:1', evidenceSymbol: 'formatWidgetTag', gap: '' },
          { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'src/loyalty.mjs:1', evidenceSymbol: 'computeLoyaltyTotal', gap: '' },
          { reqId: 'REQ-RETRY', status: 'VERIFIED_100', evidenceRef: 'src/retry-calc.mjs:1', evidenceSymbol: 'computeTierBonus', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const assessRes = parseJson(
    await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
  );
  assert.equal(assessRes.ok, true);
  assert.equal(assessRes.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(state, runId, assessRes.workflowId), true);
  console.log(`P1-P4 assess   : workflowId=${assessRes.workflowId} | verdict=${assessRes.verdict} | hostAttested=true`);

  const closeRes = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed amended plan after flaky discrimination, HMR R0->R2 recovery, and debt retirement.' },
      execCtx,
    ),
  );
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');
  assert.equal(store.assertIntegritySentinel().ok, true);
  console.log(`Run closed     : runId=${closeRes.runId} | state=${closeRes.state} / ${closeRes.outcome}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(`Summary        : PASS in ${elapsedSec}s | amend+A3+flaky+lastFailSig+retireDebt=verified | zero repo pollution | proves=mid-run amendment recovers a flaky plan and retires debt`);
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
