#!/usr/bin/env node
/**
 * Production circuit-breakers, debt-ceiling gate, duplicate-gap remediation rescue,
 * and built CLI 5-command production gate demo for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-ci-pipeline-and-budget-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewAmendedT3Fixture, fixtureDecision, reviewT3Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzersGreen, checkHeadlineNonGitSkipped, cliCheckSummary, summarizeAnalyzers } from './lib/cli-check-output.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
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
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

function ensureBuiltBundles() {
  if (!existsSync(HOST_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/dsh-host/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
  if (!existsSync(CLI_BUNDLE)) {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'packages/cli/scripts/build.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
  }
}

function countLines(text) {
  return text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function buildOversizedBigfile35Lines() {
  const lines = [
    '// Deliberately oversized 35-line module to trigger debt-bigfile maxFileLoc=25 gate',
    'export function computeBatchTotals(items) {',
    '  const normalized = [];',
    '  for (const raw of items) {',
    '    const price = Number(raw.price ?? 0);',
    '    const qty = Number(raw.qty ?? 1);',
    '    const discount = Number(raw.discount ?? 0);',
    '    const gross = price * qty;',
    '    const net = Math.max(0, gross - discount);',
    '    normalized.push({',
    '      sku: String(raw.sku ?? "unknown"),',
    '      price,',
    '      qty,',
    '      discount,',
    '      gross,',
    '      net,',
    '    });',
    '  }',
    '  let subtotal = 0;',
    '  let totalDiscount = 0;',
    '  let grandTotal = 0;',
    '  for (const row of normalized) {',
    '    subtotal += row.gross;',
    '    totalDiscount += row.discount;',
    '    grandTotal += row.net;',
    '  }',
    '  return {',
    '    count: normalized.length,',
    '    subtotal: Math.round(subtotal * 100) / 100,',
    '    totalDiscount: Math.round(totalDiscount * 100) / 100,',
    '    grandTotal: Math.round(grandTotal * 100) / 100,',
    '  };',
    '}',
    '// trailing line 34',
    '// trailing line 35',
  ];
  assert.equal(lines.length, 35);
  return `${lines.join('\n')}\n`;
}

function buildRefactoredBigfile15Lines() {
  const lines = [
    'const round2 = (n) => Math.round(n * 100) / 100;',
    'export function computeBatchTotals(items) {',
    '  let subtotal = 0;',
    '  let totalDiscount = 0;',
    '  let grandTotal = 0;',
    '  for (const raw of items) {',
    '    const gross = Number(raw.price ?? 0) * Number(raw.qty ?? 1);',
    '    const discount = Number(raw.discount ?? 0);',
    '    subtotal += gross;',
    '    totalDiscount += discount;',
    '    grandTotal += Math.max(0, gross - discount);',
    '  }',
    '  const count = items.length;',
    '  return { count, subtotal: round2(subtotal), totalDiscount: round2(totalDiscount), grandTotal: round2(grandTotal) };',
    '}',
  ];
  assert.equal(lines.length, 15);
  return `${lines.join('\n')}\n`;
}

function createTempSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-breakers-demo-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');

  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  mkdirSync(join(repoRoot, 'tests'), { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  writeFileSync(
    join(repoRoot, 'src/bigfile.mjs'),
    'export function computeBatchTotals() {\n  return { count: 0, subtotal: 0, totalDiscount: 0, grandTotal: 0 };\n}\n',
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/bigfile.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeBatchTotals calculates subtotal, discount, and grandTotal', async () => {",
      "  const { computeBatchTotals } = await import(new URL('../src/bigfile.mjs', import.meta.url));",
      '  const out = computeBatchTotals([',
      "    { sku: 'A1', price: 25, qty: 2, discount: 5 },",
      "    { sku: 'B2', price: 10, qty: 3, discount: 0 },",
      '  ]);',
      '  assert.deepEqual(out, { count: 2, subtotal: 80, totalDiscount: 5, grandTotal: 75 });',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'src/backoff.mjs'),
    [
      'export function computeBackoffMs(attempt, baseMs = 100) {',
      '  return baseMs * 2 ** Math.max(0, attempt);',
      '}',
      '',
      'export function legacyJitterWindow(attempt) {',
      '  return attempt * 10;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/backoff.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeBackoffMs computes deterministic exponential delay', async () => {",
      "  const { computeBackoffMs } = await import(new URL('../src/backoff.mjs', import.meta.url));",
      '  assert.equal(computeBackoffMs(0, 100), 100);',
      '  assert.equal(computeBackoffMs(2, 100), 400);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/backoff-legacy.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('legacyJitterWindow returns linear window', async () => {",
      "  const { legacyJitterWindow } = await import(new URL('../src/backoff.mjs', import.meta.url));",
      '  assert.equal(legacyJitterWindow(3), 30);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'tests/backoff-cap.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('computeCappedBackoffMs caps exponential delay deterministically', async () => {",
      "  const { computeCappedBackoffMs } = await import(new URL('../src/backoff.mjs', import.meta.url));",
      '  assert.equal(computeCappedBackoffMs(0, 100, 500), 100);',
      '  assert.equal(computeCappedBackoffMs(4, 100, 500), 500);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Breakers Demo']);
  git(['config', 'user.email', 'breakers-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed circuit-breakers and budget demo fixture']);

  return { root, repoRoot, dshHome };
}

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  let tokenSeq = 0;
  let goalSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-breakers-${++goalSeq}`, objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: async (opts) => ({ id: opts.goalId, status: opts.action }),
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    llm: {
      listModels: async () => [
        { id: 'claude-sonnet-4-5', family: 'claude' },
        { id: 'gpt-5-codex', family: 'openai' },
      ],
    },
    subagents: {
      startActivation: async () => ({ id: 'sub-worker-1' }),
      cancel: async () => {},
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

function runCli(args, cwd, dshHome) {
  const proc = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode CI Pipeline, Circuit Breakers & Budget Governance Demo ===');
  ensureBuiltBundles();
  sandbox = createTempSandbox();
  const { repoRoot, dshHome } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;

  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  const sessionId = 'sess-breakers-demo';
  const agent = {
    id: 'lead-breakers',
    sessionId,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
    model: 'claude-sonnet-4-5',
  };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Loaded bundles : packages/dsh-host/lib/index.js (${hostMod.name}) + packages/cli/lib/bin.js`);

  let wfCounter = 0;

  // =========================================================================
  // Stage 1: Debt-Ceiling & Overdue upgrade_due Gate
  // =========================================================================
  stage(1, 'Debt-Ceiling & Overdue upgrade_due Gate');

  const s1Start = await host.runCommand(
    'berry',
    'ultracode "Enforce debt-bigfile maxFileLoc=25 gate on src/bigfile.mjs" --budget 10 --hours 2',
    execCtx,
  );
  assert.ok(s1Start.includes('Started T3 run'), `Unexpected Stage 1 start: ${s1Start}`);
  const store = state.stores.get(repoRoot);
  assert.ok(store, 'Expected external SQLite store');
  assert.equal(store.dbPath.startsWith(repoRoot), false);
  const run1Id = store.getActiveRun(repoRoot).runId;

  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-runcipipel453-reader-${i}`, toolName: 'read', payload: { callId: `pf-runcipipel453-read-${i}` } });
    }
    return {
      id: `wf-s1-preflight-${++wfCounter}`,
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM repo with src/bigfile.mjs batch totals helper and tests/bigfile.test.mjs.',
        candidateRequirements: [
          { id: 'REQ-BIGFILE', kind: 'REQ', statement: 'Implement computeBatchTotals in src/bigfile.mjs within 25 LOC ceiling', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Test runner', decision: 'node --test', evidence: 'tests/bigfile.test.mjs:1' }],
        blockingQuestions: [],
      }),
    };
  });
  await reviewT3Fixture(host, execCtx);

  const s1Lock = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-BIGFILE', kind: 'REQ', statement: 'Implement computeBatchTotals in src/bigfile.mjs' }],
        units: [
          {
            unitId: 'u-bigfile',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement and size-check src/bigfile.mjs',
            reqIds: ['REQ-BIGFILE'],
            allowedWriteGlobs: ['src/bigfile.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-bigfile',
            reqIds: ['REQ-BIGFILE'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/bigfile.test.mjs'],
            lockedTestPaths: ['tests/bigfile.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(s1Lock.ok, true);
  assert.equal(s1Lock.state, 'EXECUTING');

  // Record debt-bigfile with maxFileLoc=25 and a future dueAt (requiring human /berry retire-debt authorization)
  store.upsertLedgerNote(repoRoot, {
    noteId: 'debt-bigfile',
    kind: 'debt',
    scopePath: 'src/bigfile.mjs',
    title: 'Keep src/bigfile.mjs within 25 LOC ceiling',
    summary: 'Refactor src/bigfile.mjs if it exceeds 25 physical lines before closeout',
    ceiling: 'max 25 LOC',
    dueAt: Date.now() + 86_400_000,
    maxFileLoc: 25,
    upgradePlan: 'Extract concise arithmetic and collapse src/bigfile.mjs to <= 25 lines',
    status: 'active',
  });
  const debtLookup = parseJson(await host.callTool('berry_recall', { action: 'search', query: 'bigfile' }, execCtx));
  assert.equal(debtLookup.ok, true);
  assert.ok(debtLookup.notes.some((n) => n.noteId === 'debt-bigfile' && n.maxFileLoc === 25));

  // Write 35-line src/bigfile.mjs (> 25 LOC ceiling), verify oracle passes, attest final_100pct
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-bigfile' }, execCtx)).ok, true);
  const oversized35 = buildOversizedBigfile35Lines();
  assert.equal(countLines(oversized35), 35);
  assert.equal((await writeViaTool(host, repoRoot, 'src/bigfile.mjs', oversized35, execCtx)).isError, false);

  const s1Submit1 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-bigfile', changedPaths: ['src/bigfile.mjs'] }, execCtx),
  );
  assert.equal(s1Submit1.ok, true);
  assert.equal(s1Submit1.state, 'VERIFYING');

  const wireBigfileFinalAssess = () => {
    host.setWorkflowHandler(async () => {
      const n = ++wfCounter;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-s1-req-${n}`, toolName: 'read', payload: { callId: `s1-read-${n}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-s1-ev-${n}`, toolName: 'grep', payload: { callId: `s1-grep-${n}` } });
      return {
        id: `wf-s1-final-${n}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [{ reqId: 'REQ-BIGFILE', status: 'VERIFIED_100', evidenceRef: 'src/bigfile.mjs:2', evidenceSymbol: 'computeBatchTotals', gap: '' }],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
  };
  wireBigfileFinalAssess();
  const s1Assess1 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(s1Assess1.ok, true);
  assert.equal(s1Assess1.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  // Attempt berry_step(close) while src/bigfile.mjs is 35 lines -> BLOCKED (GUARD_BLOCKED / upgrade_due)
  const blockedClose = parseJson(
    await host.callTool('berry_step', { action: 'close', finalSummary: 'Attempt premature close above debt ceiling' }, execCtx),
  );
  assert.equal(blockedClose.ok, false);
  assert.equal(blockedClose.code, 'GUARD_BLOCKED');
  const upgradedDebt = store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === 'debt-bigfile');
  assert.equal(upgradedDebt?.status, 'upgrade_due');

  // Attempt retire_debt while still 35 > 25 LOC -> BLOCKED by maxFileLoc guard
  const blockedRetireLoc = parseJson(
    await host.callTool('berry_recall', { action: 'retire_debt', noteId: 'debt-bigfile' }, execCtx),
  );
  assert.equal(blockedRetireLoc.ok, false);
  assert.equal(blockedRetireLoc.code, 'GUARD_BLOCKED');
  assert.ok(String(blockedRetireLoc.detail).includes('35 > 25'));
  console.log(
    `Debt breach    : debt-bigfile (maxFileLoc=25, actual=35) -> status=${upgradedDebt.status} | close=${blockedClose.code} | retire=${blockedRetireLoc.code}`,
  );

  // Pause -> resume to EXECUTING, refactor src/bigfile.mjs to 15 lines, re-verify & re-attest
  assert.ok((await host.runCommand('berry', 'pause', execCtx)).includes('VERIFYING -> PAUSED'));
  assert.ok((await host.runCommand('berry', 'resume', execCtx)).includes('PAUSED -> EXECUTING'));
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-bigfile' }, execCtx)).ok, true);

  const refactored15 = buildRefactoredBigfile15Lines();
  assert.equal(countLines(refactored15), 15);
  assert.equal((await writeViaTool(host, repoRoot, 'src/bigfile.mjs', refactored15, execCtx)).isError, false);

  const s1Submit2 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-bigfile', changedPaths: ['src/bigfile.mjs'] }, execCtx),
  );
  assert.equal(s1Submit2.ok, true);
  assert.equal(s1Submit2.state, 'VERIFYING');

  wireBigfileFinalAssess();
  const s1Assess2 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(s1Assess2.ok, true);
  assert.equal(s1Assess2.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  // Model self-retire without /berry retire-debt token is still blocked; human command authorizes retirement
  const unauthRetire = parseJson(await host.callTool('berry_recall', { action: 'retire_debt', noteId: 'debt-bigfile' }, execCtx));
  assert.equal(unauthRetire.ok, false);
  assert.equal(unauthRetire.code, 'GUARD_BLOCKED');
  assert.ok(String(unauthRetire.detail).includes('/berry retire-debt debt-bigfile'));

  const retireCmd = await host.runCommand('berry', 'retire-debt debt-bigfile', execCtx);
  assert.ok(retireCmd.includes('Human debt-retire token issued for debt-bigfile'));

  const retireRes = parseJson(await host.callTool('berry_recall', { action: 'retire_debt', noteId: 'debt-bigfile' }, execCtx));
  assert.equal(retireRes.ok, true);
  assert.equal(retireRes.status, 'retired');
  assert.equal(store.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === 'debt-bigfile')?.status, 'retired');

  // Unblocked berry_step(close) completes cleanly
  const s1Close = parseJson(
    await host.callTool('berry_step', { action: 'close', finalSummary: 'Refactored src/bigfile.mjs to 15 LOC and retired debt-bigfile.' }, execCtx),
  );
  assert.equal(s1Close.ok, true);
  assert.equal(s1Close.state, 'IDLE');
  assert.equal(s1Close.outcome, 'completed');
  console.log(
    `Debt retired   : refactored=15 LOC (<=25) | /berry retire-debt debt-bigfile -> status=retired | close=${s1Close.state} / ${s1Close.outcome} (${run1Id})`,
  );

  // =========================================================================
  // Stage 2: Dollar & Wall-Clock Budget Circuit Breakers (BUDGET_EXCEEDED / HOURS_EXCEEDED)
  // =========================================================================
  stage(2, 'Dollar & Wall-Clock Budget Circuit Breakers (BUDGET_EXCEEDED / HOURS_EXCEEDED)');

  // 2a. Dollar budget circuit breaker: --budget 0.05 --hours 2 -> 4-bucket usage $0.03 + $0.03 = $0.06 > $0.05
  const s2aStart = await host.runCommand(
    'berry',
    'ultracode "Verify dollar budget circuit breaker" --budget 0.05 --hours 2',
    execCtx,
  );
  assert.ok(s2aStart.includes('Started T3 run') && s2aStart.includes('budget=$0.05') && s2aStart.includes('hours=2h'));
  const run2a = store.getActiveRun(repoRoot);
  assert.equal(run2a.maxBudgetUsd, 0.05);
  assert.equal(run2a.maxHours, 2);

  // First 4-bucket usage event ($0.03 < $0.05; reasoningTokens intentionally ignored by 4-bucket meter)
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId,
    usage: { uncachedInput: 1000, output: 200, cacheRead: 300, cacheWrite: 100, reasoningTokens: 999 },
    payload: { messageId: 'budget-msg-1', costUsd: 0.03 },
  });
  const mid2a = store.runInShortTx((tx) => tx.getRun(run2a.runId));
  assert.equal(mid2a.spentTokens, 1600);
  assert.ok(Math.abs(mid2a.spentUsd - 0.03) < 1e-9);
  assert.equal(mid2a.state, 'SCOPING');

  // Second 4-bucket usage event pushes cumulative spend to $0.06 > $0.05 -> auto-pauses with BUDGET_EXCEEDED
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId,
    usage: { uncachedInput: 900, output: 250, cacheRead: 200, cacheWrite: 50 },
    payload: { messageId: 'budget-msg-2', costUsd: 0.03 },
  });
  const paused2a = store.runInShortTx((tx) => tx.getRun(run2a.runId));
  assert.equal(paused2a.state, 'PAUSED');
  assert.equal(paused2a.spentTokens, 3000);
  assert.ok(Math.abs(paused2a.spentUsd - 0.06) < 1e-9);
  assert.equal(state.pauseReasons.get(run2a.runId), 'BUDGET_EXCEEDED');

  const budgetPauseEv = store
    .listEvents(run2a.runId)
    .filter((e) => e.kind === 'transition')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(budgetPauseEv.to, 'PAUSED');
  assert.equal(budgetPauseEv.reason, 'BUDGET_EXCEEDED');
  assert.ok(budgetPauseEv.spentUsd >= 0.05);

  const resume2a = await host.runCommand('berry', 'resume', execCtx);
  // W103：预算在 SCOPING 阶段触发暂停时，resume 只能回到 SCOPING（不得跳过 plan_locked 守卫）。
  assert.ok(resume2a.includes('PAUSED -> SCOPING'), `Unexpected resume2a: ${resume2a}`);
  assert.equal(store.runInShortTx((tx) => tx.getRun(run2a.runId)).state, 'SCOPING');
  assert.equal(state.pauseReasons.has(run2a.runId), false);
  console.log(
    `Dollar breaker : spend=$${paused2a.spentUsd.toFixed(2)} > $${run2a.maxBudgetUsd.toFixed(2)} (tokens=${paused2a.spentTokens}, 4-bucket) -> PAUSED (BUDGET_EXCEEDED) -> /berry resume (SCOPING)`,
  );

  // Cleanly close 2a before proving 2b wall-clock breaker
  assert.ok((await host.runCommand('berry', 'pause', execCtx)).includes('SCOPING -> PAUSED'));
  assert.ok((await host.runCommand('berry', 'abort', execCtx)).includes('PAUSED -> IDLE (aborted)'));

  // 2b. Wall-clock HOURS_EXCEEDED breaker: generous $50 budget + tiny 0.00001h (36ms) wall-clock cap
  const s2bStart = await host.runCommand(
    'berry',
    'ultracode "Verify wall-clock hours circuit breaker" --budget 50 --hours 0.00001',
    execCtx,
  );
  assert.ok(s2bStart.includes('Started T3 run'));
  const run2b = store.getActiveRun(repoRoot);
  assert.equal(run2b.maxBudgetUsd, 50);
  assert.equal(run2b.maxHours, 0.00001);

  await sleep(60);
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId,
    usage: { uncachedInput: 80, output: 20, cacheRead: 10, cacheWrite: 0 },
    payload: { messageId: 'hours-msg-1', costUsd: 0.001 },
  });
  const paused2b = store.runInShortTx((tx) => tx.getRun(run2b.runId));
  assert.equal(paused2b.state, 'PAUSED');
  assert.ok(paused2b.spentUsd < paused2b.maxBudgetUsd, 'Dollar budget must NOT have been exceeded');
  assert.equal(state.pauseReasons.get(run2b.runId), 'BUDGET_EXCEEDED');

  const hoursPauseEv = store
    .listEvents(run2b.runId)
    .filter((e) => e.kind === 'transition')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(hoursPauseEv.to, 'PAUSED');
  assert.equal(hoursPauseEv.reason, 'BUDGET_EXCEEDED');
  assert.ok(hoursPauseEv.elapsedHours >= run2b.maxHours, `Expected elapsedHours >= ${run2b.maxHours}, got ${hoursPauseEv.elapsedHours}`);

  const resume2b = await host.runCommand('berry', 'resume', execCtx);
  assert.ok(resume2b.includes('PAUSED -> SCOPING'), `Unexpected resume2b: ${resume2b}`);
  assert.equal(store.runInShortTx((tx) => tx.getRun(run2b.runId)).state, 'SCOPING');
  assert.equal(state.pauseReasons.has(run2b.runId), false);
  console.log(
    `Hours breaker  : HOURS_EXCEEDED (elapsed=${hoursPauseEv.elapsedHours.toFixed(6)}h >= ${run2b.maxHours}h, spend=$${paused2b.spentUsd.toFixed(3)} < $50) -> PAUSED (BUDGET_EXCEEDED) -> /berry resume (SCOPING)`,
  );

  // Cleanly abort 2b run before Stage 3
  assert.ok((await host.runCommand('berry', 'pause', execCtx)).includes('SCOPING -> PAUSED'));
  assert.ok((await host.runCommand('berry', 'abort', execCtx)).includes('PAUSED -> IDLE (aborted)'));

  // =========================================================================
  // Stage 3: Duplicate-Gap Remediation Breaker (REMEDIATION_LIMIT_REACHED) -> Human /berry amend Rescue
  // =========================================================================
  stage(3, 'Duplicate-Gap Remediation Breaker (REMEDIATION_LIMIT_REACHED) -> Human /berry amend Rescue');

  const s3Start = await host.runCommand(
    'berry',
    'ultracode "Deliver deterministic backoff circuit-breaker module" --budget 15 --hours 2',
    execCtx,
  );
  assert.ok(s3Start.includes('Started T3 run'));
  const run3Id = store.getActiveRun(repoRoot).runId;

  host.setWorkflowHandler(async () => {
    for (let i = 1; i <= 3; i += 1) {
      host.emit('session/event', { type: 'tool/executed', agentId: `pf-runcipipel740-reader-${i}`, toolName: 'read', payload: { callId: `pf-runcipipel740-read-${i}` } });
    }
    return {
      id: `wf-s3-preflight-${++wfCounter}`,
      agentsStarted: 4,
      result: Promise.resolve({
        codebaseSummary: 'ESM repo with src/backoff.mjs exponential backoff and legacy jitter helper.',
        candidateRequirements: [
          { id: 'REQ-CB-1', kind: 'REQ', statement: 'Compute deterministic exponential backoff in src/backoff.mjs', source: 'objective' },
          { id: 'REQ-CB-2', kind: 'REQ', statement: 'Legacy jitter window helper in src/backoff.mjs', source: 'objective' },
        ],
        blockingQuestions: [fixtureDecision('Q-CB-1', 'Retry determinism', 'Should exponential backoff remain deterministic?', 'Keep backoff deterministic without randomness', 'Add randomness to the backoff schedule')],
      }),
    };
  });
  const { clarificationReqId } = await reviewT3Fixture(host, execCtx, { 'Q-CB-1': 'accept' });

  const s3Lock1 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-CB-1', kind: 'REQ', statement: 'Compute deterministic exponential backoff in src/backoff.mjs' },
          { reqId: 'REQ-CB-2', kind: 'REQ', statement: 'Legacy jitter window helper in src/backoff.mjs' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Backoff baseline slice',
            reqIds: ['REQ-CB-1', 'REQ-CB-2', clarificationReqId],
          },
          {
            unitId: 'u-cb-1',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Verify baseline exponential backoff',
            reqIds: ['REQ-CB-1', 'REQ-CB-2', clarificationReqId],
            allowedWriteGlobs: ['src/backoff.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-cb-1',
            reqIds: ['REQ-CB-1', clarificationReqId],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/backoff.test.mjs'],
            lockedTestPaths: ['tests/backoff.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-cb-legacy',
            reqIds: ['REQ-CB-2'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/backoff-legacy.test.mjs'],
            lockedTestPaths: ['tests/backoff-legacy.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(s3Lock1.ok, true);
  assert.equal(s3Lock1.state, 'EXECUTING');

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-cb-1' }, execCtx)).ok, true);
  const s3Sub1 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-cb-1', changedPaths: ['src/backoff.mjs'] }, execCtx),
  );
  assert.equal(s3Sub1.ok, true);
  assert.equal(s3Sub1.state, 'VERIFYING');

  // Wire recurring identical gap in REQ-CB-2 so Round 1 -> REMEDIATION_REQUIRED and Round 2 -> duplicate gapSignature REMEDIATION_LIMIT_REACHED
  const wireDuplicateGapAssess = () => {
    host.setWorkflowHandler(async () => {
      const n = ++wfCounter;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-dup-1-${n}`, toolName: 'read', payload: { callId: `dup-r-${n}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-dup-2-${n}`, toolName: 'grep', payload: { callId: `dup-g-${n}` } });
      return {
        id: `wf-s3-dup-${n}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REMEDIATION_REQUIRED',
          requirementAudit: [
            { reqId: 'REQ-CB-1', status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:1', evidenceSymbol: 'computeBackoffMs', gap: '' },
            { reqId: 'REQ-CB-2', status: 'PARTIAL', evidenceRef: 'src/backoff.mjs:5', gap: 'Legacy jitter conflicts with deterministic cap requirement' },
            { reqId: clarificationReqId, status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:2', evidenceSymbol: 'computeBackoffMs', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [{ title: 'Resolve legacy jitter conflict', reqIds: ['REQ-CB-2'] }],
        }),
      };
    });
  };

  wireDuplicateGapAssess();
  const rem1 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(rem1.ok, true);
  assert.equal(rem1.verdict, 'REMEDIATION_REQUIRED');
  assert.equal(rem1.paused, false);
  const remUnit = store.runInShortTx((tx) => tx.listUnits(run3Id)).find((u) => u.unitId.startsWith('rem-'));
  assert.ok(remUnit, 'Expected Round 1 to persist a rem-* remediation unit');

  // Round 2 repeats the identical gapSignature -> breaker trips on round 2 (< max 3)
  wireDuplicateGapAssess();
  const rem2 = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'manual' }, execCtx));
  assert.equal(rem2.ok, true);
  assert.equal(rem2.verdict, 'PAUSE_FOR_HUMAN');
  assert.equal(rem2.paused, true);
  assert.equal(rem2.pauseReason, 'REMEDIATION_LIMIT_REACHED');
  assert.equal(store.runInShortTx((tx) => tx.getRun(run3Id)).state, 'PAUSED');
  assert.equal(state.pauseReasons.get(run3Id), 'REMEDIATION_LIMIT_REACHED');
  const dupEv = store
    .listEvents(run3Id)
    .filter((e) => e.kind === 'assessment')
    .map((e) => JSON.parse(e.payloadJson))
    .find((p) => p.duplicateGap === true);
  assert.ok(dupEv, 'Expected duplicateGap assessment event in SQLite events');
  assert.equal(dupEv.duplicateGap, true);
  assert.equal(dupEv.remediationRounds, 2);
  console.log(
    `Dup-gap breaker: round=${dupEv.remediationRounds}/3 | duplicateGap=${dupEv.duplicateGap} | gapSig=${String(dupEv.gapSignature).slice(0, 14)}... -> PAUSED (${rem2.pauseReason})`,
  );

  // Human rescue: /berry amend + /berry resume replan -> berry_plan(amend) triggers advisory SCOPING A3 without re-tripping breaker
  const amendCmd = await host.runCommand(
    'berry',
    'amend Supersede REQ-CB-2 legacy jitter with deterministic AMD-CB-2 capped backoff',
    execCtx,
  );
  assert.ok(amendCmd.includes('Human amend token issued'));

  const replanReply = await host.runCommand('berry', 'resume replan', execCtx);
  assert.ok(replanReply.includes('PAUSED -> SCOPING'), `Unexpected replan reply: ${replanReply}`);
  assert.equal(store.runInShortTx((tx) => tx.getRun(run3Id)).state, 'SCOPING');

  // Wire escalated A3 workflow returning REMEDIATION_REQUIRED (newly added AMD-CB-2 not yet implemented)
  host.setWorkflowHandler(async () => {
    const n = ++wfCounter;
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-a3-1-${n}`, toolName: 'read', payload: { callId: `a3-r-${n}` } });
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-a3-2-${n}`, toolName: 'grep', payload: { callId: `a3-g-${n}` } });
    return {
      id: `wf-s3-a3-advisory-${n}`,
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REMEDIATION_REQUIRED',
        requirementAudit: [
          { reqId: 'REQ-CB-1', status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:1', evidenceSymbol: 'computeBackoffMs', gap: '' },
          { reqId: 'AMD-CB-2', status: 'MISSING', evidenceRef: '', gap: 'AMD-CB-2 capped backoff not yet planned/implemented' },
          { reqId: clarificationReqId, status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:2', evidenceSymbol: 'computeBackoffMs', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [{ title: 'Should remain advisory in SCOPING', reqIds: ['AMD-CB-2'] }],
      }),
    };
  });

  const amendRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Deliver deterministic exponential backoff and capped delay (AMD-CB-2)',
        supersededReqIds: ['REQ-CB-2'],
        addedReqs: [
          { reqId: 'AMD-CB-2', kind: 'AMD', statement: 'Implement deterministic computeCappedBackoffMs in src/backoff.mjs' },
        ],
        impactedUnitIds: ['S-1', 'u-cb-1', remUnit.unitId],
      },
      execCtx,
    ),
  );
  assert.equal(amendRes.ok, true);
  assert.equal(amendRes.state, 'SCOPING');
  assert.equal(amendRes.objectiveRevision, 2);
  assert.equal(amendRes.a3Verdict, 'REMEDIATION_REQUIRED');
  assert.deepEqual(amendRes.retiredOracleIds, ['orc-cb-legacy']);

  const afterAmendRun = store.runInShortTx((tx) => tx.getRun(run3Id));
  assert.equal(afterAmendRun.state, 'SCOPING');
  assert.equal(afterAmendRun.remediationRounds, 0);
  const a3Ev = store
    .listEvents(run3Id)
    .filter((e) => e.kind === 'assessment')
    .map((e) => JSON.parse(e.payloadJson))
    .find((p) => p.checkpoint === 'amendment' && p.advisory === true);
  assert.ok(a3Ev, 'Expected advisory SCOPING A3 amendment event in SQLite events');
  assert.equal(a3Ev.checkpoint, 'amendment');
  assert.equal(a3Ev.advisory, true);
  assert.equal(a3Ev.paused, false);
  console.log(
    `Human rescue   : /berry amend + /berry resume replan -> rev=${amendRes.objectiveRevision} | A3=${amendRes.a3Verdict} (advisory=${a3Ev.advisory}, paused=${a3Ev.paused}, rounds=${afterAmendRun.remediationRounds})`,
  );

  // Lock rev-2 plan -> implement AMD-CB-2 -> verify -> P1-P4 final_100pct -> close (IDLE / completed)
  await reviewAmendedT3Fixture(host, execCtx, {
    id: 'wf-s3-revised-preflight',
    summary: 'Capped backoff remains deterministic under the existing backoff oracle.',
    evidence: 'tests/backoff.test.mjs',
  });
  const s3Lock2 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [],
        units: [
          {
            unitId: 'u-cb-2',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement deterministic capped backoff (AMD-CB-2)',
            reqIds: ['REQ-CB-1', 'AMD-CB-2', clarificationReqId],
            allowedWriteGlobs: ['src/backoff.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-cb-2',
            reqIds: ['AMD-CB-2'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'tests/backoff-cap.test.mjs'],
            lockedTestPaths: ['tests/backoff-cap.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(s3Lock2.ok, true);
  assert.equal(s3Lock2.state, 'EXECUTING');

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-cb-2' }, execCtx)).ok, true);
  const cappedBackoffCode = [
    'export function computeBackoffMs(attempt, baseMs = 100) {',
    '  return baseMs * 2 ** Math.max(0, attempt);',
    '}',
    '',
    'export function computeCappedBackoffMs(attempt, baseMs = 100, maxDelayMs = 1000) {',
    '  return Math.min(maxDelayMs, computeBackoffMs(attempt, baseMs));',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'src/backoff.mjs', cappedBackoffCode, execCtx)).isError, false);

  const s3Sub2 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-cb-2', changedPaths: ['src/backoff.mjs'] }, execCtx),
  );
  assert.equal(s3Sub2.ok, true);
  assert.equal(s3Sub2.unitStatus, 'done');
  assert.equal(s3Sub2.state, 'VERIFYING');
  assert.equal(s3Sub2.receipts.length, 2);
  assert.ok(s3Sub2.receipts.every((r) => r.ok === true));

  host.setWorkflowHandler(async () => {
    const n = ++wfCounter;
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-s3-f1-${n}`, toolName: 'read', payload: { callId: `s3-f1-${n}` } });
    host.emit('session/event', { type: 'tool/executed', agentId: `aud-s3-f2-${n}`, toolName: 'grep', payload: { callId: `s3-f2-${n}` } });
    return {
      id: `wf-s3-final-${n}`,
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-CB-1', status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:1', evidenceSymbol: 'computeBackoffMs', gap: '' },
          { reqId: 'AMD-CB-2', status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:5', evidenceSymbol: 'computeCappedBackoffMs', gap: '' },
          { reqId: clarificationReqId, status: 'VERIFIED_100', evidenceRef: 'src/backoff.mjs:2', evidenceSymbol: 'computeBackoffMs', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const s3Final = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(s3Final.ok, true);
  assert.equal(s3Final.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(state, run3Id, s3Final.workflowId), true);

  const s3Close = parseJson(
    await host.callTool('berry_step', { action: 'close', finalSummary: 'Rescued rev-2 deterministic capped backoff and verified 100%.' }, execCtx),
  );
  assert.equal(s3Close.ok, true);
  assert.equal(s3Close.state, 'IDLE');
  assert.equal(s3Close.outcome, 'completed');
  assert.equal(store.assertIntegritySentinel().ok, true);
  console.log(
    `Rev-2 closeout : oracles=${s3Sub2.receipts.length}/2 proven | P1-P4=${s3Final.verdict} (attested=true) | state=${s3Close.state} / ${s3Close.outcome}`,
  );

  // =========================================================================
  // Stage 4: Built CLI Production Gate (check + status + debt + export --curia + selftest)
  // =========================================================================
  stage(4, 'Built CLI Production Gate (check + status + debt + export --curia + selftest)');

  // 1/5: check
  const cliCheck = runCli(['check'], repoRoot, dshHome);
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  // Derived row: `exit=` from the spawned process, the verdict headline printed by the CLI, and
  // the analyzers that really ran (see examples/lib/cli-check-output.mjs).
  console.log(
    `CLI 1/5 check  : exit=${cliCheck.status} — ${cliCheck.stdout.split('\n')[0]} | ${summarizeAnalyzers(cliCheck.stdout)}`,
  );

  // 2/5: status
  const cliStatus = runCli(['status'], repoRoot, dshHome);
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('IDLE') && cliStatus.stdout.includes('sentinel=PINNED@open'));
  console.log(`CLI 2/5 status : exit=0 | ${cliStatus.stdout.trim()}`);

  // 3/5: debt
  const cliDebt = runCli(['debt'], repoRoot, dshHome);
  assert.equal(cliDebt.status, 0, `CLI debt failed:\n${cliDebt.stdout}\n${cliDebt.stderr}`);
  assert.ok(cliDebt.stdout.includes('No active debt ledger'));
  console.log(`CLI 3/5 debt   : exit=0 | ${cliDebt.stdout.trim()}`);

  // 4/5: export --json --curia + real check-docs.mjs --strict
  const cliExport = runCli(['export', '--json', '--curia'], repoRoot, dshHome);
  assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exported = JSON.parse(cliExport.stdout);
  assert.equal(exported.eventChainValid, true);
  assert.ok(exported.jsonPath && existsSync(exported.jsonPath) && !exported.jsonPath.startsWith(repoRoot));
  assert.ok(exported.curiaReportPath && existsSync(exported.curiaReportPath));
  assert.ok(exported.curiaNotePath && existsSync(exported.curiaNotePath));
  const flightData = JSON.parse(readFileSync(exported.jsonPath, 'utf8'));
  assert.equal(flightData.run.runId, run3Id);
  assert.equal(flightData.run.state, 'IDLE');
  assert.equal(flightData.run.outcome, 'completed');
  assert.equal(flightData.eventChain.valid, true);

  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const curiaStrict = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(curiaStrict.status, 0, `check-docs --strict failed:\n${curiaStrict.stdout}\n${curiaStrict.stderr}`);
  assert.ok(curiaStrict.stdout.includes('告警 0 条'));
  assert.equal(curiaStrict.stderr.trim(), '');
  console.log(
    `CLI 4/5 export : exit=0 | eventChainValid=${exported.eventChainValid} | check-docs --strict: ${curiaStrict.stdout.trim().replace(/\n/g, ' | ')}`,
  );

  // 5/5: selftest
  const cliSelftest = runCli(['selftest'], repoRoot, dshHome);
  assert.equal(cliSelftest.status, 0, `CLI selftest failed:\n${cliSelftest.stdout}\n${cliSelftest.stderr}`);
  // The leg counts come from the CLI's own report (`BerryCode selftest: PASS (p/t)`), so the demo
  // never carries a second copy of the suite size; the row echoes the reported first line verbatim.
  assert.match(cliSelftest.stdout.split('\n')[0], /^BerryCode selftest: PASS \((\d+)\/(\d+)\) in [\d.]+ms$/);
  console.log(`CLI 5/5 self   : exit=${cliSelftest.status} — ${cliSelftest.stdout.split('\n')[0]}`);

  // Zero in-repo .dsh state pollution
  assert.equal(existsSync(join(repoRoot, '.dsh')), false);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | debtGate=verified | budgetBreaker=verified | remRescue=verified | cliGate=5/5 | zero repo pollution | proves=debt gates, budget breakers, and remediation work together`,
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
