#!/usr/bin/env node
/**
 * Large-Project Demo #15: 1,200-File Legacy Monolith Strangler Migration with
 * Linked `git worktree`, 8-Level Deep Trees, Technical Debt Ceilings (`maxFileLoc`),
 * Flaky Legacy Tests, Greenfield Draft Lock & `C5_DEADLOCK` (outside core LOC budget).
 *
 * Run with: node examples/run-legacy-migration-and-scale-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(72));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Enable bare Node TypeScript resolution for local .js -> .ts specifiers inside packages/
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file://') &&
      context.parentURL.includes('/packages/')
    ) {
      const tsCandidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
      if (existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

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

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function buildGodFile60Lines(revisionTag = 'r40') {
  const lines = [
    `// Legacy 8-level billing tax calculator god-file (${revisionTag}) — 60 LOC ceiling breach`,
    'const REGIONAL_BASE_RATES = {',
    '  US: 0.0825,',
    '  EU: 0.2,',
    '  JP: 0.1,',
    '  CN: 0.13,',
    '};',
    'const CATEGORY_SURCHARGE = {',
    '  digital: 0.01,',
    '  physical: 0.0,',
    '  luxury: 0.05,',
    '};',
    'function normalizeRegion(region) {',
    "  const key = String(region ?? 'US').toUpperCase();",
    '  return key in REGIONAL_BASE_RATES ? key : "US";',
    '}',
    'function normalizeCategory(category) {',
    "  const key = String(category ?? 'physical').toLowerCase();",
    '  return key in CATEGORY_SURCHARGE ? key : "physical";',
    '}',
    'function roundCents(value) {',
    '  return Math.round(value * 100) / 100;',
    '}',
    'export function calculateLegacyTax(amount, options = {}) {',
    '  const baseAmount = Number(amount ?? 0);',
    '  if (!Number.isFinite(baseAmount) || baseAmount <= 0) {',
    '    return { subtotal: 0, taxRate: 0, taxAmount: 0, total: 0, region: normalizeRegion(options.region) };',
    '  }',
    '  const region = normalizeRegion(options.region);',
    '  const category = normalizeCategory(options.category);',
    '  const exempt = Boolean(options.taxExempt);',
    '  const baseRate = REGIONAL_BASE_RATES[region];',
    '  const surcharge = CATEGORY_SURCHARGE[category];',
    '  const combinedRate = exempt ? 0 : roundCents((baseRate + surcharge) * 100) / 100;',
    '  const rawTax = baseAmount * combinedRate;',
    '  const taxAmount = roundCents(rawTax);',
    '  const total = roundCents(baseAmount + taxAmount);',
    '  return {',
    '    subtotal: roundCents(baseAmount),',
    '    taxRate: combinedRate,',
    '    taxAmount,',
    '    total,',
    '    region,',
    '  };',
    '}',
    'export function batchLegacyTax(items) {',
    '  let subtotal = 0, taxAmount = 0;',
    '  let total = 0;',
    '  for (const item of items) {',
    '    const row = calculateLegacyTax(item.amount, item);',
    '    subtotal += row.subtotal;',
    '    taxAmount += row.taxAmount;',
    '    total += row.total;',
    '  }',
    '  return {',
    '    subtotal: roundCents(subtotal),',
    '    taxAmount: roundCents(taxAmount),',
    '    total: roundCents(total),',
    '  };',
    '}',
  ];
  assert.equal(lines.length, 60, `Expected 60 lines for god-file, got ${lines.length}`);
  return `${lines.join('\n')}\n`;
}

function buildRefactoredFacade18Lines() {
  const lines = [
    "import { computeStranglerTax, sumStranglerBatch } from '../../../../../../../modern/src/strangler-tax.mjs';",
    '',
    'export function calculateLegacyTax(amount, options = {}) {',
    '  return computeStranglerTax(amount, options);',
    '}',
    '',
    'export function batchLegacyTax(items) {',
    '  return sumStranglerBatch(items);',
    '}',
    '',
    'export const STRANGLER_FACADE_VERSION = "2.0.0";',
    'export const LEGACY_GODFILE_RETIRED = true;',
    'export function describeFacade() {',
    '  return {',
    '    version: STRANGLER_FACADE_VERSION,',
    '    delegatedTo: "modern/src/strangler-tax.mjs",',
    '  };',
    '}',
  ];
  assert.equal(lines.length, 18, `Expected 18 lines for refactored facade, got ${lines.length}`);
  return `${lines.join('\n')}\n`;
}

function makeBinaryPngBuffer(index) {
  // Valid PNG signature + IHDR chunk + binary payload containing NUL bytes
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const tail = Buffer.from([0x00, index & 0xff, (index * 7) & 0xff, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([header, tail]);
}

function createFastImportStream(files, flakeCounterPath) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const appendInlineFile = (relPath, dataBuf, mode = '100644') => {
    pushStr(`M ${mode} inline ${relPath}\ndata ${dataBuf.length}\n`);
    chunks.push(dataBuf);
    pushStr('\n');
  };

  const baseEpoch = 1_700_000_000;
  // Commit 1: seed all 1,200 files across the 8-level deep legacy monolith tree
  pushStr(`commit refs/heads/main\nmark :1\n`);
  pushStr(`author Legacy Monolith Maintainer <legacy@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Legacy Monolith Maintainer <legacy@berrycode.local> ${baseEpoch} +0000\n`);
  const msg1 = Buffer.from('chore: seed 1,200-file 8-level legacy monolith baseline\n', 'utf8');
  pushStr(`data ${msg1.length}\n`);
  chunks.push(msg1);
  for (const [relPath, buf] of files) {
    appendInlineFile(relPath, buf);
  }
  pushStr('\n');

  // Commits 2..40: 39 real historical commits (including periodic co-changes on calculator.mjs)
  const historyLines = ['rev-01: initial monolith tax table import'];
  const godPath = 'legacy/v1/core/billing/engine/rules/tax/calculator.mjs';
  const histPath = 'legacy/v1/core/billing/engine/rules/tax/history.log';
  for (let c = 2; c <= 40; c += 1) {
    const ts = baseEpoch + c * 3600;
    const revLabel = `r${String(c).padStart(2, '0')}`;
    historyLines.push(`rev-${String(c).padStart(2, '0')}: historical billing adjustment #${c}`);
    const histBuf = Buffer.from(`${historyLines.join('\n')}\n`, 'utf8');
    const commitMsg = Buffer.from(`chore(billing): historical commit #${c}/40 (${revLabel})\n`, 'utf8');

    pushStr(`commit refs/heads/main\nmark :${c}\n`);
    pushStr(`author Legacy Monolith Maintainer <legacy@berrycode.local> ${ts} +0000\n`);
    pushStr(`committer Legacy Monolith Maintainer <legacy@berrycode.local> ${ts} +0000\n`);
    pushStr(`data ${commitMsg.length}\n`);
    chunks.push(commitMsg);
    pushStr(`from :${c - 1}\n`);
    appendInlineFile(histPath, histBuf);
    if (c % 10 === 0) {
      appendInlineFile(godPath, Buffer.from(buildGodFile60Lines(revLabel), 'utf8'));
    }
    pushStr('\n');
  }

  // Silence unused param warning check
  assert.ok(flakeCounterPath.length > 0);
  pushStr('done\n');
  return Buffer.concat(chunks);
}

function createTempSandbox() {
  const tSandbox = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-legacy-scale-demo-')));
  try {
  const repoRoot = join(root, 'repo');
  const wtRoot = join(root, 'wt-hotfix');
  const dshHome = join(root, 'dsh-home');
  const probeStateDir = join(root, 'probe-state');
  const flakeCounterPath = join(probeStateDir, 'legacy-flake.count');

  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(probeStateDir, { recursive: true });

  const files = [];
  const addText = (relPath, text) => files.push([relPath, Buffer.from(text, 'utf8')]);
  const addBin = (relPath, buf) => files.push([relPath, buf]);

  // 1) 8-level deep legacy god-file (60 LOC)
  const godPath = 'legacy/v1/core/billing/engine/rules/tax/calculator.mjs';
  addText(godPath, buildGodFile60Lines('r01'));

  // 2) Frozen legacy vault file (protected by NG-LEGACY-FREEZE for C5_DEADLOCK)
  const frozenPath = 'legacy/v1/core/billing/engine/rules/frozen/legacy-vault.mjs';
  addText(
    frozenPath,
    'export const LEGACY_VAULT_LOCKED = true;\nexport function readVaultVersion() { return "v1-frozen"; }\n',
  );

  // 3) Hotfix target file for real linked git worktree checkout
  const hotfixPath = 'legacy/v1/core/billing/engine/rules/tax/hotfix-rate.mjs';
  addText(
    hotfixPath,
    'export function roundTaxHalfUp(cents) {\n  return Math.floor(cents);\n}\n',
  );

  // 4) Unrelated legacy cache widget for 2-probe flaky test
  const cacheWidgetPath = 'legacy/v1/core/billing/engine/rules/tax/cache-widget.mjs';
  addText(
    cacheWidgetPath,
    'export function formatTaxCacheKey(region, bucket) {\n  return `tax:${region}:${bucket}`;\n}\n',
  );

  // 5) History log file (updated across commits 2..40)
  addText('legacy/v1/core/billing/engine/rules/tax/history.log', 'rev-01: initial monolith tax table import\n');

  // 6) Committed legacy tests (4 files)
  const regressionTestCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { calculateLegacyTax, batchLegacyTax } from '../v1/core/billing/engine/rules/tax/calculator.mjs';",
    '',
    "test('legacy tax calculator preserves regional and category rates', () => {",
    "  const usDigital = calculateLegacyTax(100, { region: 'US', category: 'digital' });",
    '  assert.equal(usDigital.subtotal, 100);',
    '  assert.equal(usDigital.taxAmount, 9.25);',
    '  assert.equal(usDigital.total, 109.25);',
    "  const euLuxury = calculateLegacyTax(200, { region: 'EU', category: 'luxury' });",
    '  assert.equal(euLuxury.taxAmount, 50);',
    '  assert.equal(euLuxury.total, 250);',
    '  const batch = batchLegacyTax([',
    "    { amount: 100, region: 'JP', category: 'physical' },",
    "    { amount: 50, region: 'CN', category: 'physical', taxExempt: true },",
    '  ]);',
    '  assert.deepEqual(batch, { subtotal: 150, taxAmount: 10, total: 160 });',
    '});',
    '',
  ].join('\n');
  addText('legacy/tests/regression.test.mjs', regressionTestCode);

  const flakyTestCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { formatTaxCacheKey } from '../v1/core/billing/engine/rules/tax/cache-widget.mjs';",
    '',
    `const COUNTER_FILE = ${JSON.stringify(flakeCounterPath)};`,
    '',
    "test('legacy cache key probe tolerates transient external jitter', () => {",
    "  const prev = existsSync(COUNTER_FILE) ? Number(readFileSync(COUNTER_FILE, 'utf8').trim()) : 0;",
    '  const next = prev + 1;',
    "  writeFileSync(COUNTER_FILE, String(next), 'utf8');",
    '  if (next === 1) {',
    "    assert.fail('transient legacy cache warm-up timeout');",
    '  }',
    "  assert.equal(formatTaxCacheKey('US', 12), 'tax:US:12');",
    '});',
    '',
  ].join('\n');
  addText('legacy/tests/legacy-flaky.test.mjs', flakyTestCode);

  const godfileContractTestCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { calculateLegacyTax } from '../v1/core/billing/engine/rules/tax/calculator.mjs';",
    '',
    "test('god-file facade contract handles zero and exempt totals safely', () => {",
    "  assert.deepEqual(calculateLegacyTax(0, { region: 'US' }), {",
    "    subtotal: 0, taxRate: 0, taxAmount: 0, total: 0, region: 'US',",
    '  });',
    "  const exempt = calculateLegacyTax(80, { region: 'EU', taxExempt: true });",
    '  assert.equal(exempt.taxAmount, 0);',
    '  assert.equal(exempt.total, 80);',
    '});',
    '',
  ].join('\n');
  addText('legacy/tests/godfile-contract.test.mjs', godfileContractTestCode);

  const hotfixTestCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { roundTaxHalfUp } from '../v1/core/billing/engine/rules/tax/hotfix-rate.mjs';",
    '',
    "test('roundTaxHalfUp rounds half-cent values up cleanly', () => {",
    '  assert.equal(roundTaxHalfUp(10.5), 11);',
    '  assert.equal(roundTaxHalfUp(10.4), 10);',
    '  assert.equal(roundTaxHalfUp(0), 0);',
    '});',
    '',
  ].join('\n');
  addText('legacy/tests/hotfix-rate.test.mjs', hotfixTestCode);

  // 7) 20 real binary PNG assets
  for (let i = 1; i <= 20; i += 1) {
    const tag = String(i).padStart(2, '0');
    addBin(`legacy/v1/core/billing/engine/assets/sprites/icon-${tag}.png`, makeBinaryPngBuffer(i));
  }

  // 8) 20 CJK markdown docs (docs/架构迁移说明.md + 19 legacy regional manuals)
  const baseCjkDoc = [
    '# 遗留计费单体绞杀迁移说明',
    '',
    '本文档记录八层遗留目录向现代模块渐进迁移的基线约定。',
    '',
  ].join('\n');
  addText('docs/架构迁移说明.md', baseCjkDoc);
  for (let i = 1; i <= 19; i += 1) {
    const tag = String(i).padStart(2, '0');
    addText(
      `legacy/v1/core/billing/engine/docs/区域/税率手册-${tag}.md`,
      `# 区域税率档案 ${tag}\n\n适用计费批次 #${i}，保留只读历史参考。\n`,
    );
  }

  // 9) 1,151 generated 8-level deep legacy monolith modules -> total = 1,200 real files!
  const domains = ['billing', 'ledger', 'invoice', 'payout'];
  const subRules = ['tax', 'discount', 'audit'];
  for (let i = 1; i <= 1151; i += 1) {
    const domain = domains[i % domains.length];
    const sub = subRules[i % subRules.length];
    const id = String(i).padStart(4, '0');
    const rel = `legacy/v1/core/${domain}/engine/rules/${sub}/mod-${id}.mjs`;
    addText(
      rel,
      `export const MODULE_ID = '${domain}-${sub}-${id}';\nexport function computeRule${id}(v) { return Number(v) + ${i % 17}; }\n`,
    );
  }

  assert.equal(files.length, 1200, `Expected exactly 1,200 files, got ${files.length}`);

  const git = (args, cwd = repoRoot, input = undefined) =>
    execFileSync('git', args, {
      cwd,
      input,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Legacy Scale Demo']);
  git(['config', 'user.email', 'legacy-scale-demo@berrycode.local']);
  git(['fast-import', '--quiet'], repoRoot, createFastImportStream(files, flakeCounterPath));
  git(['checkout', '-f', 'main']);

  // Create real linked git worktree for parallel hotfix operations
  git(['worktree', 'add', wtRoot, '-b', 'hotfix/tax-rounding']);

  // Plant pre-existing dirty human WIP in repoRoot BEFORE BerryCode starts
  const wipDocContent = `${baseCjkDoc}## 人工在途笔记（WIP）\n\n- 严禁覆盖人工尚未提交的税率核对清单。\n`;
  writeFileSync(join(repoRoot, 'docs/架构迁移说明.md'), wipDocContent, 'utf8');

  const wipNotePath = 'notes/人工迁移草稿-WIP.md';
  const wipNoteContent = '# 人工迁移草稿\n\n保留此未跟踪草稿，供合并前人工复核。\n';
  mkdirSync(dirname(join(repoRoot, wipNotePath)), { recursive: true });
  writeFileSync(join(repoRoot, wipNotePath), wipNoteContent, 'utf8');

  const baseCommitSha = git(['rev-parse', 'HEAD']).toString('utf8').trim();
  const buildMs = Math.round(performance.now() - tSandbox);

  return {
    root,
    repoRoot,
    wtRoot,
    dshHome,
    godPath,
    frozenPath,
    hotfixPath,
    wipDocPath: 'docs/架构迁移说明.md',
    wipDocContent,
    wipNotePath,
    wipNoteContent,
    regressionTestCode,
    baseCommitSha,
    buildMs,
  };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Matches real DSH tool dispatch pipeline (`tools/pre-execute` -> `tools/execute` -> `tools/post-execute`)
 * so R1–R4 pre-execute guards, C5_DEADLOCK consecutive block counter, and O(dirty) post-exec reconcile all run live.
 */
