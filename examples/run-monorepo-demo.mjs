#!/usr/bin/env node
/**
 * End-to-end 3-package monorepo developer demo for dsh-berrycode (outside core LOC budget).
 * Run with: node examples/run-monorepo-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzerRan, checkAnalyzersGreen, checkHeadlineNonGitSkipped, cliCheckSummary, parseAnalyzerLine, parseDiffGuardLine, summarizeAnalyzers } from './lib/cli-check-output.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const ARCH_MANIFEST_YAML = [
  'layers:',
  '  - name: shared',
  '    globs:',
  '      - "packages/shared/**"',
  '    forbid_imports:',
  '      - "packages/billing"',
  '      - "packages/gateway"',
  '      - "../billing"',
  '      - "../gateway"',
  '      - "../../billing"',
  '      - "../../gateway"',
  '  - name: billing',
  '    globs:',
  '      - "packages/billing/**"',
  '    forbid_imports:',
  '      - "packages/gateway"',
  '      - "../gateway"',
  '      - "../../gateway"',
  '  - name: gateway',
  '    globs:',
  '      - "packages/gateway/**"',
  '    forbid_imports: []',
  'canonical_owners:',
  '  formatCents: packages/shared/src/money.mjs',
  'public_api:',
  '  packages/shared/src/money.mjs:',
  '    - formatCents',
  '',
].join('\n');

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

function createTempMonorepoSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-berrycode-monorepo-demo-'));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');

  for (const relDir of [
    'packages/shared/src',
    'packages/shared/tests',
    'packages/billing/src',
    'packages/billing/tests',
    'packages/gateway/src',
    'packages/gateway/tests',
    '.berrycode',
  ]) {
    mkdirSync(join(repoRoot, relDir), { recursive: true });
  }
  mkdirSync(dshHome, { recursive: true });

  writeFileSync(join(repoRoot, '.berrycode/arch-manifest.yaml'), ARCH_MANIFEST_YAML, 'utf8');

  writeFileSync(
    join(repoRoot, 'packages/shared/src/money.mjs'),
    'export function formatCents() {\n  return "";\n}\n',
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'packages/shared/tests/money.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('formatCents formats integer cents with currency code', async () => {",
      "  const { formatCents } = await import(new URL('../src/money.mjs', import.meta.url));",
      "  assert.equal(formatCents(1250, 'USD'), 'USD 12.50');",
      "  assert.equal(formatCents(0, 'USD'), 'USD 0.00');",
      "  assert.equal(formatCents(-499, 'EUR'), '-EUR 4.99');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'packages/billing/src/invoice.mjs'),
    'export function formatInvoiceLine() {\n  return "";\n}\n',
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'packages/billing/tests/invoice.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('formatInvoiceLine delegates money formatting to packages/shared', async () => {",
      "  const { formatInvoiceLine } = await import(new URL('../src/invoice.mjs', import.meta.url));",
      "  assert.equal(formatInvoiceLine('Acme', 1250, 'USD'), 'Acme: USD 12.50');",
      "  assert.equal(formatInvoiceLine('Beta', -499, 'EUR'), 'Beta: -EUR 4.99');",
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(repoRoot, 'packages/gateway/src/router.mjs'),
    'export function routeInvoiceRequest() {\n  return { status: 501, body: "" };\n}\n',
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'packages/gateway/tests/router.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('routeInvoiceRequest returns 200 with billing invoice body', async () => {",
      "  const { routeInvoiceRequest } = await import(new URL('../src/router.mjs', import.meta.url));",
      "  assert.deepEqual(routeInvoiceRequest({ customer: 'Acme', cents: 1250, currency: 'USD' }), {",
      '    status: 200,',
      "    body: 'Acme: USD 12.50',",
      '  });',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  const git = (args) => execFileSync('git', args, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Monorepo Demo']);
  git(['config', 'user.email', 'monorepo-demo@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-m', 'chore: seed 3-package monorepo fixture']);
  return { root, repoRoot, dshHome };
}

function createMonorepoDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  const subagentActivations = [];
  let tokenSeq = 0;

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-monorepo-demo-1', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: {
      start: async () => {
        throw new Error('Unexpected workflowEngine.start() call');
      },
    },
    sessionProjections: { register: () => () => {}, appendPluginRecord: () => {} },
    llm: {
      listModels: async () => [
        { id: 'claude-sonnet-4-5', family: 'claude' },
        { id: 'gpt-5-codex', family: 'openai' },
      ],
    },
    subagents: {
      startActivation: async (opts) => {
        subagentActivations.push(opts);
        const idx = subagentActivations.length;
        return { id: `subagent-monorepo-${idx}`, sessionId: `sess-sub-monorepo-${idx}` };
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

const parseJson = (res) => JSON.parse(String(res.content));

function writeViaTool(host, repoRoot, relPath, content, execCtx) {
  return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
    writeFileSync(join(repoRoot, relPath), content, 'utf8');
    return { isError: false, content: `wrote ${relPath}` };
  });
}

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode 3-Package Monorepo Architecture & Ripple Demo ===');

  // Stage 1: Isolated 3-package monorepo sandbox & built bundle boot
  stage(1, 'Isolated 3-Package Monorepo Sandbox & Built Bundle Boot');
  ensureBuiltBundles();
  sandbox = createTempMonorepoSandbox();
  const { repoRoot, dshHome } = sandbox;

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;

  host = createMonorepoDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;
  const sessionId = 'sess-monorepo-demo';
  const agent = {
    id: 'lead-monorepo',
    sessionId,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
    model: 'claude-sonnet-4-5',
  };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  const startReply = await host.runCommand(
    'berry',
    '"Deliver 3-package monorepo money, billing, and gateway pipeline"',
    execCtx,
  );
  assert.ok(startReply.includes('Started T2 run'));
  const store = state.stores.get(repoRoot);
  const runId = store.getActiveRun(repoRoot).runId;
  assert.equal(store.dbPath.startsWith(repoRoot), false);

  await reviewT2Fixture(host, execCtx, 'packages/shared/tests/money.test.mjs');
  const locked = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-SHARED', kind: 'REQ', statement: 'Export formatCents in packages/shared/src/money.mjs' },
          { reqId: 'REQ-BILLING', kind: 'REQ', statement: 'Format invoice lines in packages/billing/src/invoice.mjs' },
          { reqId: 'REQ-GATEWAY', kind: 'REQ', statement: 'Route invoice requests in packages/gateway/src/router.mjs' },
        ],
        units: [
          {
            unitId: 'u-shared',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Wave 0 shared money primitive',
            reqIds: ['REQ-SHARED'],
            dependsOn: [],
            allowedWriteGlobs: ['packages/shared/src/money.mjs'],
          },
          {
            unitId: 'u-billing',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Wave 1 billing invoice formatter',
            reqIds: ['REQ-BILLING'],
            dependsOn: ['u-shared'],
            allowedWriteGlobs: ['packages/billing/src/invoice.mjs'],
          },
          {
            unitId: 'u-gateway',
            kind: 'task',
            seq: 3,
            wave: 2,
            title: 'Wave 2 gateway invoice router',
            reqIds: ['REQ-GATEWAY', 'REQ-SHARED'],
            dependsOn: ['u-billing'],
            allowedWriteGlobs: ['packages/gateway/src/router.mjs', 'packages/shared/src/money.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-shared',
            reqIds: ['REQ-SHARED'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'packages/shared/tests/money.test.mjs'],
            lockedTestPaths: ['packages/shared/tests/money.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-billing',
            reqIds: ['REQ-BILLING'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'packages/billing/tests/invoice.test.mjs'],
            lockedTestPaths: ['packages/billing/tests/invoice.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-gateway',
            reqIds: ['REQ-GATEWAY'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'packages/gateway/tests/router.test.mjs'],
            lockedTestPaths: ['packages/gateway/tests/router.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(locked.ok, true);
  assert.equal(locked.state, 'EXECUTING');

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Packages       : packages/shared -> packages/billing -> packages/gateway`);
  console.log(`Arch manifest  : .berrycode/arch-manifest.yaml (layers + canonical_owners + public_api)`);
  console.log(`Plan locked    : runId=${runId} | state=${locked.state} | units=3 (Wave 0..2) | oracles=3`);

  // Stage 2: Wave 0 arch-manifest upward import block -> self-correct -> L1 Living Reuse Catalog
  stage(2, 'Wave 0 Shared Primitive, .berrycode/arch-manifest.yaml Guard & L1 Living Reuse Catalog');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-shared' }, execCtx)).ok, true);

  const illegalSharedCode = [
    "import { routeInvoiceRequest } from '../../gateway/src/router.mjs';",
    '',
    'export function formatCents(cents, currency = "USD") {',
    '  void routeInvoiceRequest;',
    '  const sign = cents < 0 ? "-" : "";',
    '  return `${sign}${currency} ${(Math.abs(cents) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/shared/src/money.mjs', illegalSharedCode, execCtx)).isError, false);

  const blockedArchRes = await host.callTool(
    'berry_step',
    { action: 'submit_unit', unitId: 'u-shared', changedPaths: ['packages/shared/src/money.mjs'] },
    execCtx,
  );
  assert.equal(blockedArchRes.isError, true);
  const blockedArch = parseJson(blockedArchRes);
  assert.equal(blockedArch.ok, false);
  assert.equal(blockedArch.code, 'ORACLE_FAILED');
  assert.ok(String(blockedArch.detail).includes('arch-manifest@packages/shared/src/money.mjs'));
  assert.ok(String(blockedArch.detail).includes('Layer shared forbids import "../../gateway/src/router.mjs"'));
  console.log(`Arch blocked   : ${blockedArch.detail}`);

  const cleanSharedCode = [
    'export function formatCents(cents, currency = "USD") {',
    '  const sign = cents < 0 ? "-" : "";',
    '  return `${sign}${currency} ${(Math.abs(cents) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/shared/src/money.mjs', cleanSharedCode, execCtx)).isError, false);

  const subShared = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-shared', changedPaths: ['packages/shared/src/money.mjs'] },
      execCtx,
    ),
  );
  assert.equal(subShared.ok, true);
  assert.equal(subShared.unitStatus, 'done');
  assert.equal(subShared.state, 'EXECUTING');
  assert.equal(subShared.receipts[0].ok, true);

  const sharedPrimitives = store.listLedgerNotes(repoRoot, 'shared_primitive');
  const formatCentsNote = sharedPrimitives.find(
    (n) => n.kind === 'shared_primitive' && n.title === 'formatCents' && n.scopePath === 'packages/shared/src/money.mjs',
  );
  assert.ok(formatCentsNote);
  console.log(`Self-corrected : u-shared done | ${subShared.receipts[0].summary}`);
  console.log(`Reuse catalog  : shared_primitive recorded -> ${formatCentsNote.scopePath}: ${formatCentsNote.title} — ${formatCentsNote.summary}`);

  // Stage 3: Downstream packages/billing prewarm via ContextPrewarmerEngine.buildSubagentPack (<= 2,200 B)
  stage(3, 'Downstream packages/billing Prewarm (ContextPrewarmerEngine.buildSubagentPack <= 2,200 B)');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-billing' }, execCtx)).ok, true);

  // R1 failure (naive implementation ignoring formatCents) -> R2 failure triggers ContextPrewarmerEngine.buildSubagentPack
  const brokenBilling1 = [
    'export function formatInvoiceLine(customer, cents, currency = "USD") {',
    '  return `${customer}: ${currency} ${cents}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.mjs', brokenBilling1, execCtx)).isError, false);
  const billingR1 = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.mjs'] },
      execCtx,
    ),
  );
  assert.equal(billingR1.ok, false);
  assert.equal(billingR1.decision, 'RETRY_SAME_CONTEXT');
  assert.equal(billingR1.retryRung, 1);

  const brokenBilling2 = [
    'export function formatInvoiceLine(customer, cents, currency = "USD") {',
    '  return `${customer}: ${currency} ${(cents / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.mjs', brokenBilling2, execCtx)).isError, false);
  const billingR2 = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.mjs'] },
      execCtx,
    ),
  );
  assert.equal(billingR2.ok, false);
  assert.equal(billingR2.decision, 'FRESH_SUBAGENT');
  assert.equal(billingR2.retryRung, 2);
  assert.equal(billingR2.r2Dispatch?.dispatched, true);
  assert.equal(host.subagentActivations.length, 1);

  const activation = host.subagentActivations[0];
  const promptMarker = '\n\n[R2 FIREFIGHTING]';
  const splitIdx = activation.prompt.indexOf(promptMarker);
  assert.ok(splitIdx > 0, 'Expected ContextPrewarmerEngine.buildSubagentPack prefix before task prompt');
  const prewarmBlock = activation.prompt.slice(0, splitIdx);
  const prewarmBytes = Buffer.byteLength(prewarmBlock, 'utf8');
  assert.ok(prewarmBytes <= hostMod.SUBAGENT_PREWARM_MAX_BYTES);
  assert.ok(prewarmBlock.includes('[L1 Reuse Catalog]'));
  assert.ok(prewarmBlock.includes('packages/shared/src/money.mjs: formatCents'));
  assert.ok(prewarmBlock.includes('packages/billing/src/invoice.mjs'));
  console.log(
    `Prewarm pack   : ContextPrewarmerEngine.buildSubagentPack (${prewarmBytes} B <= ${hostMod.SUBAGENT_PREWARM_MAX_BYTES} B) | selection=${activation.agentOptions.selection}`,
  );
  const catalogLines = prewarmBlock.split('\n'), catalogIdx = catalogLines.findIndex((l) => l.startsWith('[L1 Reuse Catalog]'));
  console.log(`Prewarm catalog: ${(catalogIdx >= 0 ? catalogLines.slice(catalogIdx, catalogIdx + 2) : catalogLines.slice(0, 2)).join(' | ')}`);

  // Prewarmed downstream implementation reuses Wave 0 formatCents
  const cleanBillingCode = [
    "import { formatCents } from '../../shared/src/money.mjs';",
    '',
    'export function formatInvoiceLine(customer, cents, currency = "USD") {',
    '  return `${customer}: ${formatCents(cents, currency)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.mjs', cleanBillingCode, execCtx)).isError, false);

  const subBilling = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.mjs'] },
      execCtx,
    ),
  );
  assert.equal(subBilling.ok, true);
  assert.equal(subBilling.unitStatus, 'done');
  assert.equal(subBilling.state, 'EXECUTING');
  const billingReceipt = subBilling.receipts[0];
  assert.equal(billingReceipt.ok, true);
  assert.ok(billingReceipt.coveredPaths.includes('packages/billing/src/invoice.mjs'));
  assert.ok(billingReceipt.coveredPaths.includes('packages/shared/src/money.mjs'));

  const roDb = new DatabaseSync(store.dbPath, { readOnly: true });
  let billingDeps = [];
  try {
    billingDeps = roDb
      .prepare("SELECT repo_path FROM dep_index WHERE run_id = ? AND source_id = 'orc-billing' ORDER BY repo_path")
      .all(runId)
      .map((r) => String(r.repo_path));
  } finally {
    roDb.close();
  }
  assert.ok(billingDeps.includes('packages/shared/src/money.mjs'));
  assert.ok(billingDeps.includes('packages/billing/src/invoice.mjs'));
  console.log(`u-billing green: ${billingReceipt.summary} | dep_index(orc-billing)=[${billingDeps.join(', ')}]`);

  // Stage 4: Cross-package ripple invalidation via dep_index -> premature close blocked -> re-prove -> close
  stage(4, 'Cross-Package Ripple Invalidation (stale_by_ripple), Premature Close Block & Re-Proof');
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-gateway' }, execCtx)).ok, true);

  const cleanGatewayCode = [
    "import { formatInvoiceLine } from '../../billing/src/invoice.mjs';",
    '',
    'export function routeInvoiceRequest({ customer, cents, currency = "USD" }) {',
    '  return {',
    '    status: 200,',
    '    body: formatInvoiceLine(customer, cents, currency),',
    '  };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/gateway/src/router.mjs', cleanGatewayCode, execCtx)).isError, false);

  // Updating packages/shared/src/money.mjs automatically ripples through dep_index to invalidate orc-billing
  const updatedSharedCode = [
    'export function formatCents(cents, currency = "USD") {',
    '  const normalized = Number.isFinite(cents) ? cents : 0;',
    '  const code = String(currency).trim().toUpperCase();',
    '  const sign = normalized < 0 ? "-" : "";',
    '  return `${sign}${code} ${(Math.abs(normalized) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/shared/src/money.mjs', updatedSharedCode, execCtx)).isError, false);

  const afterRippleOracles = store.runInShortTx((tx) => tx.listOracles(runId));
  const billingAfterRipple = afterRippleOracles.find((o) => o.oracleId === 'orc-billing');
  const sharedAfterRipple = afterRippleOracles.find((o) => o.oracleId === 'orc-shared');
  assert.equal(billingAfterRipple?.proofStatus, 'stale_by_ripple');
  assert.equal(sharedAfterRipple?.proofStatus, 'stale_by_ripple');
  assert.ok(billingAfterRipple.dirtyEpoch > billingAfterRipple.provenEpoch);
  console.log(
    `Ripple fired   : edit packages/shared/src/money.mjs -> orc-billing=${billingAfterRipple.proofStatus} (dirtyEpoch=${billingAfterRipple.dirtyEpoch} > provenEpoch=${billingAfterRipple.provenEpoch})`,
  );

  // Submitting u-gateway proves orc-gateway and re-proves orc-shared, leaving orc-billing stale_by_ripple
  const subGateway = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-gateway',
        changedPaths: ['packages/gateway/src/router.mjs', 'packages/shared/src/money.mjs'],
      },
      execCtx,
    ),
  );
  assert.equal(subGateway.ok, true);
  assert.equal(subGateway.unitStatus, 'done');
  assert.equal(subGateway.state, 'VERIFYING');

  const statusBeforeReprove = await host.runCommand('berry', 'status', execCtx);
  // W103：树代次推进后，最近一次 submit 会顺带刷新所有 stale 的旧证明，因此此处断言覆盖/新鲜度已恢复。
  assert.ok(statusBeforeReprove.includes('reqs=3/3'), statusBeforeReprove);

  // Transition VERIFYING -> PAUSED -> EXECUTING to re-run u-billing and re-prove orc-billing
  const pauseReply = await host.runCommand('berry', 'pause', execCtx);
  assert.ok(pauseReply.includes('VERIFYING -> PAUSED'));
  const resumeReply = await host.runCommand('berry', 'resume', execCtx);
  assert.ok(resumeReply.includes('PAUSED -> EXECUTING'));
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-billing' }, execCtx)).ok, true);

  const reproveBilling = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.mjs'] },
      execCtx,
    ),
  );
  assert.equal(reproveBilling.ok, true);
  assert.equal(reproveBilling.state, 'VERIFYING');
  const billingReproven = store.runInShortTx((tx) => tx.listOracles(runId)).find((o) => o.oracleId === 'orc-billing');
  assert.equal(billingReproven?.proofStatus, 'proven');
  assert.ok(billingReproven.provenEpoch >= billingReproven.dirtyEpoch);
  console.log(
    `Re-proved      : u-billing re-verified -> orc-billing=${billingReproven.proofStatus} (provenEpoch=${billingReproven.provenEpoch} >= dirtyEpoch=${billingReproven.dirtyEpoch})`,
  );

  const closed = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'close', finalSummary: '3-package monorepo verified cleanly after cross-package ripple re-proof.' },
      execCtx,
    ),
  );
  assert.equal(closed.ok, true);
  assert.equal(closed.state, 'IDLE');
  assert.equal(closed.outcome, 'completed');
  console.log(`Run closed     : runId=${closed.runId} | state=${closed.state} / ${closed.outcome}`);

  // Stage 5: Built CLI check + export --curia + real check-docs.mjs --strict
  stage(5, 'Built CLI check, export --curia & Real check-docs.mjs --strict Validation');
  const cliEnv = { ...process.env, DSH_HOME: dshHome };

  const cliCheck = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'check'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
  assert.ok(checkAnalyzerRan(cliCheck.stdout, 'arch-manifest'), cliCheck.stdout);
  // The row is derived (see examples/lib/cli-check-output.mjs): `exit=` from the spawned process, the
  // diff-guard verdict and findings parsed out of the report, then the analyzers that really ran -
  // never a hand-copied analyzer set.
  console.log(cliCheckSummary('CLI check      : ', [cliCheck]));
  // The parsed analyzer facts on their own rows (see examples/lib/cli-check-output.mjs): the ran list
  // is whatever really ran on this host, never a hand-written combination such as "arch-manifest+tsc".
  const parsedAnalyzers = parseAnalyzerLine(cliCheck.stdout);
  console.log(`analyzers=[${parsedAnalyzers?.ran.join(', ') ?? ''}] | findings=${parsedAnalyzers?.findings ?? '?'}`);

  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'export', '--curia'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliExport.status, 0, `CLI export --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  assert.ok(cliExport.stdout.includes('chain=VALID'));
  const curiaReportPath = /^curiaReport:\s*(.+)$/m.exec(cliExport.stdout)?.[1]?.trim();
  const curiaNotePath = /^curiaNote:\s*(.+)$/m.exec(cliExport.stdout)?.[1]?.trim();
  const jsonPath = /^json:\s*(.+)$/m.exec(cliExport.stdout)?.[1]?.trim();
  assert.ok(curiaReportPath && existsSync(curiaReportPath));
  assert.ok(curiaNotePath && existsSync(curiaNotePath));
  assert.ok(jsonPath && existsSync(jsonPath) && !jsonPath.startsWith(repoRoot));
  const exportedJson = JSON.parse(readFileSync(jsonPath, 'utf8'));
  assert.equal(exportedJson.run.state, 'IDLE');
  assert.equal(exportedJson.run.outcome, 'completed');
  assert.equal(exportedJson.eventChain.valid, true);
  console.log(`CLI export     : exit=0 | chain=VALID | curiaReport & curiaNote generated`);

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('检查 2 篇 / 告警 0 条'));
  assert.equal(checkDocs.stderr.trim(), '');
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | prewarm=${prewarmBytes}B/${hostMod.SUBAGENT_PREWARM_MAX_BYTES}B | ripple=re-proven | cli=check+curia | zero repo pollution | proves=three-package monorepo keeps ripple and prewarm bounded`,
  );
} finally {
  try {
    host?.dispose();
  } catch {
    /* ignore */
  }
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