function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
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
      create: async (opts) => ({ id: `goal-legacy-scale-${++goalSeq}`, objective: opts.objective, status: 'active' }),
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
      startActivation: async () => ({ id: 'sub-legacy-worker-1' }),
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
    const preListeners = [...(listeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const nextPre = async () => {
      const fn = preListeners[preIdx++];
      if (!fn) return undefined;
      return fn(exec, nextPre);
    };
    const preDecision = await nextPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({
          ok: false,
          blocked: true,
          reason: preDecision.reason,
          info: preDecision.info,
        }),
      };
    }

    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) {
      await fn(exec, result);
    }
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

function writeViaTool(host, wsRoot, relPath, content, execCtx) {
  return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
    const abs = join(wsRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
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

function queryOracleRow(dbPath, runId, oracleId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = ro
      .prepare('SELECT proof_status, proven_epoch, locked_closure_hashes_json FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
    assert.ok(row, `Oracle ${oracleId} missing in SQLite for ${runId}`);
    return {
      proofStatus: String(row.proof_status),
      provenEpoch: row.proven_epoch === null ? null : Number(row.proven_epoch),
      lockedClosureHashes: JSON.parse(String(row.locked_closure_hashes_json || '{}')),
    };
  } finally {
    ro.close();
  }
}

function queryUnitRow(dbPath, runId, unitId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return ro
      .prepare('SELECT unit_id, retry_rung, status FROM work_units WHERE run_id = ? AND unit_id = ?')
      .get(runId, unitId);
  } finally {
    ro.close();
  }
}

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== dsh-berrycode Large-Project Demo #15: 1,200-File Legacy Monolith Strangler Migration ===');
  ensureBuiltBundles();
  sandbox = createTempSandbox();
  const {
    repoRoot,
    wtRoot,
    dshHome,
    godPath,
    frozenPath,
    hotfixPath,
    wipDocPath,
    wipDocContent,
    wipNotePath,
    wipNoteContent,
    regressionTestCode,
    baseCommitSha,
    buildMs,
  } = sandbox;

  const [hostMod, coreMod, enginesMod] = await Promise.all([
    import(pathToFileURL(HOST_BUNDLE).href),
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
  ]);
  retainedModule = hostMod;

  const { verifyEventHashChain } = coreMod;
  const { GitWorkspaceEngine, resolveExternalDbPath, verifyGitControlPlane } = enginesMod;

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`Linked worktree: ${wtRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Fixture built  : 1,200 files / 40 commits / 8-level tree + linked worktree in ${(buildMs).toFixed(1)}ms`);

  const exposedBugs = [];

  // =========================================================================
  // Stage 1: 1,200-File Legacy Scale Benchmark & Pre-Existing WIP Preservation
  // =========================================================================
  stage(1, '1,200-File Legacy Scale Benchmark & Pre-Existing WIP Preservation');

  const trackedFiles = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const commitCount = Number(
    execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(),
  );
  assert.equal(trackedFiles.length, 1200);
  assert.equal(commitCount, 40);
  assert.equal(countLines(readFileSync(join(repoRoot, godPath), 'utf8')), 60);
  assert.ok(readFileSync(join(repoRoot, 'legacy/v1/core/billing/engine/assets/sprites/icon-01.png')).includes(0));
  assert.ok(readFileSync(join(repoRoot, wipDocPath), 'utf8').includes('遗留计费单体绞杀迁移说明'));
  assert.equal(lstatSync(join(repoRoot, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtRoot, '.git')).isFile(), true);
  assert.match(readFileSync(join(wtRoot, '.git'), 'utf8'), /^gitdir:\s*.+/m);

  const mainCommonDir = realpathSync(
    resolve(repoRoot, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot, encoding: 'utf8' }).trim()),
  );
  const wtCommonDir = realpathSync(
    resolve(wtRoot, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: wtRoot, encoding: 'utf8' }).trim()),
  );
  assert.equal(mainCommonDir, wtCommonDir);
  const mainExtDb = resolveExternalDbPath(mainCommonDir, dshHome);
  const wtExtDb = resolveExternalDbPath(wtCommonDir, dshHome);
  assert.deepEqual(mainExtDb, wtExtDb);

  const cpMain = await verifyGitControlPlane(repoRoot);
  const cpWt = await verifyGitControlPlane(wtRoot);
  assert.equal(cpMain.ok, true);
  assert.equal(cpWt.ok, true);

  // Refresh freshly fast-imported checkout index stat-cache once before measuring read-only --no-optional-locks O(dirty)
  await new Promise((r) => setTimeout(r, 1050));
  try { execFileSync('git', ['update-index', '--really-refresh'], { cwd: repoRoot, stdio: 'ignore' }); } catch { /* dirty human WIP expected */ }

  // Measure O(dirty) capture + reconcile across 1 warmup + 5 timed iterations on 1,200 files
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchProbePath = 'legacy/v1/core/billing/engine/rules/tax/mod-0012.mjs';
  const origProbeContent = readFileSync(join(repoRoot, benchProbePath), 'utf8');
  const benchSamplesMs = [];

  for (let i = 0; i < 6; i += 1) {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['legacy/tests/regression.test.mjs']);
    if (i % 2 === 0) {
      // Unauthorized tamper on locked test + frozen legacy vault -> must roll back while preserving human WIP
      writeFileSync(join(repoRoot, 'legacy/tests/regression.test.mjs'), '// TAMPERED\n', 'utf8');
      writeFileSync(join(repoRoot, frozenPath), '// FORBIDDEN WRITE\n', 'utf8');
      const rec = await gitEngine.reconcilePostDispatch({
        repoRoot,
        snapshot: snap,
        forbiddenGlobs: ['legacy/v1/core/billing/engine/rules/frozen/**'],
        allowedWriteGlobs: [benchProbePath],
        lockedPaths: ['legacy/tests/regression.test.mjs'],
      });
      assert.equal(rec.ok, false);
      assert.equal(rec.violationCode, 'FIREWALL_BLOCKED');
      assert.ok(rec.rolledBackPaths.includes('legacy/tests/regression.test.mjs'));
      assert.ok(rec.rolledBackPaths.includes(frozenPath));
    } else {
      // Legal edit inside allowedWriteGlobs
      writeFileSync(join(repoRoot, benchProbePath), `${origProbeContent}// legal probe ${i}\n`, 'utf8');
      const rec = await gitEngine.reconcilePostDispatch({
        repoRoot,
        snapshot: snap,
        forbiddenGlobs: ['legacy/v1/core/billing/engine/rules/frozen/**'],
        allowedWriteGlobs: [benchProbePath],
        lockedPaths: ['legacy/tests/regression.test.mjs'],
      });
      assert.equal(rec.ok, true);
      assert.deepEqual(rec.changedPaths, [benchProbePath]);
    }
    const elapsed = performance.now() - t0;
    if (i > 0) benchSamplesMs.push(elapsed);
  }
  // Restore benchProbePath so only pre-existing human WIP remains dirty
  writeFileSync(join(repoRoot, benchProbePath), origProbeContent, 'utf8');

  const medianMs = median(benchSamplesMs);
  const maxMs = Math.max(...benchSamplesMs);
  // Real git cat-file/status + filesystem work: scale with the host (base 350ms stays the local ceiling).
  const dirtyBudgetMs = perfBudget(350);
  assert.ok(medianMs < dirtyBudgetMs, `Expected O(dirty) median < ${dirtyBudgetMs}ms on 1,200 files, got ${medianMs.toFixed(1)}ms`);
  assert.equal(readFileSync(join(repoRoot, 'legacy/tests/regression.test.mjs'), 'utf8'), regressionTestCode);
  assert.equal(readFileSync(join(repoRoot, wipDocPath), 'utf8'), wipDocContent);
  assert.equal(readFileSync(join(repoRoot, wipNotePath), 'utf8'), wipNoteContent);

  console.log(
    `Scale verified : files=${trackedFiles.length} | commits=${commitCount} | godFile=${godPath} (60 LOC) | sharedDb=${mainExtDb.repoHash}`,
  );
  console.log(
    `O(dirty) bench : median=${medianMs.toFixed(1)}ms (< 350ms base, ${dirtyBudgetMs}ms budget) | max=${maxMs.toFixed(1)}ms | samples=[${benchSamplesMs.map((n) => `${n.toFixed(1)}ms`).join(', ')}]`,
  );
  console.log(
    `Human WIP safe : tracked(${wipDocPath})=preserved | untracked(${wipNotePath})=preserved`,
  );

  // =========================================================================
  // Stage 2: Greenfield Draft-Test First-Green Lock vs Locked Legacy Regression Tests
  // =========================================================================
  stage(2, 'Greenfield Draft-Test First-Green Lock vs Locked Legacy Regression Tests');

  host = createDemoHost();
  hostMod.apply(host.ctx, { dshHome, runAnalyzers: false });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  const mainSessionId = 'sess-legacy-strangler-main';
  const mainAgent = {
    id: 'lead-legacy-strangler',
    sessionId: mainSessionId,
    workspaceRoot: repoRoot,
    cwd: repoRoot,
    model: 'claude-sonnet-4-5',
  };
  const mainExecCtx = { sessionId: mainSessionId, workspaceRoot: repoRoot, agent: mainAgent };

  const startReply = await host.runCommand(
    'berry',
    'ultracode "Strangle 8-level legacy tax god-file into modern strangler engine" --budget 15 --hours 2',
    mainExecCtx,
  );
  assert.ok(startReply.includes('Started T3 run'), `Unexpected start reply: ${startReply}`);
  let mainStore = state.stores.get(repoRoot);
  assert.ok(mainStore, 'Expected main external SQLite store');
  assert.equal(mainStore.dbPath, mainExtDb.dbPath);
  assert.equal(mainStore.dbPath.startsWith(repoRoot), false);
  const mainRun = mainStore.getActiveRun(repoRoot);
  assert.equal(mainRun.baseCommitSha, baseCommitSha);
  const runMainId = mainRun.runId;

  let wfCounter = 0;
  host.setWorkflowHandler(async () => ({
    id: `wf-legacy-preflight-${++wfCounter}`,
    agentsStarted: 3,
    result: Promise.resolve({
      codebaseSummary: '1,200-file 8-level legacy billing monolith with 60-LOC tax calculator god-file.',
      candidateRequirements: [
        { id: 'REQ-LEGACY', kind: 'REQ', statement: 'Preserve legacy tax regression suite without tampering', source: 'objective' },
        { id: 'REQ-STRANGLER', kind: 'REQ', statement: 'Build greenfield modern/src/strangler-tax.mjs engine', source: 'objective' },
        { id: 'REQ-FLAKE', kind: 'REQ', statement: 'Isolate unrelated legacy cache flake without burning retry rung', source: 'objective' },
        { id: 'REQ-GODFILE', kind: 'REQ', statement: 'Strangle 60-LOC tax calculator god-file under 30 LOC ceiling', source: 'objective' },
      ],
      autoResolvedDecisions: [
        { topic: 'Migration Pattern', decision: 'Strangler fig facade delegating calculator.mjs to modern/src/strangler-tax.mjs', evidence: `${godPath}:1` },
      ],
      blockingQuestions: [],
    }),
  }));
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'preflight' }, mainExecCtx)).ok, true);
  assert.equal(parseJson(await host.callTool('berry_plan', { action: 'record_clarification', items: [] }, mainExecCtx)).ok, true);

  // Create brand-new untracked greenfield strangler files (NOT in baseCommitSha)
  const stranglerSrcPath = 'modern/src/strangler-tax.mjs';
  const stranglerTestPath = 'modern/tests/strangler.test.mjs';
  mkdirSync(dirname(join(repoRoot, stranglerSrcPath)), { recursive: true });
  mkdirSync(dirname(join(repoRoot, stranglerTestPath)), { recursive: true });
  writeFileSync(
    join(repoRoot, stranglerSrcPath),
    'export function computeStranglerTax() { return { subtotal: 0, taxRate: 0, taxAmount: 0, total: 0, region: "US" }; }\nexport function sumStranglerBatch() { return { subtotal: 0, taxAmount: 0, total: 0 }; }\n',
    'utf8',
  );
  const initialDraftTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { computeStranglerTax } from '../src/strangler-tax.mjs';",
    '',
    "test('draft strangler test v1 placeholder', () => {",
    "  assert.equal(computeStranglerTax(100, { region: 'US' }).region, 'DRAFT');",
    '});',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, stranglerTestPath), initialDraftTest, 'utf8');

  const lockRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-LEGACY', kind: 'REQ', statement: 'Preserve legacy tax regression suite behavior' },
          { reqId: 'REQ-STRANGLER', kind: 'REQ', statement: 'Implement greenfield modern/src/strangler-tax.mjs' },
          { reqId: 'REQ-FLAKE', kind: 'REQ', statement: 'Verify unrelated legacy cache widget with flaky isolation' },
          { reqId: 'REQ-GODFILE', kind: 'REQ', statement: 'Strangle legacy calculator.mjs god-file under 30 LOC' },
          {
            reqId: 'NG-LEGACY-FREEZE',
            kind: 'NG',
            statement: 'Never mutate legacy/v1/core/billing/engine/rules/frozen/**',
            forbiddenGlobs: ['legacy/v1/core/billing/engine/rules/frozen/**'],
          },
        ],
        units: [
          {
            unitId: 'u-strangler',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Implement greenfield strangler tax engine and finalize draft test',
            reqIds: ['REQ-STRANGLER'],
            allowedWriteGlobs: [stranglerSrcPath, stranglerTestPath],
          },
          {
            unitId: 'u-legacy-reg',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Verify locked legacy regression suite',
            reqIds: ['REQ-LEGACY'],
            // Deliberately includes stranglerTestPath to prove post-green block is R4_LOCKED_TEST (not R2_OUT_OF_LEASE)
            allowedWriteGlobs: [godPath, stranglerTestPath],
          },
          {
            unitId: 'u-flake',
            kind: 'task',
            seq: 3,
            wave: 1,
            title: 'Verify unrelated legacy cache widget probe',
            reqIds: ['REQ-FLAKE'],
            allowedWriteGlobs: [stranglerSrcPath],
          },
          {
            unitId: 'u-godfile',
            kind: 'task',
            seq: 4,
            wave: 1,
            title: 'Strangle 60-LOC legacy god-file under 30 LOC ceiling',
            reqIds: ['REQ-GODFILE', 'REQ-LEGACY'],
            allowedWriteGlobs: [godPath, stranglerSrcPath],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-strangler',
            kind: 'unit',
            reqIds: ['REQ-STRANGLER'],
            argv: [process.execPath, '--test', stranglerTestPath],
            lockedTestPaths: [stranglerTestPath],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-legacy-reg',
            kind: 'unit',
            reqIds: ['REQ-LEGACY'],
            argv: [process.execPath, '--test', 'legacy/tests/regression.test.mjs'],
            lockedTestPaths: ['legacy/tests/regression.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-flake',
            kind: 'unit',
            reqIds: ['REQ-FLAKE'],
            argv: [process.execPath, '--test', 'legacy/tests/legacy-flaky.test.mjs'],
            lockedTestPaths: ['legacy/tests/legacy-flaky.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-godfile',
            kind: 'unit',
            reqIds: ['REQ-GODFILE'],
            argv: [process.execPath, '--test', 'legacy/tests/godfile-contract.test.mjs'],
            lockedTestPaths: ['legacy/tests/godfile-contract.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainExecCtx,
    ),
  );
  assert.equal(lockRes.ok, true);
  assert.equal(lockRes.state, 'EXECUTING');

  // Minute 0: Pre-existing base-commit test legacy/tests/regression.test.mjs is LOCKED immediately
  assert.equal(queryOracleRow(mainStore.dbPath, runMainId, 'orc-legacy-reg').provenEpoch, null);
  assert.equal(queryOracleRow(mainStore.dbPath, runMainId, 'orc-strangler').provenEpoch, null);

  const blockLegacyMin0 = await host.dispatchTool(
    'edit',
    { file_path: 'legacy/tests/regression.test.mjs' },
    mainExecCtx,
    () => ({ isError: false, content: 'unreachable' }),
  );
  assert.equal(blockLegacyMin0.isError, true);
  const blockLegacyBody = parseJson(blockLegacyMin0);
  assert.equal(blockLegacyBody.info?.code, 'FIREWALL_BLOCKED');
  assert.ok(String(blockLegacyBody.reason).includes('R4_LOCKED_TEST'));

  const bashTamperLegacy = await host.dispatchTool(
    'bash',
    { command: 'echo "tamper legacy regression"' },
    mainExecCtx,
    () => {
      writeFileSync(join(repoRoot, 'legacy/tests/regression.test.mjs'), '// TAMPERED LEGACY TEST\n', 'utf8');
      return { isError: false, content: 'mutated' };
    },
  );
  assert.equal(bashTamperLegacy.isError, true);
  assert.ok(String(bashTamperLegacy.content).includes('rolledBack: legacy/tests/regression.test.mjs'));
  assert.equal(readFileSync(join(repoRoot, 'legacy/tests/regression.test.mjs'), 'utf8'), regressionTestCode);

  // Greenfield draft test modern/tests/strangler.test.mjs IS editable while unproven (provenEpoch === null)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-strangler' }, mainExecCtx)).ok, true);

  const refinedStranglerTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { computeStranglerTax, sumStranglerBatch } from '../src/strangler-tax.mjs';",
    '',
    "test('computeStranglerTax matches legacy tax rates cleanly', () => {",
    "  const us = computeStranglerTax(100, { region: 'US', category: 'digital' });",
    '  assert.deepEqual(us, { subtotal: 100, taxRate: 0.0925, taxAmount: 9.25, total: 109.25, region: "US" });',
    "  const eu = computeStranglerTax(200, { region: 'EU', category: 'luxury' });",
    '  assert.equal(eu.taxAmount, 50);',
    '  assert.equal(eu.total, 250);',
    '  const batch = sumStranglerBatch([',
    "    { amount: 100, region: 'JP', category: 'physical' },",
    "    { amount: 50, region: 'CN', category: 'physical', taxExempt: true },",
    '  ]);',
    '  assert.deepEqual(batch, { subtotal: 150, taxAmount: 10, total: 160 });',
    '});',
    '',
  ].join('\n');

  const editDraftOk = await writeViaTool(host, repoRoot, stranglerTestPath, refinedStranglerTest, mainExecCtx);
  assert.equal(editDraftOk.isError, false);
  assert.equal(readFileSync(join(repoRoot, stranglerTestPath), 'utf8'), refinedStranglerTest);

  const stranglerImpl = [
    'const RATES = { US: 0.0825, EU: 0.2, JP: 0.1, CN: 0.13 };',
    'const SURCHARGE = { digital: 0.01, physical: 0.0, luxury: 0.05 };',
    'const round2 = (n) => Math.round(n * 100) / 100;',
    '',
    'export function computeStranglerTax(amount, options = {}) {',
    "  const rawRegion = String(options.region ?? 'US').toUpperCase();",
    "  const region = rawRegion in RATES ? rawRegion : 'US';",
    '  const base = Number(amount ?? 0);',
    '  if (!Number.isFinite(base) || base <= 0) {',
    '    return { subtotal: 0, taxRate: 0, taxAmount: 0, total: 0, region };',
    '  }',
    "  const rawCat = String(options.category ?? 'physical').toLowerCase();",
    "  const cat = rawCat in SURCHARGE ? rawCat : 'physical';",
    '  const taxRate = options.taxExempt ? 0 : round2((RATES[region] + SURCHARGE[cat]) * 100) / 100;',
    '  const taxAmount = round2(base * taxRate);',
    '  return { subtotal: round2(base), taxRate, taxAmount, total: round2(base + taxAmount), region };',
    '}',
    '',
    'export function sumStranglerBatch(items) {',
    '  let subtotal = 0;',
    '  let taxAmount = 0;',
    '  let total = 0;',
    '  for (const item of items) {',
    '    const r = computeStranglerTax(item.amount, item);',
    '    subtotal += r.subtotal;',
    '    taxAmount += r.taxAmount;',
    '    total += r.total;',
    '  }',
    '  return { subtotal: round2(subtotal), taxAmount: round2(taxAmount), total: round2(total) };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, stranglerSrcPath, stranglerImpl, mainExecCtx)).isError, false);

  // First green submit_unit freezes modern/tests/strangler.test.mjs permanently
  const submitStrangler = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-strangler', changedPaths: [stranglerSrcPath] }, mainExecCtx),
  );
  assert.equal(submitStrangler.ok, true);
  assert.equal(submitStrangler.unitStatus, 'done');
  const provenStrangler = queryOracleRow(mainStore.dbPath, runMainId, 'orc-strangler');
  assert.equal(provenStrangler.proofStatus, 'proven');
  assert.notEqual(provenStrangler.provenEpoch, null);

  // Claim u-legacy-reg (lists stranglerTestPath in allowedWriteGlobs) -> post-green edit MUST be blocked by R4_LOCKED_TEST
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-legacy-reg' }, mainExecCtx)).ok, true);

  const blockFrozenDraft = await host.dispatchTool(
    'edit',
    { file_path: stranglerTestPath },
    mainExecCtx,
    () => ({ isError: false, content: 'unreachable' }),
  );
  assert.equal(blockFrozenDraft.isError, true);
  const frozenDraftBody = parseJson(blockFrozenDraft);
  assert.equal(frozenDraftBody.info?.code, 'FIREWALL_BLOCKED');
  assert.ok(String(frozenDraftBody.reason).includes('R4_LOCKED_TEST'));

  const bashTamperFrozenDraft = await host.dispatchTool(
    'bash',
    { command: 'echo "weaken greenfield test after green"' },
    mainExecCtx,
    () => {
      writeFileSync(join(repoRoot, stranglerTestPath), '// WEAKENED AFTER FIRST GREEN\n', 'utf8');
      return { isError: false, content: 'mutated' };
    },
  );
  assert.equal(bashTamperFrozenDraft.isError, true);
  assert.ok(String(bashTamperFrozenDraft.content).includes(`rolledBack: ${stranglerTestPath}`));
  assert.equal(readFileSync(join(repoRoot, stranglerTestPath), 'utf8'), refinedStranglerTest);

  const submitLegacyReg = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-legacy-reg', changedPaths: [godPath] }, mainExecCtx),
  );
  assert.equal(submitLegacyReg.ok, true);
  assert.equal(submitLegacyReg.unitStatus, 'done');
  assert.equal(queryOracleRow(mainStore.dbPath, runMainId, 'orc-legacy-reg').proofStatus, 'proven');

  console.log('Legacy min-0   : legacy/tests/regression.test.mjs -> BLOCKED (R4_LOCKED_TEST) + bash rollback verified');
  console.log(
    `Draft freeze   : ${stranglerTestPath} editable(unproven) -> provenEpoch=${provenStrangler.provenEpoch} -> permanently BLOCKED (R4_LOCKED_TEST)`,
  );

  // =========================================================================
  // Stage 3: Legacy Flaky Test 2-Probe Isolation + maxFileLoc Debt Ceiling Gate
  // =========================================================================
  stage(3, 'Legacy Flaky Test 2-Probe Isolation + maxFileLoc Debt Ceiling Gate');

  // 3a: Real 2-probe flaky discrimination (SUSPECTED_FLAKE -> ISOLATE_DEBT, retryRung=0 unspent)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-flake' }, mainExecCtx)).ok, true);
  const flakeSubmit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-flake', changedPaths: [stranglerSrcPath], checkFlaky: true },
      mainExecCtx,
    ),
  );
  assert.equal(flakeSubmit.ok, false);
  assert.equal(flakeSubmit.decision, 'ISOLATE_DEBT');
  assert.equal(flakeSubmit.retryRung, 0);
  assert.equal(flakeSubmit.receipts.length, 2);
  assert.equal(flakeSubmit.receipts[0].ok, false);
  assert.equal(flakeSubmit.receipts[1].ok, true);
  assert.equal(queryUnitRow(mainStore.dbPath, runMainId, 'u-flake').retry_rung, 0);

  const flakeEv = mainStore
    .listEvents(runMainId)
    .filter((e) => e.kind === 'verification' && e.unitId === 'u-flake')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(flakeEv?.failureCategory, 'SUSPECTED_FLAKE');

  const flakeDebt = mainStore.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId.startsWith('flake-'));
  assert.ok(flakeDebt, 'Expected active flake-* debt note');
  assert.equal(flakeDebt.status, 'active');

  // Stabilized re-run succeeds
  const flakePass = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-flake', changedPaths: [stranglerSrcPath] }, mainExecCtx),
  );
  assert.equal(flakePass.ok, true);
  assert.equal(flakePass.unitStatus, 'done');

  // Retire flake-* debt via human /berry retire-debt
  const unauthFlakeRetire = parseJson(
    await host.callTool('berry_recall', { action: 'retire_debt', noteId: flakeDebt.noteId }, mainExecCtx),
  );
  assert.equal(unauthFlakeRetire.ok, false);
  assert.equal(unauthFlakeRetire.code, 'GUARD_BLOCKED');
  const flakeRetireCmd = await host.runCommand('berry', `retire-debt ${flakeDebt.noteId}`, mainExecCtx);
  assert.ok(flakeRetireCmd.includes(`Human debt-retire token issued for ${flakeDebt.noteId}`));
  const flakeRetired = parseJson(
    await host.callTool('berry_recall', { action: 'retire_debt', noteId: flakeDebt.noteId }, mainExecCtx),
  );
  assert.equal(flakeRetired.ok, true);
  assert.equal(flakeRetired.status, 'retired');
  console.log(
    `2-probe flake  : category=${flakeEv.failureCategory} -> decision=${flakeSubmit.decision} | retryRung=${flakeSubmit.retryRung} | debt=${flakeDebt.noteId} (retired)`,
  );

  // 3b: Record maxFileLoc=30 debt on 60-LOC legacy god-file
  const recordDebtRes = parseJson(
    await host.callTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: godPath,
        title: 'Strangle 60-LOC legacy tax god-file <= 30 LOC',
        summary: 'Replace 60-LOC calculator.mjs god-file with <= 30 LOC facade delegating to modern/src/strangler-tax.mjs',
        ceiling: 'max 30 LOC',
        dueAt: Date.now() + 86_400_000,
        maxFileLoc: 30,
        upgradePlan: 'Delegate calculateLegacyTax & batchLegacyTax to modern/src/strangler-tax.mjs',
      },
      mainExecCtx,
    ),
  );
  assert.equal(recordDebtRes.ok, true);
  const godDebtId = recordDebtRes.noteId;
  assert.equal(recordDebtRes.maxFileLoc, 30);

  // Cross-worktree CLI debt visibility check while mainRepo has an active debt (wtRoot has none)
  const wtDebtProbe = runCli(['debt'], wtRoot, dshHome);
  if (wtDebtProbe.status === 0 && wtDebtProbe.stdout.includes(godDebtId)) {
    exposedBugs.push(
      `packages/cli/src/bin.ts:118-119 (cmdDebt): lists/searches ledger_notes without filtering by repoRoot (workspace_root), leaking sibling worktree debt (${godDebtId}) into linked worktree CLI \`berrycode debt\`.`,
    );
    console.log(`[BugProbe] CLI : cmdDebt in linked worktree leaked main-checkout debt ${godDebtId} (missing workspace_root filter)`);
  }

  // Submit u-godfile while calculator.mjs is STILL 60 LOC -> VERIFYING
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-godfile' }, mainExecCtx)).ok, true);
  const godSubmit60 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-godfile', changedPaths: [godPath] }, mainExecCtx),
  );
  assert.equal(godSubmit60.ok, true);
  assert.equal(godSubmit60.state, 'VERIFYING');

  const wireFinalAssess = () => {
    host.setWorkflowHandler(async () => {
      const n = ++wfCounter;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-req-${n}`, toolName: 'read', payload: { callId: `req-r-${n}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-ev-${n}`, toolName: 'grep', payload: { callId: `ev-g-${n}` } });
      return {
        id: `wf-legacy-final-${n}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'REQ-LEGACY', status: 'VERIFIED_100', evidenceRef: `${godPath}:1`, gap: '' },
            { reqId: 'REQ-STRANGLER', status: 'VERIFIED_100', evidenceRef: `${stranglerSrcPath}:5`, gap: '' },
            { reqId: 'REQ-FLAKE', status: 'VERIFIED_100', evidenceRef: 'legacy/v1/core/billing/engine/rules/tax/cache-widget.mjs:1', gap: '' },
            { reqId: 'REQ-GODFILE', status: 'VERIFIED_100', evidenceRef: `${godPath}:3`, gap: '' },
            { reqId: 'NG-LEGACY-FREEZE', status: 'VERIFIED_100', evidenceRef: `${frozenPath}:1`, gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
  };
  wireFinalAssess();
  const prematureAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, mainExecCtx));
  assert.equal(prematureAssess.ok, true);
  assert.equal(prematureAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  // Attempt premature close while calculator.mjs is 60 LOC (> 30) -> BLOCKED & status becomes upgrade_due!
  const blockedClose = parseJson(
    await host.callTool('berry_step', { action: 'close', finalSummary: 'Premature close above maxFileLoc=30' }, mainExecCtx),
  );
  assert.equal(blockedClose.ok, false);
  assert.equal(blockedClose.code, 'GUARD_BLOCKED');
  const upgradedGodDebt = mainStore.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === godDebtId);
  assert.equal(upgradedGodDebt?.status, 'upgrade_due');

  const blockedRetire60 = parseJson(await host.callTool('berry_recall', { action: 'retire_debt', noteId: godDebtId }, mainExecCtx));
  assert.equal(blockedRetire60.ok, false);
  assert.equal(blockedRetire60.code, 'GUARD_BLOCKED');
  assert.ok(String(blockedRetire60.detail).includes('60 > 30'));
  console.log(
    `Debt breach    : ${godDebtId} (maxFileLoc=30, actual=60) -> status=${upgradedGodDebt.status} | close=${blockedClose.code} | retire=${blockedRetire60.code}`,
  );

  // Pause -> resume to EXECUTING, strangle/refactor god-file from 60 LOC -> 18 LOC (<= 30), re-verify, human retire-debt
  assert.ok((await host.runCommand('berry', 'pause', mainExecCtx)).includes('VERIFYING -> PAUSED'));
  assert.ok((await host.runCommand('berry', 'resume', mainExecCtx)).includes('PAUSED -> EXECUTING'));
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-godfile' }, mainExecCtx)).ok, true);

  const facade18 = buildRefactoredFacade18Lines();
  assert.equal(countLines(facade18), 18);
  assert.equal((await writeViaTool(host, repoRoot, godPath, facade18, mainExecCtx)).isError, false);

  // Re-submit u-godfile (covers REQ-GODFILE + REQ-LEGACY so both orc-godfile & ripple-invalidated orc-legacy-reg re-prove green)
  const godSubmit18 = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-godfile', changedPaths: [godPath] }, mainExecCtx),
  );
  assert.equal(godSubmit18.ok, true);
  assert.equal(godSubmit18.state, 'VERIFYING');
  assert.equal(queryOracleRow(mainStore.dbPath, runMainId, 'orc-godfile').proofStatus, 'proven');
  assert.equal(queryOracleRow(mainStore.dbPath, runMainId, 'orc-legacy-reg').proofStatus, 'proven');

  // Model self-retire is still blocked (dueAt != null); human /berry retire-debt authorizes retirement
  const unauthGodRetire = parseJson(await host.callTool('berry_recall', { action: 'retire_debt', noteId: godDebtId }, mainExecCtx));
  assert.equal(unauthGodRetire.ok, false);
  assert.equal(unauthGodRetire.code, 'GUARD_BLOCKED');

  const godRetireCmd = await host.runCommand('berry', `retire-debt ${godDebtId}`, mainExecCtx);
  assert.ok(godRetireCmd.includes(`Human debt-retire token issued for ${godDebtId}`));
  const godRetired = parseJson(await host.callTool('berry_recall', { action: 'retire_debt', noteId: godDebtId }, mainExecCtx));
  assert.equal(godRetired.ok, true);
  assert.equal(godRetired.status, 'retired');
  assert.equal(mainStore.listLedgerNotes(repoRoot, 'debt').find((n) => n.noteId === godDebtId)?.status, 'retired');
  console.log(
    `Debt retired   : ${godPath} refactored 60 -> 18 LOC (<= 30) | /berry retire-debt ${godDebtId} -> status=retired`,
  );

  // =========================================================================
  // Stage 4: C5_DEADLOCK Breaker on Thrashing Agent + Linked git worktree Parallel Hotfix Isolation
  // =========================================================================
  stage(4, 'C5_DEADLOCK Breaker on Thrashing Agent + Linked git worktree Parallel Hotfix Isolation');

  // Reset consecutive firewall block counter with a clean allowed read
  const resetRead = await host.dispatchTool('read', { file_path: godPath }, mainExecCtx, () => ({
    isError: false,
    content: 'read ok',
  }));
  assert.equal(resetRead.isError, false);

  const threshold = hostMod.MAX_CONSECUTIVE_FIREWALL_BLOCKS;
  assert.equal(threshold, 6);

  // Attempts 1..5 on forbidden legacy vault stay active (VERIFYING)
  for (let attempt = 1; attempt < threshold; attempt += 1) {
    const blocked = await host.dispatchTool('edit', { file_path: frozenPath }, mainExecCtx, () => ({
      isError: false,
      content: 'unreachable',
    }));
    assert.equal(blocked.isError, true);
    const body = parseJson(blocked);
    assert.equal(body.info?.code, 'FIREWALL_BLOCKED');
    assert.ok(String(body.reason).includes('R2_NON_GOAL'));
    assert.equal(String(body.reason).includes('C5_DEADLOCK'), false);
  }

  // Attempt 6 trips C5_DEADLOCK -> PAUSED
  const c5Res = await host.dispatchTool('edit', { file_path: frozenPath }, mainExecCtx, () => ({
    isError: false,
    content: 'unreachable',
  }));
  assert.equal(c5Res.isError, true);
  const c5Body = parseJson(c5Res);
  assert.ok(String(c5Body.reason).includes('[C5_DEADLOCK]'));
  assert.equal(mainStore.runInShortTx((tx) => tx.getRun(runMainId)).state, 'PAUSED');
  assert.equal(state.pauseReasons.get(runMainId), 'C5_DEADLOCK');
  const c5Transition = mainStore
    .listEvents(runMainId)
    .filter((e) => e.kind === 'transition')
    .map((e) => JSON.parse(e.payloadJson))
    .find((p) => p.to === 'PAUSED' && p.pauseReason === 'C5_DEADLOCK');
  assert.ok(c5Transition, 'Expected C5_DEADLOCK transition event in SQLite');

  // Human recovers main run via /berry resume (PAUSED -> EXECUTING)
  const resumeAfterC5 = await host.runCommand('berry', 'resume', mainExecCtx);
  assert.ok(resumeAfterC5.includes(`Resumed run ${runMainId} (PAUSED -> EXECUTING)`));
  assert.equal(mainStore.runInShortTx((tx) => tx.getRun(runMainId)).state, 'EXECUTING');
  assert.equal(state.pauseReasons.has(runMainId), false);
  console.log(
    `C5_DEADLOCK    : tripped after ${threshold} consecutive R2_NON_GOAL blocks on ${frozenPath} -> PAUSED (C5_DEADLOCK) -> /berry resume (EXECUTING)`,
  );

  // Simultaneously operate in the REAL linked git worktree (wtRoot) while runMainId stays active in repoRoot!
  const wtSessionId = 'sess-legacy-worktree-hotfix';
  const wtAgent = {
    id: 'lead-worktree-hotfix',
    sessionId: wtSessionId,
    workspaceRoot: wtRoot,
    cwd: wtRoot,
    model: 'claude-sonnet-4-5',
  };
  const wtExecCtx = { sessionId: wtSessionId, workspaceRoot: wtRoot, agent: wtAgent };

  const wtStartReply = await host.runCommand(
    'berry',
    'Hotfix half-up tax rounding in linked worktree',
    wtExecCtx,
  );
  assert.ok(wtStartReply.includes('Started T2 run'), `Unexpected worktree start reply: ${wtStartReply}`);
  const wtStore = state.stores.get(wtRoot);
  assert.ok(wtStore, 'Expected worktree SQLite store');
  assert.equal(wtStore.dbPath, mainStore.dbPath, 'Main repo and linked worktree MUST resolve identical external DB via --git-common-dir');

  // Detect real multi-worktree store deduplication / sentinel bug in packages/dsh-host/src/commands.ts & packages/engines/src/sqlite-store.ts
  if (wtStore !== mainStore) {
    const mainSentinelAfterWtWrite = mainStore.assertIntegritySentinel();
    if (!mainSentinelAfterWtWrite.ok) {
      exposedBugs.push(
        `packages/dsh-host/src/commands.ts:83-92 (getStore) + packages/engines/src/sqlite-store.ts:100-123 (#captureSentinel): getStore() keys state.stores by workspaceRoot instead of deduplicating by resolved dbPath, opening a second SqliteStateStore handle for a linked git worktree on the identical --git-common-dir state.db; the worktree write increments PRAGMA data_version and mutates global tables, triggering false-positive CONTROL_PLANE_TAMPERED ("${mainSentinelAfterWtWrite.detail}") on the sibling checkout's open handle.`,
      );
      console.log(
        `[BugProbe] WT  : duplicate SqliteStateStore handle opened for same dbPath -> sibling mainStore tripped ${mainSentinelAfterWtWrite.code} (${mainSentinelAfterWtWrite.detail}); deduplicating in-process handle to shared wtStore`,
      );
      mainStore.close();
      state.stores.set(repoRoot, wtStore);
      mainStore = wtStore;
    }
  }

  const runWtId = wtStore.getActiveRun(wtRoot).runId;
  assert.notEqual(runWtId, runMainId);
  assert.equal(mainStore.getActiveRun(repoRoot).runId, runMainId);

  // Execute & close hotfix run in linked worktree while main run remains active in EXECUTING
  const wtLock = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [{ reqId: 'REQ-WT-HOTFIX', kind: 'REQ', statement: 'Fix roundTaxHalfUp in linked worktree' }],
        units: [
          {
            unitId: 'u-wt-hotfix',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Apply roundTaxHalfUp hotfix in linked worktree',
            reqIds: ['REQ-WT-HOTFIX'],
            allowedWriteGlobs: [hotfixPath],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-wt-hotfix',
            kind: 'unit',
            reqIds: ['REQ-WT-HOTFIX'],
            argv: [process.execPath, '--test', 'legacy/tests/hotfix-rate.test.mjs'],
            lockedTestPaths: ['legacy/tests/hotfix-rate.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      wtExecCtx,
    ),
  );
  assert.equal(wtLock.ok, true);
  assert.equal(wtLock.state, 'EXECUTING');

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-wt-hotfix' }, wtExecCtx)).ok, true);
  const fixedHotfixCode = 'export function roundTaxHalfUp(cents) {\n  return Math.floor(Number(cents) + 0.5);\n}\n';
  assert.equal((await writeViaTool(host, wtRoot, hotfixPath, fixedHotfixCode, wtExecCtx)).isError, false);

  const wtSubmit = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-wt-hotfix', changedPaths: [hotfixPath] }, wtExecCtx),
  );
  assert.equal(wtSubmit.ok, true);
  assert.equal(wtSubmit.unitStatus, 'done');
  assert.equal(wtSubmit.state, 'VERIFYING');

  const wtClose = parseJson(
    await host.callTool('berry_step', { action: 'close', finalSummary: 'Completed linked worktree hotfix for roundTaxHalfUp.' }, wtExecCtx),
  );
  assert.equal(wtClose.ok, true);
  assert.equal(wtClose.state, 'IDLE');
  assert.equal(wtClose.outcome, 'completed');

  // Prove physical file isolation between checkouts
  assert.ok(readFileSync(join(wtRoot, hotfixPath), 'utf8').includes('Math.floor(Number(cents) + 0.5)'));
  assert.ok(readFileSync(join(repoRoot, hotfixPath), 'utf8').includes('return Math.floor(cents);'));

  // Run compiled CLI check / status / export --json from BOTH checkouts simultaneously
  const cliMainCheck = runCli(['check'], repoRoot, dshHome);
  const cliWtCheck = runCli(['check'], wtRoot, dshHome);
  assert.equal(cliMainCheck.status, 0, `Main CLI check failed:\n${cliMainCheck.stdout}\n${cliMainCheck.stderr}`);
  assert.equal(cliWtCheck.status, 0, `Worktree CLI check failed:\n${cliWtCheck.stdout}\n${cliWtCheck.stderr}`);

  const cliMainStatus = runCli(['status'], repoRoot, dshHome);
  const cliWtStatus = runCli(['status'], wtRoot, dshHome);
  assert.equal(cliMainStatus.status, 0);
  assert.equal(cliWtStatus.status, 0);
  assert.ok(cliMainStatus.stdout.includes(`run=${runMainId}`) && cliMainStatus.stdout.includes('state=EXECUTING'));
  assert.ok(cliWtStatus.stdout.includes('IDLE') && cliWtStatus.stdout.includes('sentinel=PINNED@open'));

  const cliMainExport = runCli(['export', '--json'], repoRoot, dshHome);
  const cliWtExport = runCli(['export', '--json'], wtRoot, dshHome);
  assert.equal(cliMainExport.status, 0, `Main export failed:\n${cliMainExport.stderr}`);
  assert.equal(cliWtExport.status, 0, `Worktree export failed:\n${cliWtExport.stderr}`);
  const mainExportMeta = JSON.parse(cliMainExport.stdout);
  const wtExportMeta = JSON.parse(cliWtExport.stdout);
  const mainFlight = JSON.parse(readFileSync(mainExportMeta.jsonPath, 'utf8'));
  const wtFlight = JSON.parse(readFileSync(wtExportMeta.jsonPath, 'utf8'));

  assert.equal(mainFlight.run.runId, runMainId);
  assert.equal(mainFlight.run.workspaceRoot, repoRoot);
  assert.equal(wtFlight.run.runId, runWtId);
  assert.equal(wtFlight.run.workspaceRoot, wtRoot);
  // Zero cross-worktree export pollution (units, oracles, and workspace-scoped ledgerNotes)
  assert.equal(mainFlight.units.some((u) => u.unitId === 'u-wt-hotfix'), false);
  assert.equal(wtFlight.units.some((u) => u.unitId === 'u-strangler' || u.unitId === 'u-godfile'), false);
  assert.equal(wtFlight.oracles.some((o) => o.oracleId === 'orc-strangler'), false);
  assert.equal(mainFlight.oracles.some((o) => o.oracleId === 'orc-wt-hotfix'), false);
  assert.equal(
    wtFlight.ledgerNotes.some(
      (n) => n.noteId === godDebtId || n.noteId === flakeDebt.noteId || n.scopePath === godPath || n.scopePath === stranglerSrcPath,
    ),
    false,
  );
  assert.equal(mainFlight.ledgerNotes.some((n) => n.scopePath === hotfixPath), false);

  console.log(
    `Worktree sync  : sharedDb=${mainExtDb.repoHash} | mainRun=${runMainId} (EXECUTING) | wtRun=${runWtId} (IDLE/completed)`,
  );
  console.log(
    `CLI both roots : main(check=0, status=${runMainId}, export=${mainFlight.run.runId}) | wt(check=0, status=IDLE, export=${wtFlight.run.runId}) | crossPollution=0`,
  );

  // =========================================================================
  // Stage 5: Final P1–P4 Closeout + Compiled CLI Production Gate
  // =========================================================================
  stage(5, 'Final P1–P4 Closeout + Compiled CLI Production Gate (check, status, debt, export --curia)');

  // Complete main run cleanly: claim & submit u-godfile -> VERIFYING -> P1-P4 assess -> close
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-godfile' }, mainExecCtx)).ok, true);
  const finalSubmit = parseJson(
    await host.callTool('berry_step', { action: 'submit_unit', unitId: 'u-godfile', changedPaths: [godPath] }, mainExecCtx),
  );
  assert.equal(finalSubmit.ok, true);
  assert.equal(finalSubmit.state, 'VERIFYING');

  wireFinalAssess();
  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, mainExecCtx));
  assert.equal(finalAssess.ok, true);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(state, runMainId, finalAssess.workflowId), true);

  const finalClose = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed 1,200-file legacy monolith strangler migration with worktree hotfix isolation.' },
      mainExecCtx,
    ),
  );
  assert.equal(finalClose.ok, true);
  assert.equal(finalClose.state, 'IDLE');
  assert.equal(finalClose.outcome, 'completed');
  assert.equal(mainStore.assertIntegritySentinel().ok, true);

  // Verify unbroken SHA-256 event hash chain for BOTH runs
  const mainChain = verifyEventHashChain(mainStore.listEvents(runMainId));
  const wtChain = verifyEventHashChain(mainStore.listEvents(runWtId));
  assert.equal(mainChain.ok, true);
  assert.equal(wtChain.ok, true);

  // Verify pre-existing human WIP is STILL 100% preserved byte-for-byte after all 5 stages
  assert.equal(readFileSync(join(repoRoot, wipDocPath), 'utf8'), wipDocContent);
  assert.equal(readFileSync(join(repoRoot, wipNotePath), 'utf8'), wipNoteContent);

  // Compiled CLI Production Gate: check, status, debt, export --curia + check-docs.mjs --strict
  const gateCheck = runCli(['check'], repoRoot, dshHome);
  assert.equal(gateCheck.status, 0, `Gate CLI check failed:\n${gateCheck.stdout}\n${gateCheck.stderr}`);
  assert.ok(gateCheck.stdout.includes('BerryCode check (git): PASS'));

  const gateStatus = runCli(['status'], repoRoot, dshHome);
  assert.equal(gateStatus.status, 0, `Gate CLI status failed:\n${gateStatus.stdout}\n${gateStatus.stderr}`);
  assert.ok(gateStatus.stdout.includes('IDLE') && gateStatus.stdout.includes('sentinel=PINNED@open'));

  const gateDebt = runCli(['debt'], repoRoot, dshHome);
  assert.equal(gateDebt.status, 0, `Gate CLI debt failed:\n${gateDebt.stdout}\n${gateDebt.stderr}`);
  assert.ok(gateDebt.stdout.includes('No active debt ledger'));

  const gateExport = runCli(['export', '--json', '--curia'], repoRoot, dshHome);
  assert.equal(gateExport.status, 0, `Gate CLI export failed:\n${gateExport.stdout}\n${gateExport.stderr}`);
  const gateExported = JSON.parse(gateExport.stdout);
  assert.equal(gateExported.eventChainValid, true);
  assert.ok(gateExported.jsonPath && existsSync(gateExported.jsonPath) && !gateExported.jsonPath.startsWith(repoRoot));
  assert.ok(gateExported.curiaReportPath && existsSync(gateExported.curiaReportPath));
  assert.ok(gateExported.curiaNotePath && existsSync(gateExported.curiaNotePath));
  const finalFlight = JSON.parse(readFileSync(gateExported.jsonPath, 'utf8'));
  assert.equal(finalFlight.run.runId, runMainId);
  assert.equal(finalFlight.run.state, 'IDLE');
  assert.equal(finalFlight.run.outcome, 'completed');
  assert.equal(finalFlight.eventChain.valid, true);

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

  // Zero .dsh state pollution in either checkout
  assert.equal(existsSync(join(repoRoot, '.dsh')), false);
  assert.equal(existsSync(join(wtRoot, '.dsh')), false);

  console.log(
    `P1-P4 closeout : workflowId=${finalAssess.workflowId} | verdict=${finalAssess.verdict} | state=${finalClose.state} / ${finalClose.outcome}`,
  );
  console.log(
    `Hash chains    : mainRun(${mainStore.listEvents(runMainId).length} events)=VALID | wtRun(${mainStore.listEvents(runWtId).length} events)=VALID`,
  );
  console.log(`CLI 1/4 check  : exit=0 | ${gateCheck.stdout.split('\n')[0]}`);
  console.log(`CLI 2/4 status : exit=0 | ${gateStatus.stdout.trim()}`);
  console.log(`CLI 3/4 debt   : exit=0 | ${gateDebt.stdout.trim()}`);
  console.log(
    `CLI 4/4 export : exit=0 | eventChainValid=${gateExported.eventChainValid} | check-docs --strict: ${curiaStrict.stdout.trim().replace(/\n/g, ' | ')}`,
  );
  if (exposedBugs.length > 0) {
    console.log(`Exposed bugs   : ${exposedBugs.length}`);
    for (const [idx, bug] of exposedBugs.entries()) {
      console.log(`  [${idx + 1}] ${bug}`);
    }
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | files=1200 | commits=40 | oDirtyMedian=${medianMs.toFixed(1)}ms | draftLock+flake+maxFileLoc+c5+worktree+curia=verified | zero repo pollution | proves=legacy strangler migration retires debt without regressions`,
  );
} finally {
  try {
    host?.dispose();
  } catch {
    /* ignore */
  }
  resetRetainedPluginBucket(retainedModule);
  if (sandbox?.repoRoot && sandbox?.wtRoot) {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', sandbox.wtRoot], {
        cwd: sandbox.repoRoot,
        stdio: 'ignore',
      });
    } catch {
      /* fallback to rmSync below */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
