#!/usr/bin/env node
/**
 * Large-Project Demo #18: 2,000-File 10-Module High-Assurance Financial Core Platform
 * (Real 160000 Git Submodule + 3 Concurrent Sessions + Live Cordis HMR `replacement` Reload +
 * 6 Parallel Compiled CLI WAL Readers + 16-Unit / 4-Slice UltraCode Execution).
 *
 * Run with: node examples/run-financial-core-scale-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(76));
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
  if (!existsSync(HOST_BUNDLE) || !existsSync(CLIENT_BUNDLE)) {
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

let importSeq = 0;
async function importBuiltHost(tag) {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo18=${tag}-${++importSeq}-${Date.now()}`);
}

function loadBuiltClient() {
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  let loaded;
  runInNewContext(readFileSync(CLIENT_BUNDLE, 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry;
        },
      },
    },
  });
  assert.equal(loaded?.id, 'dsh-berrycode', 'Expected compiled client.js to register dsh-berrycode');
  return loaded.factory(() => {
    throw new Error('Unexpected external require in compiled client.js');
  });
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', [...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function listSqliteFiles(dirRoot) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(ent.name)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

function spawnCompiledCliAsync(args, cwd, dshHome) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--no-warnings', CLI_BUNDLE, ...args], {
      cwd,
      env: { ...process.env, DSH_HOME: dshHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (exitCode, signal) => {
      resolvePromise({ args, exitCode, signal, stdout, stderr });
    });
  });
}

// ============================================================================
// 10-Module Financial Core Architecture & 16-Unit Specification
// ============================================================================

const FINANCIAL_MODULES = [
  '01-ledger',
  '02-accounts',
  '03-pricing',
  '04-fx',
  '05-clearing',
  '06-settlement',
  '07-risk',
  '08-compliance',
  '09-reconciliation',
  '10-reporting',
];

function buildArchManifestYaml() {
  const lines = ['# High-Assurance Financial Core Platform Architecture Manifest', 'layers:'];
  for (let i = 0; i < FINANCIAL_MODULES.length; i += 1) {
    const mod = FINANCIAL_MODULES[i];
    const forbidden = FINANCIAL_MODULES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${mod}`);
    lines.push(`    globs: ["modules/${mod}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeSettlementHash: modules/06-settlement/src/settlement-hash.mjs');
  lines.push('public_api:');
  lines.push('  modules/06-settlement/src/settlement-hash.mjs: [computeSettlementHash]');
  return `${lines.join('\n')}\n`;
}

// 16 concrete unit specifications (4 Slices x 4 Units) + 1 Session B T2 audit unit
const UNIT_SPECS = {
  // Slice 1: Foundation (01-ledger, 02-accounts, 03-pricing, 04-fx)
  'u-s1-01': {
    sliceId: 'S-1',
    reqId: 'REQ-S1-01',
    oracleId: 'orc-s1-01',
    module: '01-ledger',
    srcPath: 'modules/01-ledger/src/journal.mjs',
    testPath: 'modules/01-ledger/tests/journal.test.mjs',
    title: 'Implement double-entry journal posting in 01-ledger',
    statement: 'appendJournalEntry must record balanced debit/credit postings in modules/01-ledger/src/journal.mjs',
    stub: 'export function appendJournalEntry() { return []; }\n',
    impl: [
      'export function appendJournalEntry(entries, debitAccount, creditAccount, amountCents) {',
      '  if (!Number.isInteger(amountCents) || amountCents <= 0) {',
      "    throw new RangeError('amountCents must be a positive integer');",
      '  }',
      '  return [...entries, { debitAccount, creditAccount, amountCents }];',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { appendJournalEntry } from '../src/journal.mjs';",
      '',
      "test('appendJournalEntry appends validated double-entry postings', () => {",
      "  const out = appendJournalEntry([], 'CASH', 'CLIENT-A', 12500);",
      '  assert.equal(out.length, 1);',
      "  assert.deepEqual(out[0], { debitAccount: 'CASH', creditAccount: 'CLIENT-A', amountCents: 12500 });",
      "  assert.throws(() => appendJournalEntry([], 'CASH', 'CLIENT-A', 0), RangeError);",
      '});',
      '',
    ].join('\n'),
  },
  'u-s1-02': {
    sliceId: 'S-1',
    reqId: 'REQ-S1-02',
    oracleId: 'orc-s1-02',
    module: '02-accounts',
    srcPath: 'modules/02-accounts/src/balance.mjs',
    testPath: 'modules/02-accounts/tests/balance.test.mjs',
    title: 'Implement account balance aggregation in 02-accounts',
    statement: 'computeAccountBalance must sum debit/credit journal postings in modules/02-accounts/src/balance.mjs',
    stub: 'export function computeAccountBalance() { return 0; }\n',
    impl: [
      "import { appendJournalEntry } from '../../01-ledger/src/journal.mjs';",
      '',
      'export function computeAccountBalance(entries, accountId) {',
      '  let balance = 0;',
      '  for (const row of entries) {',
      '    if (row.creditAccount === accountId) balance += row.amountCents;',
      '    if (row.debitAccount === accountId) balance -= row.amountCents;',
      '  }',
      '  return balance;',
      '}',
      '',
      'export function postAndMeasure(entries, debit, credit, amountCents) {',
      '  const next = appendJournalEntry(entries, debit, credit, amountCents);',
      '  return { entries: next, creditBalance: computeAccountBalance(next, credit) };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeAccountBalance, postAndMeasure } from '../src/balance.mjs';",
      '',
      "test('computeAccountBalance aggregates credits minus debits accurately', () => {",
      "  const step1 = postAndMeasure([], 'TREASURY', 'ACC-1', 50000);",
      '  assert.equal(step1.creditBalance, 50000);',
      "  const bal = computeAccountBalance(step1.entries, 'TREASURY');",
      '  assert.equal(bal, -50000);',
      '});',
      '',
    ].join('\n'),
  },
  'u-s1-03': {
    sliceId: 'S-1',
    reqId: 'REQ-S1-03',
    oracleId: 'orc-s1-03',
    module: '03-pricing',
    srcPath: 'modules/03-pricing/src/quote.mjs',
    testPath: 'modules/03-pricing/tests/quote.test.mjs',
    title: 'Implement basis-point fee quote engine in 03-pricing',
    statement: 'computeNotionalCents must calculate gross + basis-point fee in modules/03-pricing/src/quote.mjs',
    stub: 'export function computeNotionalCents() { return { gross: 0, fee: 0, total: 0 }; }\n',
    impl: [
      'export function computeNotionalCents(units, unitPriceCents, feeBps) {',
      '  const gross = units * unitPriceCents;',
      '  const fee = Math.round((gross * feeBps) / 10_000);',
      '  return { gross, fee, total: gross + fee };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeNotionalCents } from '../src/quote.mjs';",
      '',
      "test('computeNotionalCents computes gross, fee, and total cents', () => {",
      '  assert.deepEqual(computeNotionalCents(10, 2500, 25), { gross: 25000, fee: 63, total: 25063 });',
      '});',
      '',
    ].join('\n'),
  },
  'u-s1-04': {
    sliceId: 'S-1',
    reqId: 'REQ-S1-04',
    oracleId: 'orc-s1-04',
    module: '04-fx',
    srcPath: 'modules/04-fx/src/converter.mjs',
    testPath: 'modules/04-fx/tests/converter.test.mjs',
    title: 'Implement deterministic FX basis-point converter in 04-fx',
    statement: 'convertCurrencyCents must apply integer basis-point FX conversion in modules/04-fx/src/converter.mjs',
    stub: 'export function convertCurrencyCents() { return 0; }\n',
    impl: [
      'export function convertCurrencyCents(amountCents, rateBps) {',
      '  if (!Number.isInteger(amountCents) || !Number.isInteger(rateBps) || rateBps <= 0) {',
      "    throw new RangeError('Invalid FX inputs');",
      '  }',
      '  return Math.round((amountCents * rateBps) / 10_000);',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { convertCurrencyCents } from '../src/converter.mjs';",
      '',
      "test('convertCurrencyCents converts USD cents to EUR cents via bps', () => {",
      '  assert.equal(convertCurrencyCents(10000, 9200), 9200);',
      '  assert.equal(convertCurrencyCents(25000, 10850), 27125);',
      '});',
      '',
    ].join('\n'),
  },

  // Slice 2: Clearing, Settlement (canonical owner), Risk (canonical violation test), Compliance (budget breaker test)
  'u-s2-01': {
    sliceId: 'S-2',
    reqId: 'REQ-S2-01',
    oracleId: 'orc-s2-01',
    module: '05-clearing',
    srcPath: 'modules/05-clearing/src/clearing-engine.mjs',
    testPath: 'modules/05-clearing/tests/clearing-engine.test.mjs',
    title: 'Implement multi-leg clearing batch builder in 05-clearing',
    statement: 'buildClearingBatch must normalize FX legs and total cents in modules/05-clearing/src/clearing-engine.mjs',
    stub: 'export function buildClearingBatch() { return { batchId: "", legCount: 0, totalCents: 0 }; }\n',
    impl: [
      "import { convertCurrencyCents } from '../../04-fx/src/converter.mjs';",
      '',
      'export function buildClearingBatch(batchId, legs) {',
      '  let totalCents = 0;',
      '  for (const leg of legs) {',
      '    totalCents += convertCurrencyCents(leg.amountCents, leg.rateBps);',
      '  }',
      '  return { batchId, legCount: legs.length, totalCents };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { buildClearingBatch } from '../src/clearing-engine.mjs';",
      '',
      "test('buildClearingBatch aggregates FX-converted clearing legs', () => {",
      "  const batch = buildClearingBatch('CLR-100', [",
      '    { amountCents: 10000, rateBps: 10000 },',
      '    { amountCents: 20000, rateBps: 9000 },',
      '  ]);',
      "  assert.deepEqual(batch, { batchId: 'CLR-100', legCount: 2, totalCents: 28000 });",
      '});',
      '',
    ].join('\n'),
  },
  'u-s2-02': {
    sliceId: 'S-2',
    reqId: 'REQ-S2-02',
    oracleId: 'orc-s2-02',
    module: '06-settlement',
    srcPath: 'modules/06-settlement/src/settlement-hash.mjs',
    testPath: 'modules/06-settlement/tests/settlement-hash.test.mjs',
    title: 'Implement canonical computeSettlementHash owner in 06-settlement',
    statement: 'computeSettlementHash must deterministically SHA-256 digest settlement payloads in modules/06-settlement/src/settlement-hash.mjs',
    stub: "export function computeSettlementHash() { return ''; }\n",
    impl: [
      "import { createHash } from 'node:crypto';",
      '',
      "export function computeSettlementHash(batchId, totalCents, currency = 'USD') {",
      "  const payload = `${String(batchId)}|${Number(totalCents)}|${String(currency).toUpperCase()}`;",
      "  return createHash('sha256').update(payload).digest('hex');",
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeSettlementHash } from '../src/settlement-hash.mjs';",
      '',
      "test('computeSettlementHash produces deterministic 64-hex SHA-256 settlement digest', () => {",
      "  const h1 = computeSettlementHash('CLR-100', 28000, 'usd');",
      "  const h2 = computeSettlementHash('CLR-100', 28000, 'USD');",
      '  assert.equal(h1, h2);',
      '  assert.match(h1, /^[0-9a-f]{64}$/);',
      '});',
      '',
    ].join('\n'),
  },
  'u-s2-03': {
    sliceId: 'S-2',
    reqId: 'REQ-S2-03',
    oracleId: 'orc-s2-03',
    module: '07-risk',
    srcPath: 'modules/07-risk/src/exposure.mjs',
    testPath: 'modules/07-risk/tests/exposure.test.mjs',
    title: 'Implement counterparty exposure evaluator in 07-risk using canonical settlement hash',
    statement: 'evaluateCounterpartyExposure must enforce credit limits and attach canonical settlement hash in modules/07-risk/src/exposure.mjs',
    stub: 'export function evaluateCounterpartyExposure() { return { approved: false, digest: "" }; }\n',
    impl: [
      "import { computeSettlementHash } from '../../06-settlement/src/settlement-hash.mjs';",
      '',
      "export function evaluateCounterpartyExposure(batchId, totalCents, limitCents, currency = 'USD') {",
      '  const approved = totalCents <= limitCents;',
      '  const digest = computeSettlementHash(batchId, totalCents, currency);',
      '  return { approved, utilizationBps: Math.round((totalCents * 10_000) / Math.max(1, limitCents)), digest };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { evaluateCounterpartyExposure } from '../src/exposure.mjs';",
      '',
      "test('evaluateCounterpartyExposure checks credit limit and binds canonical settlement digest', () => {",
      "  const ok = evaluateCounterpartyExposure('CLR-100', 28000, 100000, 'USD');",
      '  assert.equal(ok.approved, true);',
      '  assert.equal(ok.utilizationBps, 2800);',
      '  assert.match(ok.digest, /^[0-9a-f]{64}$/);',
      "  assert.equal(evaluateCounterpartyExposure('CLR-101', 150000, 100000, 'USD').approved, false);",
      '});',
      '',
    ].join('\n'),
  },
  'u-s2-04': {
    sliceId: 'S-2',
    reqId: 'REQ-S2-04',
    oracleId: 'orc-s2-04',
    module: '08-compliance',
    srcPath: 'modules/08-compliance/src/sanctions.mjs',
    testPath: 'modules/08-compliance/tests/sanctions.test.mjs',
    title: 'Implement transfer sanctions screening in 08-compliance',
    statement: 'screenSanctionsTransfer must block restricted jurisdictions in modules/08-compliance/src/sanctions.mjs',
    stub: 'export function screenSanctionsTransfer() { return { cleared: false }; }\n',
    impl: [
      "const BLOCKED_JURISDICTIONS = new Set(['XX', 'ZZ']);",
      '',
      'export function screenSanctionsTransfer(tx) {',
      "  const code = String(tx.jurisdiction ?? '').toUpperCase();",
      '  const cleared = code.length === 2 && !BLOCKED_JURISDICTIONS.has(code);',
      "  return { cleared, jurisdiction: code, reason: cleared ? 'CLEAR' : 'SANCTIONED_JURISDICTION' };",
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { screenSanctionsTransfer } from '../src/sanctions.mjs';",
      '',
      "test('screenSanctionsTransfer clears compliant transfers and blocks restricted codes', () => {",
      "  assert.equal(screenSanctionsTransfer({ jurisdiction: 'US' }).cleared, true);",
      "  assert.equal(screenSanctionsTransfer({ jurisdiction: 'XX' }).cleared, false);",
      '});',
      '',
    ].join('\n'),
  },

  // Slice 3: Reconciliation, Reporting, Ledger Checkpoint, Account Freeze (+ 6 parallel CLI WAL readers)
  'u-s3-01': {
    sliceId: 'S-3',
    reqId: 'REQ-S3-01',
    oracleId: 'orc-s3-01',
    module: '09-reconciliation',
    srcPath: 'modules/09-reconciliation/src/matcher.mjs',
    testPath: 'modules/09-reconciliation/tests/matcher.test.mjs',
    title: 'Implement ledger-to-settlement delta matcher in 09-reconciliation',
    statement: 'reconcileLedgerToSettlement must verify zero-cent variance in modules/09-reconciliation/src/matcher.mjs',
    stub: 'export function reconcileLedgerToSettlement() { return { matched: false, deltaCents: -1 }; }\n',
    impl: [
      'export function reconcileLedgerToSettlement(ledgerTotalCents, settlementTotalCents) {',
      '  const deltaCents = ledgerTotalCents - settlementTotalCents;',
      '  return { matched: deltaCents === 0, deltaCents };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { reconcileLedgerToSettlement } from '../src/matcher.mjs';",
      '',
      "test('reconcileLedgerToSettlement flags exact match vs variance', () => {",
      '  assert.deepEqual(reconcileLedgerToSettlement(28000, 28000), { matched: true, deltaCents: 0 });',
      '  assert.deepEqual(reconcileLedgerToSettlement(28000, 27900), { matched: false, deltaCents: 100 });',
      '});',
      '',
    ].join('\n'),
  },
  'u-s3-02': {
    sliceId: 'S-3',
    reqId: 'REQ-S3-02',
    oracleId: 'orc-s3-02',
    module: '10-reporting',
    srcPath: 'modules/10-reporting/src/statement.mjs',
    testPath: 'modules/10-reporting/tests/statement.test.mjs',
    title: 'Implement daily statement renderer in 10-reporting',
    statement: 'renderDailyStatement must format account balance and settlement hash in modules/10-reporting/src/statement.mjs',
    stub: "export function renderDailyStatement() { return ''; }\n",
    impl: [
      'export function renderDailyStatement(accountId, balanceCents, settlementHash) {',
      '  const dollars = (balanceCents / 100).toFixed(2);',
      '  return `${accountId} | USD ${dollars} | ref=${String(settlementHash).slice(0, 12)}`;',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { renderDailyStatement } from '../src/statement.mjs';",
      '',
      "test('renderDailyStatement renders deterministic statement summary', () => {",
      "  const line = renderDailyStatement('ACC-1', 50025, 'abcdef1234567890');",
      "  assert.equal(line, 'ACC-1 | USD 500.25 | ref=abcdef123456');",
      '});',
      '',
    ].join('\n'),
  },
  'u-s3-03': {
    sliceId: 'S-3',
    reqId: 'REQ-S3-03',
    oracleId: 'orc-s3-03',
    module: '01-ledger',
    srcPath: 'modules/01-ledger/src/checkpoint.mjs',
    testPath: 'modules/01-ledger/tests/checkpoint.test.mjs',
    title: 'Implement immutable ledger checkpoint digest in 01-ledger',
    statement: 'computeLedgerCheckpoint must compute deterministic digest over journal entries in modules/01-ledger/src/checkpoint.mjs',
    stub: "export function computeLedgerCheckpoint() { return ''; }\n",
    impl: [
      "import { createHash } from 'node:crypto';",
      '',
      'export function computeLedgerCheckpoint(entries) {',
      '  const serialized = entries.map((e) => `${e.debitAccount}>${e.creditAccount}:${e.amountCents}`).join(";");',
      "  return createHash('sha256').update(serialized).digest('hex');",
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeLedgerCheckpoint } from '../src/checkpoint.mjs';",
      '',
      "test('computeLedgerCheckpoint produces stable 64-hex SHA-256 digest', () => {",
      "  const d = computeLedgerCheckpoint([{ debitAccount: 'A', creditAccount: 'B', amountCents: 100 }]);",
      '  assert.match(d, /^[0-9a-f]{64}$/);',
      '});',
      '',
    ].join('\n'),
  },
  'u-s3-04': {
    sliceId: 'S-3',
    reqId: 'REQ-S3-04',
    oracleId: 'orc-s3-04',
    module: '02-accounts',
    srcPath: 'modules/02-accounts/src/freeze.mjs',
    testPath: 'modules/02-accounts/tests/freeze.test.mjs',
    title: 'Implement account freeze guard in 02-accounts',
    statement: 'canDebitAccount must reject frozen or overdrawn accounts in modules/02-accounts/src/freeze.mjs',
    stub: 'export function canDebitAccount() { return false; }\n',
    impl: [
      'export function canDebitAccount(account, amountCents) {',
      '  if (account.frozen) return false;',
      '  return Number.isInteger(amountCents) && amountCents > 0 && account.balanceCents >= amountCents;',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { canDebitAccount } from '../src/freeze.mjs';",
      '',
      "test('canDebitAccount blocks frozen accounts and overdrafts', () => {",
      '  assert.equal(canDebitAccount({ frozen: false, balanceCents: 1000 }, 500), true);',
      '  assert.equal(canDebitAccount({ frozen: true, balanceCents: 1000 }, 500), false);',
      '  assert.equal(canDebitAccount({ frozen: false, balanceCents: 400 }, 500), false);',
      '});',
      '',
    ].join('\n'),
  },

  // Slice 4: High-Assurance Controls & End-to-End Settlement Pipeline
  'u-s4-01': {
    sliceId: 'S-4',
    reqId: 'REQ-S4-01',
    oracleId: 'orc-s4-01',
    module: '05-clearing',
    srcPath: 'modules/05-clearing/src/netting.mjs',
    testPath: 'modules/05-clearing/tests/netting.test.mjs',
    title: 'Implement multilateral netting engine in 05-clearing',
    statement: 'computeMultilateralNet must compute zero-sum bilateral/multilateral net positions in modules/05-clearing/src/netting.mjs',
    stub: 'export function computeMultilateralNet() { return {}; }\n',
    impl: [
      'export function computeMultilateralNet(obligations) {',
      '  const net = {};',
      '  for (const ob of obligations) {',
      '    net[ob.from] = (net[ob.from] ?? 0) - ob.amountCents;',
      '    net[ob.to] = (net[ob.to] ?? 0) + ob.amountCents;',
      '  }',
      '  return net;',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeMultilateralNet } from '../src/netting.mjs';",
      '',
      "test('computeMultilateralNet preserves zero-sum invariant across participants', () => {",
      '  const pos = computeMultilateralNet([',
      "    { from: 'BANK-A', to: 'BANK-B', amountCents: 5000 },",
      "    { from: 'BANK-B', to: 'BANK-C', amountCents: 3000 },",
      '  ]);',
      "  assert.deepEqual(pos, { 'BANK-A': -5000, 'BANK-B': 2000, 'BANK-C': 3000 });",
      '  assert.equal(Object.values(pos).reduce((a, b) => a + b, 0), 0);',
      '});',
      '',
    ].join('\n'),
  },
  'u-s4-02': {
    sliceId: 'S-4',
    reqId: 'REQ-S4-02',
    oracleId: 'orc-s4-02',
    module: '06-settlement',
    srcPath: 'modules/06-settlement/src/finality.mjs',
    testPath: 'modules/06-settlement/tests/finality.test.mjs',
    title: 'Implement settlement finality sealer in 06-settlement',
    statement: 'sealFinalityRecord must seal settlement batches with canonical computeSettlementHash in modules/06-settlement/src/finality.mjs',
    stub: 'export function sealFinalityRecord() { return { final: false, digest: "" }; }\n',
    impl: [
      "import { computeSettlementHash } from './settlement-hash.mjs';",
      '',
      "export function sealFinalityRecord(batchId, netCents, currency = 'USD') {",
      '  const digest = computeSettlementHash(batchId, netCents, currency);',
      '  return { batchId, netCents, currency: currency.toUpperCase(), final: true, digest };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { sealFinalityRecord } from '../src/finality.mjs';",
      '',
      "test('sealFinalityRecord seals batch with canonical SHA-256 digest', () => {",
      "  const rec = sealFinalityRecord('SET-900', 75000, 'USD');",
      '  assert.equal(rec.final, true);',
      '  assert.match(rec.digest, /^[0-9a-f]{64}$/);',
      '});',
      '',
    ].join('\n'),
  },
  'u-s4-03': {
    sliceId: 'S-4',
    reqId: 'REQ-S4-03',
    oracleId: 'orc-s4-03',
    module: '09-reconciliation',
    srcPath: 'modules/09-reconciliation/src/proof.mjs',
    testPath: 'modules/09-reconciliation/tests/proof.test.mjs',
    title: 'Implement cryptographic settlement proof verifier in 09-reconciliation',
    statement: 'verifySettlementProof must re-derive canonical settlement hash in modules/09-reconciliation/src/proof.mjs',
    stub: 'export function verifySettlementProof() { return false; }\n',
    impl: [
      "import { computeSettlementHash } from '../../06-settlement/src/settlement-hash.mjs';",
      '',
      "export function verifySettlementProof(batchId, netCents, currency, expectedHash) {",
      '  return computeSettlementHash(batchId, netCents, currency) === expectedHash;',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeSettlementHash } from '../../06-settlement/src/settlement-hash.mjs';",
      "import { verifySettlementProof } from '../src/proof.mjs';",
      '',
      "test('verifySettlementProof verifies canonical settlement digest', () => {",
      "  const digest = computeSettlementHash('SET-900', 75000, 'USD');",
      "  assert.equal(verifySettlementProof('SET-900', 75000, 'USD', digest), true);",
      "  assert.equal(verifySettlementProof('SET-900', 75001, 'USD', digest), false);",
      '});',
      '',
    ].join('\n'),
  },
  'u-s4-04': {
    sliceId: 'S-4',
    reqId: 'REQ-S4-04',
    oracleId: 'orc-s4-04',
    module: '10-reporting',
    srcPath: 'modules/10-reporting/src/regulatory-pack.mjs',
    testPath: 'modules/10-reporting/tests/regulatory-pack.test.mjs',
    title: 'Implement end-to-end regulatory settlement pack in 10-reporting',
    statement: 'buildRegulatoryPack must compose finality record and proof verification in modules/10-reporting/src/regulatory-pack.mjs',
    stub: 'export function buildRegulatoryPack() { return { verified: false }; }\n',
    impl: [
      "import { sealFinalityRecord } from '../../06-settlement/src/finality.mjs';",
      "import { verifySettlementProof } from '../../09-reconciliation/src/proof.mjs';",
      '',
      "export function buildRegulatoryPack(batchId, netCents, currency = 'USD') {",
      '  const record = sealFinalityRecord(batchId, netCents, currency);',
      '  const verified = verifySettlementProof(batchId, netCents, record.currency, record.digest);',
      '  return { ...record, verified };',
      '}',
      '',
    ].join('\n'),
    test: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { buildRegulatoryPack } from '../src/regulatory-pack.mjs';",
      '',
      "test('buildRegulatoryPack seals and verifies cross-module settlement finality', () => {",
      "  const pack = buildRegulatoryPack('REG-2026', 120000, 'EUR');",
      '  assert.equal(pack.final, true);',
      '  assert.equal(pack.verified, true);',
      "  assert.equal(pack.currency, 'EUR');",
      '});',
      '',
    ].join('\n'),
  },
};

const SESSION_B_AUDIT_SPEC = {
  unitId: 'u-b-audit',
  reqId: 'REQ-B-AUDIT',
  oracleId: 'orc-b-audit',
  srcPath: 'modules/10-reporting/src/post-audit.mjs',
  testPath: 'modules/10-reporting/tests/post-audit.test.mjs',
  stub: 'export function buildPostSettlementAttestation() { return { attested: false }; }\n',
  impl: [
    "import { buildRegulatoryPack } from './regulatory-pack.mjs';",
    '',
    "export function buildPostSettlementAttestation(batchId, netCents, currency = 'USD') {",
    '  const pack = buildRegulatoryPack(batchId, netCents, currency);',
    '  return { attested: pack.final && pack.verified, batchId: pack.batchId, digest: pack.digest };',
    '}',
    '',
  ].join('\n'),
  test: [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { buildPostSettlementAttestation } from '../src/post-audit.mjs';",
    '',
    "test('buildPostSettlementAttestation attests regulatory settlement pack', () => {",
    "  const att = buildPostSettlementAttestation('AUD-1', 55000, 'USD');",
    '  assert.equal(att.attested, true);',
    '  assert.match(att.digest, /^[0-9a-f]{64}$/);',
    '});',
    '',
  ].join('\n'),
};

// ============================================================================
// Sandbox Builder (2,000 Tracked Module Files + Real 160000 Git Submodule)
// ============================================================================

function createFastImportStream(files) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_710_000_000;
  const msg = Buffer.from('chore: seed 2,000-file 10-module high-assurance financial core baseline\n', 'utf8');

  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Financial Core Release <fin-core@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Financial Core Release <fin-core@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`data ${msg.length}\n`);
  chunks.push(msg);

  for (const [relPath, content] of files) {
    const buf = Buffer.from(content, 'utf8');
    pushStr(`M 100644 inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createFinancialCoreSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-financial-core-demo-')));
  try {
    const cryptoOriginRoot = join(root, 'crypto-spec-origin');
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(cryptoOriginRoot, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    // 1. Build real local upstream Git repository for vendor/crypto-spec submodule
    gitSync(cryptoOriginRoot, ['init', '-b', 'main']);
    gitSync(cryptoOriginRoot, ['config', 'user.name', 'Crypto Spec Maintainer']);
    gitSync(cryptoOriginRoot, ['config', 'user.email', 'crypto-spec@berrycode.local']);
    const vendorSpecContent = [
      "export const CRYPTO_SPEC_VERSION = '2.4.0';",
      "export const SETTLEMENT_ALGO = 'SHA-256';",
      'export const MAX_NONCE_BYTES = 32;',
      '',
    ].join('\n');
    writeFileSync(join(cryptoOriginRoot, 'spec.mjs'), vendorSpecContent, 'utf8');
    writeFileSync(join(cryptoOriginRoot, 'README.md'), '# Vendor Crypto Spec (Immutable 160000 Submodule)\n', 'utf8');
    gitSync(cryptoOriginRoot, ['add', '-A']);
    gitSync(cryptoOriginRoot, ['commit', '-m', 'chore: release crypto-spec v2.4.0']);
    const childCommit = gitSync(cryptoOriginRoot, ['rev-parse', 'HEAD']);

    // 2. Assemble exactly 200 tracked files per module x 10 modules = 2,000 tracked module files
    const seededFiles = [];
    seededFiles.push([
      'README.md',
      '# High-Assurance Financial Core Platform\n\n10 domain modules, 2,000 tracked files, and immutable `vendor/crypto-spec` submodule.\n',
    ]);
    seededFiles.push(['.berrycode/arch-manifest.yaml', buildArchManifestYaml()]);

    const moduleFilesMap = new Map(FINANCIAL_MODULES.map((m) => [m, []]));
    for (const spec of Object.values(UNIT_SPECS)) {
      moduleFilesMap.get(spec.module).push([spec.srcPath, spec.stub]);
      moduleFilesMap.get(spec.module).push([spec.testPath, spec.test]);
    }
    moduleFilesMap.get('10-reporting').push([SESSION_B_AUDIT_SPEC.srcPath, SESSION_B_AUDIT_SPEC.stub]);
    moduleFilesMap.get('10-reporting').push([SESSION_B_AUDIT_SPEC.testPath, SESSION_B_AUDIT_SPEC.test]);

    for (let mIdx = 0; mIdx < FINANCIAL_MODULES.length; mIdx += 1) {
      const mod = FINANCIAL_MODULES[mIdx];
      const existing = moduleFilesMap.get(mod);
      const needed = 200 - existing.length;
      assert.ok(needed > 0, `Module ${mod} exceeded 200 file budget`);
      for (let i = 1; i <= needed; i += 1) {
        const idxStr = String(i).padStart(3, '0');
        const rel = `modules/${mod}/src/domain/rule-${idxStr}.mjs`;
        const code = [
          `export const MODULE_LAYER = ${mIdx + 1};`,
          `export const RULE_ID = '${mod}-rule-${idxStr}';`,
          `export function evaluateRule${idxStr}(amountCents) {`,
          `  return Number.isFinite(amountCents) ? amountCents + ${i} : 0;`,
          '}',
          '',
        ].join('\n');
        existing.push([rel, code]);
      }
      assert.equal(existing.length, 200, `Expected exactly 200 files in ${mod}, got ${existing.length}`);
      for (const pair of existing) seededFiles.push(pair);
    }

    // 3. Seed 2,000+ files via git fast-import in one shot
    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Financial Core Release']);
    gitSync(repoRoot, ['config', 'user.email', 'fin-core@berrycode.local']);
    const stream = createFastImportStream(seededFiles);
    const fi = spawnSync('git', ['fast-import', '--quiet'], { cwd: repoRoot, input: stream, encoding: 'utf8' });
    assert.equal(fi.status, 0, `git fast-import failed: ${fi.stderr}`);
    gitSync(repoRoot, ['reset', '--hard', 'HEAD']);

    // 4. Add real 160000 Git submodule vendor/crypto-spec
    gitSync(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'add', cryptoOriginRoot, 'vendor/crypto-spec']);
    gitSync(repoRoot, ['commit', '-m', 'chore: add 160000 git submodule vendor/crypto-spec']);

    const seedMs = Math.round(performance.now() - t0);
    return { root, repoRoot, cryptoOriginRoot, dshHome, childCommit, vendorSpecContent, seedMs };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Cordis-Faithful Multi-Session Host + Live HMR `replacement` + Client Dock Harness
// ============================================================================

function createMultiSessionCordisHost() {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const promptContexts = [];
  const registeredProjections = new Map();
  const projectionUpdates = [];
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  const dockSubmittedCommands = [];
  let mountedBrowserDock = null;
  let activeScope = null;
  let tokenSeq = 0;
  let fiberUidSeq = 100;

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) {
      listener(...args);
    }
  };

  const createScopedCtx = () => {
    const scopeDisposers = [];
    const scopeEffects = [];
    const track = (d) => {
      if (typeof d !== 'function') return () => {};
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        d();
      };
      scopeDisposers.push(once);
      return once;
    };

    const agentsSvc = {
      get: (id) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid),
    };

    const toolsSvc = {
      register: (def, options) => {
        const entry = { def, ...(options ? { options } : {}) };
        registeredTools.set(def.name, entry);
        return track(() => {
          if (registeredTools.get(def.name) === entry) registeredTools.delete(def.name);
        });
      },
      guard: (fn) => {
        toolGuards.push(fn);
        return track(() => {
          const idx = toolGuards.indexOf(fn);
          if (idx >= 0) toolGuards.splice(idx, 1);
        });
      },
      get: (toolName) => registeredTools.get(toolName)?.def,
    };

    const commandsSvc = {
      register: (def) => {
        registeredCommands.set(def.name, def);
        return track(() => {
          if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
        });
      },
    };

    const systemPromptSvc = {
      context: (spec) => {
        promptContexts.push(spec);
        return track(() => {
          const idx = promptContexts.indexOf(spec);
          if (idx >= 0) promptContexts.splice(idx, 1);
        });
      },
    };

    const sessionProjectionsSvc = {
      register: (spec) => {
        registeredProjections.set(spec.id, spec);
        return track(() => {
          if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
        });
      },
      appendPluginRecord: (session, kind, payload) => {
        projectionUpdates.push({ session, kind, payload });
      },
    };

    const goalsSvc = {
      create: async (opts) => ({
        id: `goal-${Date.now()}`,
        revision: 1,
        objective: opts.objective,
        status: 'active',
      }),
      get: () => undefined,
      update: () => undefined,
    };

    const workflowEngineSvc = {
      start: (opts) => workflowHandler(opts),
    };

    const services = {
      agents: agentsSvc,
      tools: toolsSvc,
      commands: commandsSvc,
      systemPrompt: systemPromptSvc,
      sessionProjections: sessionProjectionsSvc,
      goals: goalsSvc,
      workflowEngine: workflowEngineSvc,
    };

    const ctx = {
      ...services,
      registry: {
        has: (cb) => registryCallbacks.has(cb),
      },
      get: (svcName) => services[svcName] ?? providedServices.get(svcName),
      provide: (svcName, value) => {
        providedServices.set(svcName, value);
        services[svcName] = value;
      },
      inject: (deps, callback) => {
        if (deps.every((d) => d in services)) {
          void callback(ctx);
        }
        return () => {};
      },
      on: (event, listener, opts) => {
        const list = eventListeners.get(event) ?? [];
        if (opts?.prepend) list.unshift(listener);
        else list.push(listener);
        eventListeners.set(event, list);
        return track(() => {
          const cur = eventListeners.get(event);
          if (!cur) return;
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        });
      },
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') scopeEffects.push(cleanup);
        return () => {
          if (typeof cleanup === 'function') {
            const idx = scopeEffects.indexOf(cleanup);
            if (idx >= 0) scopeEffects.splice(idx, 1);
            cleanup();
          }
        };
      },
      plugin: () => undefined,
    };

    const disposeScope = () => {
      while (scopeEffects.length > 0) scopeEffects.pop()?.();
      while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
    };

    return { ctx, disposeScope };
  };

  const dispatchToolPipeline = async (exec, leaf) => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }

    const preListeners = [...(eventListeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const runPre = async () => {
      const listener = preListeners[preIdx++];
      if (!listener) return undefined;
      return listener(exec, runPre);
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return {
        isError: true,
        content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }),
      };
    }

    const middlewares = [...(eventListeners.get('tools/execute') ?? [])];
    let mwIdx = 0;
    const runNext = async () => {
      const mw = middlewares[mwIdx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();

    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) {
      await listener(exec, result);
    }
    return result;
  };

  const mountBuiltHost = async (mod, config = {}) => {
    const { ctx, disposeScope } = createScopedCtx();
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    await Promise.resolve();
    activeScope = {
      mod,
      service,
      dispose: () => {
        registryCallbacks.delete(mod.apply);
        disposeScope();
      },
    };
    return service;
  };

  const triggerHmrReplacement = async (nextMod, config = {}) => {
    assert.ok(activeScope, 'No active plugin scope mounted for HMR replacement');
    const prevScope = activeScope;
    emit('internal/plugin', {
      uid: ++fiberUidSeq,
      callback: prevScope.mod.apply,
      runtime: { callback: prevScope.mod.apply },
      reason: 'replacement',
    });
    prevScope.dispose();
    activeScope = null;

    const unloadedToolCount = registeredTools.size;
    const unloadedCommandCount = registeredCommands.size;
    const unloadedProjectionCount = registeredProjections.size;

    const service = await mountBuiltHost(nextMod, config);
    return { unloadedToolCount, unloadedCommandCount, unloadedProjectionCount, service };
  };

  const mountBuiltClient = (clientMod) => {
    const connection = {
      getSessionProjection: (sessionId, key) => {
        if (!sessionId) return null;
        return registeredProjections.get(key)?.project(sessionId) ?? null;
      },
      sendCommand: (_sessionId, command) => {
        dockSubmittedCommands.push(command);
      },
    };
    const conversation = {
      registerInputDock: (reg) => {
        mountedBrowserDock = reg;
        return () => {
          if (mountedBrowserDock === reg) mountedBrowserDock = null;
        };
      },
      submitCommand: (command) => {
        dockSubmittedCommands.push(command);
      },
    };
    const clientServices = {
      connection,
      '@deepseek-ai/dsh-client-connection': connection,
      conversation,
      '@deepseek-ai/dsh-client-ui-conversation': conversation,
    };
    clientMod.apply({
      connection,
      conversation,
      get: (svcName) => clientServices[svcName],
    });
  };

  const disposeAsRemoval = () => {
    if (activeScope) {
      const scope = activeScope;
      emit('internal/plugin', {
        uid: null,
        callback: scope.mod.apply,
        runtime: { callback: scope.mod.apply },
        reason: 'removal',
      });
      scope.dispose();
      activeScope = null;
    }
    mountedBrowserDock = null;
  };

  return {
    registeredTools,
    registeredCommands,
    registeredProjections,
    projectionUpdates,
    dockSubmittedCommands,
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    triggerHmrReplacement,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getActiveService: () => {
      assert.ok(activeScope, 'No active BerryCode service mounted');
      return activeScope.service;
    },
    getActiveMod: () => {
      assert.ok(activeScope, 'No active BerryCode module mounted');
      return activeScope.mod;
    },
    getRetainedBucket: () => {
      assert.ok(activeScope, 'No active BerryCode module mounted');
      return activeScope.mod.acquireRetainedState(activeScope.mod.name);
    },
    emit,
    visibleToolsFor: (agent) =>
      [...registeredTools.values()]
        .filter(({ def, options }) => (options?.when ?? def.when)?.(agent) === true)
        .map(({ def }) => def.name),
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    runExecuteBerryCommand: async (rawInput, execCtx, config) => {
      const mod = activeScope.mod;
      const bucket = mod.acquireRetainedState(mod.name);
      return mod.executeBerryCommand(
        rawInput,
        { sessionId: execCtx.sessionId, workspaceRoot: execCtx.workspaceRoot, agent: execCtx.agent },
        { state: bucket.state, service: activeScope.service, ...(config ? { config } : {}) },
      );
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    dispatchWriteTool: async (relPath, content, execCtx) => {
      const absPath = join(execCtx.workspaceRoot, relPath);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: absPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatchToolPipeline(exec, () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    disposeAsRemoval,
  };
}

// ============================================================================
// Main Demo Execution
// ============================================================================

ensureBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  GitWorkspaceEngine,
  recoverCrashNonDestructively,
  resolveSafePath,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

let sandbox = null;
let host = null;
let lastHostMod = null;
const exposedBugs = [];

try {
  sandbox = createFinancialCoreSandbox();
  const { repoRoot, cryptoOriginRoot, dshHome, childCommit, vendorSpecContent, seedMs } = sandbox;
  const hostConfig = { dshHome };

  console.log('Large-Project Demo #18: 2,000-File 10-Module Financial Core Platform');
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`Submodule repo : ${cryptoOriginRoot}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 2,000-File + Real Submodule Scale Benchmark
  // ==========================================================================
  stage(1, '2,000-File + Real 160000 Submodule Scale Benchmark');

  const trackedModuleFiles = gitSync(repoRoot, ['ls-files', 'modules']).split('\n').filter(Boolean);
  assert.equal(trackedModuleFiles.length, 2000, `Expected 2,000 tracked module files, got ${trackedModuleFiles.length}`);
  const trackedTotal = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean).length;
  assert.ok(trackedTotal >= 2003, `Expected >= 2003 tracked entries, got ${trackedTotal}`);

  const lsTreeSub = gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/crypto-spec']);
  assert.equal(lsTreeSub, `160000 commit ${childCommit}\tvendor/crypto-spec`);
  assert.ok(existsSync(join(repoRoot, '.gitmodules')));
  assert.ok(existsSync(join(repoRoot, 'vendor/crypto-spec/.git')));
  assert.equal(readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8'), vendorSpecContent);

  // 1a. verifyGitControlPlane passes with real 160000 submodule
  const cpCheck = await verifyGitControlPlane(repoRoot);
  assert.equal(cpCheck.ok, true, `verifyGitControlPlane failed: ${cpCheck.detail}`);
  assert.match(cpCheck.digest, /^[0-9a-f]{64}$/);

  // 1b. resolveSafePath detects nestedSubmodule boundary accurately
  const subSafe = resolveSafePath(repoRoot, 'vendor/crypto-spec/spec.mjs');
  assert.equal(subSafe.insideRepo, true);
  assert.equal(subSafe.nestedSubmodule, true);
  const normalSafe = resolveSafePath(repoRoot, 'modules/01-ledger/src/journal.mjs');
  assert.equal(normalSafe.insideRepo, true);
  assert.equal(normalSafe.nestedSubmodule, false);

  // 1c. O(dirty) capture + reconcile benchmark across 2,000 tracked files + submodule (< 400ms)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'modules/01-ledger/src/domain/rule-001.mjs';
  const benchOrig = readFileSync(join(repoRoot, benchRel), 'utf8');
  const runDirtyCycle = async (tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['modules/01-ledger/tests/journal.test.mjs']);
    writeFileSync(join(repoRoot, benchRel), `${benchOrig}// bench:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['modules/01-ledger/src/**'],
      lockedPaths: ['modules/01-ledger/tests/journal.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected benchmark cycle ok, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  await runDirtyCycle('warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(`iter-${i}`));
  }
  // Restore bench file to clean HEAD
  writeFileSync(join(repoRoot, benchRel), benchOrig, 'utf8');
  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  assert.ok(medianDirtyMs < perfBudget(400), `Expected O(dirty) median < 400ms on 2,000 files, got ${medianDirtyMs.toFixed(1)}ms`);

  // 1d. Crash-recovery rollback preserves 160000 submodule intact while restoring managed file
  const headBeforeRollback = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  const origJournal = readFileSync(join(repoRoot, 'modules/01-ledger/src/journal.mjs'), 'utf8');
  writeFileSync(join(repoRoot, 'modules/01-ledger/src/journal.mjs'), '// partial crash write\n', 'utf8');
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot,
    runId: 'run-submod-rollback-probe',
    state: 'EXECUTING',
    activeUnitId: 'u-s1-01',
    managedPaths: ['vendor/crypto-spec', 'modules/01-ledger/src/journal.mjs'],
    preRunWipPaths: [],
  });
  assert.match(recoveryPlan.crashRef ?? '', /^refs\/berrycode\/crash\/run-submod-rollback-probe\/\d+(?:-\d+)?$/);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), headBeforeRollback);
  assert.equal(readFileSync(join(repoRoot, 'modules/01-ledger/src/journal.mjs'), 'utf8'), origJournal);
  assert.ok(existsSync(join(repoRoot, 'vendor/crypto-spec/.git')), 'Submodule .git must survive crash rollback');
  assert.equal(readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8'), vendorSpecContent);

  // 1e. Probe GitWorkspaceEngine.reconcilePostDispatch on unauthorized out-of-band submodule tamper
  const subSnap = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
  writeFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'export const CRYPTO_SPEC_VERSION = "tampered";\n', 'utf8');
  writeFileSync(join(repoRoot, 'vendor/crypto-spec/injected.mjs'), 'export const injected = true;\n', 'utf8');
  const subReconcile = await gitEngine.reconcilePostDispatch({
    repoRoot,
    snapshot: subSnap,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['modules/**', 'vendor/**'],
    lockedPaths: [],
  });
  assert.equal(subReconcile.ok, false);
  assert.equal(subReconcile.controlPlaneTampered, false);
  assert.equal(subReconcile.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(String(subReconcile.detail).includes('R2_NESTED_SUBMODULE'));
  assert.ok(subReconcile.rolledBackPaths.includes('vendor/crypto-spec'));
  assert.equal(readFileSync(join(cryptoOriginRoot, 'spec.mjs'), 'utf8'), vendorSpecContent);

  // Check whether rollbackUnauthorized preserved or wiped the 160000 submodule directory on disk!
  const submoduleSurvivedReconcileRollback =
    existsSync(join(repoRoot, 'vendor/crypto-spec/.git')) &&
    existsSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs')) &&
    readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8') === vendorSpecContent &&
    !existsSync(join(repoRoot, 'vendor/crypto-spec/injected.mjs'));

  if (!submoduleSurvivedReconcileRollback) {
    const bugMsg =
      'packages/engines/src/git-workspace.ts:325-330 GitWorkspaceEngine.rollbackUnauthorized() calls fs.rmSync(fullPath, { recursive: true, force: true }) on tracked 160000 gitlink submodule directories (headType !== "blob" && st.isDirectory()) and then runs `git checkout -- vendor/crypto-spec` (which does not repopulate a submodule), wiping vendor/crypto-spec/.git and its checked-out working tree from disk instead of restoring inside the submodule.';
    exposedBugs.push(bugMsg);
    // Re-materialize the 160000 submodule so Stages 2-5 execute against the full intact submodule
    gitSync(repoRoot, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--force', 'vendor/crypto-spec']);
  }
  assert.ok(existsSync(join(repoRoot, 'vendor/crypto-spec/.git')));
  assert.equal(readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8'), vendorSpecContent);

  console.log(
    `Scale verified : 10 modules x 200 = ${trackedModuleFiles.length} module files (${trackedTotal} tracked) | seed=${(seedMs).toFixed(1)}ms`,
  );
  console.log(
    `Submodule 160000: vendor/crypto-spec (${childCommit.slice(0, 12)}) | verifyGitControlPlane=PASS | nestedSubmodule=true | crashRollback=INTACT`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 400ms across 5 cycles on 2,000 files)`,
  );
  console.log(
    `Submodule guard: reconcilePostDispatch=BLOCKED (R2_NESTED_SUBMODULE) | diskPreserved=${submoduleSurvivedReconcileRollback}`,
  );

  // ==========================================================================
  // Stage 2 — 3 Concurrent Sessions Contending on ONE 2,000-File Repo + Live Mid-Run Cordis HMR `replacement` Reload
  // ==========================================================================
  stage(2, '3 Concurrent Sessions Contending on ONE 2,000-File Repo + Live Mid-Run Cordis HMR Replacement');

  const hostModV1 = await importBuiltHost('v1');
  lastHostMod = hostModV1;
  const clientMod = loadBuiltClient();
  host = createMultiSessionCordisHost();
  await host.mountBuiltHost(hostModV1, hostConfig);
  host.mountBuiltClient(clientMod);

  const mkSessionCtx = (sessionId, agentId) => {
    const agent = { id: agentId, sessionId, parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);
    return { sessionId, workspaceRoot: repoRoot, agent };
  };
  const ctxA = mkSessionCtx('sess-fin-alpha', 'agent-fin-alpha');
  const ctxB = mkSessionCtx('sess-fin-beta', 'agent-fin-beta');
  const ctxC = mkSessionCtx('sess-fin-observer', 'agent-fin-observer');

  // 2a. Session A starts T3 UltraCode Run with $0.10 budget & 2h cap
  const startA = await host.runCommandHandler(
    'ultracode',
    'Deliver 10-module 2,000-file financial core settlement platform --budget 0.10 --hours 2',
    ctxA,
  );
  assert.equal(startA.ok, true, `Session A start failed: ${startA.text}`);
  assert.ok(startA.text.includes('Started T3 run'));
  assert.ok(startA.text.includes('budget=$0.1'));

  const bucketBefore = host.getRetainedBucket();
  const stateBefore = bucketBefore.state;
  const storeBefore = stateBefore.stores.get(repoRoot);
  assert.ok(storeBefore, 'Expected open SqliteStateStore for repoRoot');
  const activeRunA = storeBefore.getActiveRun(repoRoot);
  assert.ok(activeRunA, 'Expected active run for Session A');
  const runIdA = activeRunA.runId;

  // 2b. Session A runs T3 Preflight + Clarification + lock_plan (4 Slices: S-1 concrete + S-2..S-4 sketches)
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'pre-audit-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-fin-18',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '10-module 2,000-file financial core with vendor/crypto-spec 160000 submodule',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm canonical settlement hash owner and algorithm?' }],
        autoResolvedDecisions: [
          {
            topic: 'Unidirectional domain layers',
            decision: '01-ledger -> 10-reporting strict DAG enforced by .berrycode/arch-manifest.yaml',
            evidence: '.berrycode/arch-manifest.yaml:1',
          },
        ],
      }),
    };
  });

  const preflightRes = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, ctxA));
  assert.equal(preflightRes.ok, true, `preflight failed: ${JSON.stringify(preflightRes)}`);
  assert.equal(preflightRes.blockingQuestions.length, 1);

  // Human answers Q1 via ask_user/resolved event
  host.emit('session/event', {
    type: 'ask_user/resolved',
    sessionId: ctxA.sessionId,
    payload: {
      answers: [
        {
          id: 'Q1',
          answer: 'Use SHA-256 computeSettlementHash canonically owned by modules/06-settlement/src/settlement-hash.mjs',
        },
      ],
    },
  });

  const clarRes = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'record_clarification',
        items: [
          {
            reqId: 'CLAR-1',
            statement: 'Canonical SHA-256 computeSettlementHash owned by modules/06-settlement/src/settlement-hash.mjs',
          },
        ],
      },
      ctxA,
    ),
  );
  assert.equal(clarRes.ok, true, `record_clarification failed: ${JSON.stringify(clarRes)}`);
  assert.equal(clarRes.ultracodeClarified, true);

  const s1Ids = ['u-s1-01', 'u-s1-02', 'u-s1-03', 'u-s1-04'];
  const s2Ids = ['u-s2-01', 'u-s2-02', 'u-s2-03', 'u-s2-04'];
  const s3Ids = ['u-s3-01', 'u-s3-02', 'u-s3-03', 'u-s3-04'];
  const s4Ids = ['u-s4-01', 'u-s4-02', 'u-s4-03', 'u-s4-04'];

  const lockS1 = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: s1Ids.map((id) => ({
          reqId: UNIT_SPECS[id].reqId,
          kind: 'REQ',
          statement: UNIT_SPECS[id].statement,
        })),
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Core Ledger, Accounts, Pricing & FX (4 units)',
            reqIds: ['CLAR-1', ...s1Ids.map((id) => UNIT_SPECS[id].reqId)],
          },
          ...s1Ids.map((id, idx) => ({
            unitId: id,
            parentId: 'S-1',
            kind: 'task',
            seq: idx + 1,
            wave: idx === 0 ? 0 : 1,
            title: UNIT_SPECS[id].title,
            reqIds: idx === 0 ? ['CLAR-1', UNIT_SPECS[id].reqId] : [UNIT_SPECS[id].reqId],
            ...(idx === 1 ? { dependsOn: ['u-s1-01'] } : {}),
            allowedWriteGlobs: [`modules/${UNIT_SPECS[id].module}/src/**`],
          })),
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2 (Sketch): Clearing, Settlement, Risk & Compliance (4 units)',
            reqIds: s2Ids.map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            isSketch: true,
            title: 'Slice 3 (Sketch): Reconciliation, Reporting & Audit Controls (4 units)',
            reqIds: s3Ids.map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-4',
            kind: 'slice',
            seq: 4,
            isSketch: true,
            title: 'Slice 4 (Sketch): Multilateral Netting, Finality & Regulatory Pack (4 units)',
            reqIds: s4Ids.map((id) => UNIT_SPECS[id].reqId),
          },
        ],
        oracles: s1Ids.map((id, idx) => ({
          oracleId: UNIT_SPECS[id].oracleId,
          kind: 'unit',
          reqIds: idx === 0 ? ['CLAR-1', UNIT_SPECS[id].reqId] : [UNIT_SPECS[id].reqId],
          argv: [process.execPath, '--test', UNIT_SPECS[id].testPath],
          lockedTestPaths: [UNIT_SPECS[id].testPath],
          timeoutTier: 'fast_30s',
        })),
      },
      ctxA,
    ),
  );
  assert.equal(lockS1.ok, true, `lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);
  assert.equal(lockS1.state, 'EXECUTING');

  // Helper to execute a unit cleanly via dispatchWriteTool + submit_unit
  const executeUnitClean = async (unitId, execCtx, alreadyClaimed = false) => {
    const spec = UNIT_SPECS[unitId];
    if (!alreadyClaimed) {
      const claim = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId }, execCtx));
      assert.equal(claim.ok, true, `claim ${unitId} failed: ${JSON.stringify(claim)}`);
    }
    const wr = await host.dispatchWriteTool(spec.srcPath, spec.impl, execCtx);
    assert.equal(wr.isError, false, `write ${spec.srcPath} failed: ${wr.content}`);
    const sub = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId, summary: spec.title }, execCtx),
    );
    assert.equal(sub.ok, true, `submit ${unitId} failed: ${JSON.stringify(sub)}`);
    return sub;
  };

  // Complete u-s1-01 so workspaceTreeEpoch advances >= 1, then claim u-s1-02 (active unit across HMR!)
  const subS1_1 = await executeUnitClean('u-s1-01', ctxA);
  assert.equal(subS1_1.state, 'EXECUTING');

  const claimS1_2 = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-02' }, ctxA));
  assert.equal(claimS1_2.ok, true);

  // Also test host firewall pre-execute blocks unauthorized write to vendor/crypto-spec submodule during active run!
  const subToolBlock = await host.dispatchWriteTool(
    'vendor/crypto-spec/spec.mjs',
    'export const CRYPTO_SPEC_VERSION = "hijacked";\n',
    ctxA,
  );
  assert.equal(subToolBlock.isError, true, 'Expected host firewall to block write into vendor/crypto-spec');
  assert.ok(subToolBlock.content.includes('FIREWALL_BLOCKED'), `Expected FIREWALL_BLOCKED in block: ${subToolBlock.content}`);
  assert.match(subToolBlock.content, /R2_(?:ESCAPE|OUT_OF_LEASE)/, `Expected R2 violation in block: ${subToolBlock.content}`);
  assert.equal(readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8'), vendorSpecContent);

  // 2c. Contention checks BEFORE HMR: Session B blocked, Session C observes read-only status
  const contendB = await host.runExecuteBerryCommand('/berry "Hijack financial core ledger"', ctxB, hostConfig);
  assert.equal(contendB.ok, false, 'Expected Session B to be blocked while Session A owns run');
  assert.equal(contendB.code, 'RUN_LOCKED_BY_OTHER_SESSION');

  const statusC = await host.runCommandHandler('berry', 'status', ctxC);
  assert.equal(statusC.ok, true, `Session C status failed: ${statusC.text}`);
  assert.ok(statusC.text.includes(`run=${runIdA}`));
  assert.ok(statusC.text.includes('state=EXECUTING'));
  assert.ok(statusC.text.includes('tier=T3'));
  assert.ok(statusC.text.includes('sentinel=OK'));

  // Session isolation: only Session A sees latched BerryCode tools & active client Dock
  assert.deepEqual(host.visibleToolsFor(ctxA.agent).sort(), ['berry_plan', 'berry_recall', 'berry_step']);
  assert.deepEqual(host.visibleToolsFor(ctxB.agent), ['berry_plan']);
  assert.deepEqual(host.visibleToolsFor(ctxC.agent), ['berry_plan']);
  const dockABefore = host.renderBrowserDock(ctxA.sessionId);
  assert.ok(dockABefore && dockABefore.viewModel.visible === true);
  assert.equal(dockABefore.runId, runIdA);
  assert.equal(host.renderBrowserDock(ctxB.sessionId), null);
  assert.equal(host.renderBrowserDock(ctxC.sessionId), null);

  // Capture pre-HMR state snapshot
  const runBeforeHmr = storeBefore.runInShortTx((tx) => tx.getRun(runIdA));
  const eventsBeforeHmr = storeBefore.listEvents(runIdA);
  const lastHashBeforeHmr = eventsBeforeHmr.at(-1)?.eventHash;
  assert.equal(runBeforeHmr.activeUnitId, 'u-s1-02');
  assert.ok(runBeforeHmr.workspaceTreeEpoch >= 1, `Expected workspaceTreeEpoch >= 1 before HMR, got ${runBeforeHmr.workspaceTreeEpoch}`);

  // 2d. Trigger LIVE Mid-Run Cordis HMR `replacement` Reload!
  const hostModV2 = await importBuiltHost('v2-hmr-replacement');
  lastHostMod = hostModV2;
  assert.notEqual(hostModV2, hostModV1, 'Expected distinct ESM module instance for live HMR replacement');
  const hmrSwap = await host.triggerHmrReplacement(hostModV2, hostConfig);
  assert.equal(hmrSwap.unloadedToolCount, 0, 'Expected old scope tools to unwind cleanly during HMR swap');
  assert.equal(hmrSwap.unloadedCommandCount, 0, 'Expected old scope commands to unwind cleanly during HMR swap');
  assert.equal(hmrSwap.unloadedProjectionCount, 0, 'Expected old scope projections to unwind cleanly during HMR swap');

  // Verify seamless retention AFTER HMR replacement
  const bucketAfter = host.getRetainedBucket();
  const stateAfter = bucketAfter.state;
  const storeAfter = stateAfter.stores.get(repoRoot);
  assert.equal(stateAfter, stateBefore, 'HMR replacement must retain identical runtime state container');
  assert.equal(storeAfter, storeBefore, 'HMR replacement must retain identical open SqliteStateStore handle');
  assert.equal(storeAfter.assertIntegritySentinel().ok, true);

  const runAfterHmr = storeAfter.runInShortTx((tx) => tx.getRun(runIdA));
  const eventsAfterHmr = storeAfter.listEvents(runIdA);
  assert.equal(runAfterHmr.runId, runIdA);
  assert.equal(runAfterHmr.activeUnitId, runBeforeHmr.activeUnitId);
  assert.equal(runAfterHmr.workspaceTreeEpoch, runBeforeHmr.workspaceTreeEpoch);
  assert.equal(eventsAfterHmr.length, eventsBeforeHmr.length);
  assert.equal(eventsAfterHmr.at(-1)?.eventHash, lastHashBeforeHmr);
  assert.equal(verifyEventHashChain(eventsAfterHmr).ok, true);

  // Verify Session B STILL blocked & Session C STILL reads status & Dock STILL live after HMR
  const contendBAfterHmr = await host.runExecuteBerryCommand('/ultracode "Post-HMR takeover"', ctxB, hostConfig);
  assert.equal(contendBAfterHmr.ok, false, 'Session B must remain blocked after HMR replacement');
  if (contendBAfterHmr.code !== 'RUN_LOCKED_BY_OTHER_SESSION') {
    exposedBugs.push(
      `packages/dsh-host/src/commands.ts:132-135 mapStoreErr() uses \`err instanceof RunLockedError\` / \`err instanceof ControlPlaneTamperedError\`; after live Cordis HMR replacement reloads a fresh ESM module instance while retaining the pre-HMR SqliteStateStore handle, thrown RunLockedError from v1 fails \`instanceof\` in v2 and is misclassified as "${contendBAfterHmr.code}" instead of "RUN_LOCKED_BY_OTHER_SESSION" (text="${contendBAfterHmr.text}").`,
    );
  }
  const statusCAfterHmr = await host.runCommandHandler('berry', 'status', ctxC);
  assert.equal(statusCAfterHmr.ok, true);
  assert.ok(statusCAfterHmr.text.includes(`run=${runIdA}`));
  const dockAAfter = host.renderBrowserDock(ctxA.sessionId);
  assert.ok(dockAAfter && dockAAfter.runId === runIdA);

  console.log(
    `3-session lock : Session A owns ${runIdA} (T3) | Session B BLOCKED (RUN_LOCKED_BY_OTHER_SESSION) | Session C read-only status=OK`,
  );
  console.log(
    `Firewall submod: Session A write -> vendor/crypto-spec/spec.mjs BLOCKED (FIREWALL_BLOCKED) | submodule untouched`,
  );
  console.log(
    `Live Cordis HMR: replacement reload OK | sameStore=true | activeUnit=${runAfterHmr.activeUnitId} | epoch=${runAfterHmr.workspaceTreeEpoch} | events=${eventsAfterHmr.length}/${eventsBeforeHmr.length} (0 lost) | postHmrContendCode=${contendBAfterHmr.code} | dock=live`,
  );

  // ==========================================================================
  // Stage 3 — 16-Unit / 4-Slice UltraCode Execution + 6 Concurrent Compiled CLI WAL Readers
  // ==========================================================================
  stage(3, '16-Unit / 4-Slice UltraCode Execution + 6 Concurrent Compiled CLI WAL Readers');

  const reqEvidenceRef = new Map([
    ['CLAR-1', 'modules/06-settlement/src/settlement-hash.mjs:1'],
    ...Object.values(UNIT_SPECS).map((spec) => [spec.reqId, `${spec.srcPath}:1`]),
  ]);

  // Helper to close a slice via A1 `slice_closeout` and refine the next sketch slice
  const closeSliceAndRefineNext = async (completedSliceId, nextSliceId, completedReqIds, nextUnitIds) => {
    host.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
      const tag = `${completedSliceId}-${Date.now()}`;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-${tag}-1`, toolName: 'read', payload: { callId: `r-${tag}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-${tag}-2`, toolName: 'grep', payload: { callId: `g-${tag}` } });
      return {
        id: `wf-slice-closeout-${completedSliceId}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REFINE_NEXT_SLICE',
          requirementAudit: completedReqIds.map((reqId) => ({
            reqId,
            status: 'VERIFIED_100',
            evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1',
            gap: '',
          })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const a1 = parseJson(await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, ctxA));
    assert.equal(a1.ok, true, `A1 slice_closeout ${completedSliceId} failed: ${JSON.stringify(a1)}`);
    assert.equal(a1.verdict, 'REFINE_NEXT_SLICE');
    assert.equal(a1.state, 'SCOPING');

    const refineRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: nextSliceId,
          reqIds: nextUnitIds.map((id) => UNIT_SPECS[id].reqId),
          tasks: nextUnitIds.map((id, idx) => ({
            unitId: id,
            seq: idx + 1,
            wave: 1,
            title: UNIT_SPECS[id].title,
            reqIds: [UNIT_SPECS[id].reqId],
            allowedWriteGlobs: [`modules/${UNIT_SPECS[id].module}/src/**`],
          })),
          oracles: nextUnitIds.map((id) => ({
            oracleId: UNIT_SPECS[id].oracleId,
            kind: 'unit',
            reqIds: [UNIT_SPECS[id].reqId],
            argv: [process.execPath, '--test', UNIT_SPECS[id].testPath],
            lockedTestPaths: [UNIT_SPECS[id].testPath],
            timeoutTier: 'fast_30s',
          })),
        },
        ctxA,
      ),
    );
    assert.equal(refineRes.ok, true, `refine_sketch ${nextSliceId} failed: ${JSON.stringify(refineRes)}`);
    assert.equal(refineRes.tasksUpserted, 4);

    const lockNext = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: nextSliceId,
          reqs: nextUnitIds.map((id) => ({
            reqId: UNIT_SPECS[id].reqId,
            kind: 'REQ',
            statement: UNIT_SPECS[id].statement,
          })),
        },
        ctxA,
      ),
    );
    assert.equal(lockNext.ok, true, `lock_plan ${nextSliceId} failed: ${JSON.stringify(lockNext)}`);
    assert.equal(lockNext.state, 'EXECUTING');
  };

  // Finish Slice 1 remaining units: u-s1-02 (already claimed across HMR!), u-s1-03, u-s1-04
  await executeUnitClean('u-s1-02', ctxA, true);
  await executeUnitClean('u-s1-03', ctxA);
  const subS1_4 = await executeUnitClean('u-s1-04', ctxA);
  assert.equal(subS1_4.state, 'VERIFYING');

  const provenReqIds = ['CLAR-1', ...s1Ids.map((id) => UNIT_SPECS[id].reqId)];
  await closeSliceAndRefineNext('S-1', 'S-2', provenReqIds, s2Ids);
  console.log('Slice 1 -> S-2 : 4/4 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-2, 4 tasks) -> EXECUTING');

  // Slice 2: u-s2-01 (unidirectional layer violation catch!), u-s2-02 (canonical computeSettlementHash), u-s2-03 (canonical owner violation catch!), u-s2-04 (budget breaker + /berry resume!)
  // 3a-layer. Strict unidirectional layer violation catch on u-s2-01 (layer-05-clearing importing upward from 06-settlement)
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-01' }, ctxA)).ok, true);
  const badLayerSrc = [
    "import { computeSettlementHash } from '../../06-settlement/src/settlement-hash.mjs';",
    'export function buildClearingBatch(batchId, legs) {',
    '  return { batchId, legCount: legs.length, totalCents: computeSettlementHash(batchId, 0).length };',
    '}',
    '',
  ].join('\n');
  assert.equal((await host.dispatchWriteTool(UNIT_SPECS['u-s2-01'].srcPath, badLayerSrc, ctxA)).isError, false);
  const badLayerSubmit = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s2-01', summary: 'Attempt illegal upward layer import' },
      ctxA,
    ),
  );
  assert.equal(badLayerSubmit.ok, false, 'Expected strict unidirectional layer violation to block submit_unit');
  assert.equal(badLayerSubmit.code, 'ORACLE_FAILED');
  assert.ok(
    String(badLayerSubmit.detail).includes('Layer layer-05-clearing forbids import'),
    `Unexpected layer violation detail: ${badLayerSubmit.detail}`,
  );
  await executeUnitClean('u-s2-01', ctxA, true);
  console.log(
    'Layer guard    : CAUGHT illegal upward import 05-clearing -> 06-settlement (Layer layer-05-clearing forbids import) -> fixed -> PASS',
  );

  await executeUnitClean('u-s2-02', ctxA);

  // 3a. Canonical Owner Violation Catch on u-s2-03 (modules/07-risk/src/exposure.mjs duplicates computeSettlementHash!)
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-03' }, ctxA)).ok, true);
  const badOwnerSrc = [
    'export function computeSettlementHash(batchId, totalCents) {',
    '  return `${batchId}:${totalCents}`;',
    '}',
    'export function evaluateCounterpartyExposure(batchId, totalCents, limitCents) {',
    '  return { approved: totalCents <= limitCents, utilizationBps: 0, digest: computeSettlementHash(batchId, totalCents) };',
    '}',
    '',
  ].join('\n');
  assert.equal((await host.dispatchWriteTool(UNIT_SPECS['u-s2-03'].srcPath, badOwnerSrc, ctxA)).isError, false);
  const badOwnerSubmit = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s2-03', summary: 'Attempt duplicate computeSettlementHash export' },
      ctxA,
    ),
  );
  assert.equal(badOwnerSubmit.ok, false, 'Expected canonical owner violation to block submit_unit');
  assert.equal(badOwnerSubmit.code, 'ORACLE_FAILED');
  assert.ok(
    String(badOwnerSubmit.detail).includes('Canonical owner violation: computeSettlementHash belongs to modules/06-settlement/src/settlement-hash.mjs'),
    `Unexpected canonical violation detail: ${badOwnerSubmit.detail}`,
  );
  // Fix u-s2-03 to import canonical computeSettlementHash from 06-settlement
  await executeUnitClean('u-s2-03', ctxA, true);
  console.log(
    'Canonical owner: CAUGHT duplicate export computeSettlementHash in modules/07-risk/src/exposure.mjs -> fixed via canonical import -> PASS',
  );

  // 3b. Dollar Budget Circuit Breaker + /berry resume on u-s2-04 (--budget 0.10)
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-04' }, ctxA)).ok, true);
  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: ctxA.sessionId,
    usage: { uncachedInput: 1800, output: 400, cacheRead: 600, cacheWrite: 200, reasoningTokens: 777 },
    payload: { messageId: 'fin-budget-1', costUsd: 0.06 },
  });
  const midBudgetRun = storeAfter.runInShortTx((tx) => tx.getRun(runIdA));
  assert.equal(midBudgetRun.state, 'EXECUTING');
  assert.equal(midBudgetRun.spentTokens, 3000, '4-bucket meter must exclude reasoningTokens');

  host.emit('session/event', {
    type: 'assistant/message',
    sessionId: ctxA.sessionId,
    usage: { uncachedInput: 1200, output: 300, cacheRead: 400, cacheWrite: 100 },
    payload: { messageId: 'fin-budget-2', costUsd: 0.05 },
  });
  const pausedBudgetRun = storeAfter.runInShortTx((tx) => tx.getRun(runIdA));
  assert.equal(pausedBudgetRun.state, 'PAUSED');
  assert.equal(stateAfter.pauseReasons.get(runIdA), 'BUDGET_EXCEEDED');
  assert.ok(pausedBudgetRun.spentUsd >= 0.10);

  const resumeAfterBudget = await host.runCommandHandler('berry', 'resume', ctxA);
  assert.equal(resumeAfterBudget.ok, true, `Budget /berry resume failed: ${resumeAfterBudget.text}`);
  assert.ok(resumeAfterBudget.text.includes('PAUSED -> EXECUTING'), `Unexpected resume text: ${resumeAfterBudget.text}`);
  const subS2_4 = await executeUnitClean('u-s2-04', ctxA, true);
  assert.equal(subS2_4.state, 'VERIFYING');
  console.log(
    `Budget breaker : spend=$${pausedBudgetRun.spentUsd.toFixed(2)} >= $0.10 (tokens=${pausedBudgetRun.spentTokens}, 4-bucket) -> PAUSED (BUDGET_EXCEEDED) -> /berry resume (EXECUTING)`,
  );

  provenReqIds.push(...s2Ids.map((id) => UNIT_SPECS[id].reqId));
  await closeSliceAndRefineNext('S-2', 'S-3', provenReqIds, s3Ids);
  console.log('Slice 2 -> S-3 : 8/16 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-3, 4 tasks) -> EXECUTING');

  // 3c. Seed 1 active non-blocking debt note + spawn 6 PARALLEL compiled CLI WAL readers WHILE executing Slice 3!
  const debtRes = parseJson(
    await host.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'modules/09-reconciliation/src/matcher.mjs',
        title: 'Chunked reconciliation cursor',
        summary: 'Use streaming batch cursor when daily settlement volume exceeds 50k legs.',
        ceiling: 'batchLegs <= 50000',
        upgradePlan: 'Migrate matcher to async generator cursor in v2',
      },
      ctxA,
    ),
  );
  assert.equal(debtRes.ok, true, `record_debt failed: ${JSON.stringify(debtRes)}`);

  const cliMatrix = [['status'], ['status'], ['debt'], ['debt'], ['check'], ['check']];
  const tWalStart = performance.now();
  const walCliPromises = cliMatrix.map((cliArgs) => spawnCompiledCliAsync(cliArgs, repoRoot, dshHome));

  // Concurrently drive Slice 3's 4 real units + ruling notes WHILE all 6 compiled CLI readers run!
  for (const unitId of s3Ids) {
    await executeUnitClean(unitId, ctxA);
    const ruling = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'record_ruling',
          scopePath: UNIT_SPECS[unitId].srcPath,
          title: `Financial control ruling ${unitId}`,
          summary: `Verified ${unitId} under active 6-reader WAL concurrency.`,
        },
        ctxA,
      ),
    );
    assert.equal(ruling.ok, true);
  }

  const walCliResults = await Promise.all(walCliPromises);
  const walElapsedMs = Math.round(performance.now() - tWalStart);
  assert.equal(walCliResults.length, 6);

  let walTamperedCount = 0;
  let walBusyCount = 0;
  for (const res of walCliResults) {
    const label = `berrycode ${res.args.join(' ')}`;
    const combined = `${res.stdout}\n${res.stderr}`;
    if (/CONTROL_PLANE_TAMPERED/i.test(combined)) walTamperedCount += 1;
    if (/SQLITE_BUSY|database is locked|SQLITE_CORRUPT/i.test(combined)) walBusyCount += 1;
    assert.equal(res.signal, null, `${label} killed by signal ${res.signal}`);
    assert.equal(res.exitCode, 0, `${label} failed (exit=${res.exitCode}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    if (res.args[0] === 'status') {
      assert.ok(res.stdout.includes(`run=${runIdA}`), `${label} missing runId: ${res.stdout}`);
      assert.ok(res.stdout.includes('sentinel=PINNED@open'), `${label} missing sentinel=PINNED@open: ${res.stdout}`);
    } else if (res.args[0] === 'debt') {
      assert.ok(res.stdout.includes('Active debt ledger'), `${label} missing debt ledger: ${res.stdout}`);
    } else if (res.args[0] === 'check') {
      assert.ok(res.stdout.includes('BerryCode check (git): PASS'), `${label} failed check: ${res.stdout}`);
    }
  }
  assert.equal(walTamperedCount, 0, 'Zero CONTROL_PLANE_TAMPERED false positives allowed');
  assert.equal(walBusyCount, 0, 'Zero SQLITE_BUSY/SQLITE_CORRUPT allowed');

  console.log(
    `6x WAL readers : status(x2)+debt(x2)+check(x2) ALL 6 exit=0 in ${(walElapsedMs).toFixed(1)}ms | CONTROL_PLANE_TAMPERED=${walTamperedCount} | SQLITE_BUSY=${walBusyCount}`,
  );

  provenReqIds.push(...s3Ids.map((id) => UNIT_SPECS[id].reqId));
  await closeSliceAndRefineNext('S-3', 'S-4', provenReqIds, s4Ids);
  console.log('Slice 3 -> S-4 : 12/16 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-4, 4 tasks) -> EXECUTING');

  // Slice 4: complete final 4 units (u-s4-01..u-s4-04 -> 16/16 units!)
  for (const unitId of s4Ids) {
    await executeUnitClean(unitId, ctxA);
  }
  provenReqIds.push(...s4Ids.map((id) => UNIT_SPECS[id].reqId));

  const postS4Snap = storeAfter.runInShortTx((tx) => ({
    run: tx.getRun(runIdA),
    units: tx.listUnits(runIdA),
    oracles: tx.listOracles(runIdA),
  }));
  const doneTasks = postS4Snap.units.filter((u) => u.kind === 'task' && u.status === 'done');
  const provenOracles = postS4Snap.oracles.filter((o) => o.proofStatus === 'proven');
  assert.equal(doneTasks.length, 16, `Expected 16 done task units, got ${doneTasks.length}`);
  assert.equal(provenOracles.length, 16, `Expected 16 proven oracles, got ${provenOracles.length}`);
  assert.equal(postS4Snap.run.state, 'VERIFYING');
  console.log(
    `16-unit 4-slice: 4 slices (S-1..S-4) | ${doneTasks.length}/16 task units done | ${provenOracles.length}/16 real node --test oracles proven`,
  );

  // ==========================================================================
  // Stage 4 — Lawful Handoff to Session B After Session A P1–P4 Closeout (`IDLE`)
  // ==========================================================================
  stage(4, 'Lawful Handoff to Session B After Session A P1–P4 Closeout (IDLE)');

  // 4a. Session A runs A4 final_100pct assessment -> READY_FOR_100PCT_CLOSEOUT -> P1-P4 close -> IDLE / completed
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-a1', toolName: 'read', payload: { callId: 'fin-a-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-a2', toolName: 'grep', payload: { callId: 'fin-a-g1' } });
    return {
      id: 'wf-final-100pct-fin-18',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: provenReqIds.map((reqId) => ({
          reqId,
          status: 'VERIFIED_100',
          evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1',
          gap: '',
        })),
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssessA = parseJson(await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, ctxA));
  assert.equal(finalAssessA.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssessA)}`);
  assert.equal(finalAssessA.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(host.getActiveMod().isHostAttestedWorkflowId(stateAfter, runIdA, 'wf-final-100pct-fin-18'), true);

  const closeA = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: '10-module 2,000-file financial core verified 100% across 4 slices / 16 units with intact 160000 submodule.',
      },
      ctxA,
    ),
  );
  assert.equal(closeA.ok, true, `Session A close failed: ${JSON.stringify(closeA)}`);
  assert.equal(closeA.state, 'IDLE');
  assert.equal(closeA.outcome, 'completed');
  assert.equal(host.renderBrowserDock(ctxA.sessionId), null, 'Session A dock must hide after IDLE closeout');

  // 4b. Lawful handoff: Session B now acquires a clean T2 audit Run on the same 2,000-file repo!
  const startB = await host.runCommandHandler('berry', 'Post-settlement regulatory compliance audit', ctxB);
  assert.equal(startB.ok, true, `Session B lawful start failed: ${startB.text}`);
  assert.ok(startB.text.includes('Started T2 run'));

  const runRecordB = storeAfter.getActiveRun(repoRoot);
  assert.ok(runRecordB && runRecordB.runId !== runIdA);
  const runIdB = runRecordB.runId;
  assert.equal(runRecordB.tier, 2);
  assert.equal(runRecordB.ownerSessionId, ctxB.sessionId);

  const lockB = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: SESSION_B_AUDIT_SPEC.reqId,
            kind: 'REQ',
            statement: 'Implement buildPostSettlementAttestation in modules/10-reporting/src/post-audit.mjs',
          },
        ],
        units: [
          {
            unitId: SESSION_B_AUDIT_SPEC.unitId,
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement post-settlement compliance attestation',
            reqIds: [SESSION_B_AUDIT_SPEC.reqId],
            allowedWriteGlobs: ['modules/10-reporting/src/post-audit.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: SESSION_B_AUDIT_SPEC.oracleId,
            kind: 'unit',
            reqIds: [SESSION_B_AUDIT_SPEC.reqId],
            argv: [process.execPath, '--test', SESSION_B_AUDIT_SPEC.testPath],
            lockedTestPaths: [SESSION_B_AUDIT_SPEC.testPath],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      ctxB,
    ),
  );
  assert.equal(lockB.ok, true, `Session B lock_plan failed: ${JSON.stringify(lockB)}`);
  assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: SESSION_B_AUDIT_SPEC.unitId }, ctxB)).ok, true);
  assert.equal((await host.dispatchWriteTool(SESSION_B_AUDIT_SPEC.srcPath, SESSION_B_AUDIT_SPEC.impl, ctxB)).isError, false);
  const submitB = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: SESSION_B_AUDIT_SPEC.unitId, summary: 'Verified post-settlement attestation' },
      ctxB,
    ),
  );
  assert.equal(submitB.ok, true, `Session B submit failed: ${JSON.stringify(submitB)}`);
  const closeB = parseJson(
    await host.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Session B T2 post-settlement compliance audit completed cleanly.' },
      ctxB,
    ),
  );
  assert.equal(closeB.ok, true, `Session B close failed: ${JSON.stringify(closeB)}`);
  assert.equal(closeB.state, 'IDLE');
  assert.equal(closeB.outcome, 'completed');

  // 4c. Verify BOTH runs have unbroken SHA-256 event hash chains with >= 60 total events!
  const eventsA = storeAfter.listEvents(runIdA);
  const eventsB = storeAfter.listEvents(runIdB);
  const chainA = verifyEventHashChain(eventsA);
  const chainB = verifyEventHashChain(eventsB);
  const totalEvents = eventsA.length + eventsB.length;
  assert.equal(chainA.ok, true, `Session A event hash chain broken at ${chainA.brokenAtIndex}`);
  assert.equal(chainB.ok, true, `Session B event hash chain broken at ${chainB.brokenAtIndex}`);
  assert.ok(totalEvents >= 60, `Expected >= 60 total events across both runs, got ${totalEvents}`);

  // Also run PRAGMA integrity_check on the SQLite DB
  const roDb = new DatabaseSync(storeAfter.dbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `Session A close: ${runIdA} P1-P4 closeout -> state=${closeA.state} / ${closeA.outcome} | Dock=hidden`,
  );
  console.log(
    `Session B T2   : lawful handoff acquired ${runIdB} (T2) -> ${SESSION_B_AUDIT_SPEC.unitId} proven -> state=${closeB.state} / ${closeB.outcome}`,
  );
  console.log(
    `Hash chains    : runA(${eventsA.length} events)=VALID | runB(${eventsB.length} events)=VALID | total=${totalEvents} (>= 60) | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 5 — Compiled CLI `check` + `export --json --curia` + Real `check-docs.mjs --strict` (0 warnings) + Zero Pollution & Submodule Integrity Audit
  // ==========================================================================
  stage(5, 'Compiled CLI check + export --json --curia + Real check-docs.mjs --strict + Zero Pollution & Submodule Audit');

  const cliEnv = { ...process.env, DSH_HOME: dshHome };

  // 5a. Compiled CLI `berrycode check` (with hook forbidding node:sqlite load!)
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const cliCheck = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', forbidSqliteHook, CLI_BUNDLE, 'check'],
    { cwd: repoRoot, env: cliEnv, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
  assert.ok(cliCheck.stdout.includes('arch-manifest'));

  // 5b. Compiled CLI `berrycode status`
  const cliStatus = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'status'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE'));
  assert.ok(cliStatus.stdout.includes('sentinel=PINNED@open'));

  // 5c. Copy REAL .agents/tools/check-docs.mjs + run compiled CLI `berrycode export --json --curia`
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'export', '--json', '--curia'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliExport.status, 0, `CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
  assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
  assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

  // Also export Session A's 16-unit T3 run so both Curia archives pass check-docs.mjs --strict!
  const cliExportA = spawnSync(
    process.execPath,
    ['--no-warnings', CLI_BUNDLE, 'export', '--json', '--curia', '--run', runIdA],
    { cwd: repoRoot, env: cliEnv, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(cliExportA.status, 0, `CLI export --run ${runIdA} failed:\n${cliExportA.stdout}\n${cliExportA.stderr}`);
  const exportMetaA = JSON.parse(cliExportA.stdout);
  assert.equal(exportMetaA.eventChainValid, true);
  const exportedRunA = JSON.parse(readFileSync(exportMetaA.jsonPath, 'utf8'));
  assert.equal(exportedRunA.run.runId, runIdA);
  assert.equal(exportedRunA.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 16);
  assert.equal(exportedRunA.oracles.filter((o) => o.proofStatus === 'proven').length, 16);

  // 5d. Run REAL .agents/tools/check-docs.mjs --strict (0 warnings!)
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // 5e. Zero Pollution & Submodule Integrity Audit
  const sqliteInsideRepo = listSqliteFiles(repoRoot);
  assert.deepEqual(sqliteInsideRepo, [], `Zero SQLite files allowed inside repoRoot, found: ${sqliteInsideRepo.join(', ')}`);
  const finalLsTreeSub = gitSync(repoRoot, ['ls-tree', 'HEAD', 'vendor/crypto-spec']);
  assert.equal(finalLsTreeSub, `160000 commit ${childCommit}\tvendor/crypto-spec`);
  assert.ok(existsSync(join(repoRoot, 'vendor/crypto-spec/.git')));
  assert.equal(readFileSync(join(repoRoot, 'vendor/crypto-spec/spec.mjs'), 'utf8'), vendorSpecContent);
  assert.equal(readFileSync(join(cryptoOriginRoot, 'spec.mjs'), 'utf8'), vendorSpecContent);
  const subStatus = gitSync(join(repoRoot, 'vendor/crypto-spec'), ['status', '--porcelain']);
  assert.equal(subStatus, '', `Submodule working tree must be clean, got: ${subStatus}`);

  console.log(`CLI check      : exit=0 | zero node:sqlite | ${cliCheck.stdout.trim().split('\n')[0]}`);
  console.log(`CLI status     : exit=0 | ${cliStatus.stdout.trim()}`);
  console.log(
    `CLI export     : exit=0 | eventChainValid=true | runA(16 units/16 oracles)+runB exported | curia=repoRoot/.agents`,
  );
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(
    `Integrity audit: sqliteInRepo=0 | submodule(160000 ${childCommit.slice(0, 12)})=CLEAN | upstream=UNTOUCHED | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 10 modules/2000 files+160000 submodule | O(dirty)=${medianDirtyMs.toFixed(1)}ms | HMR=retained | 16 units/4 slices | 6x WAL CLI=0 errors | chains=${totalEvents} events | zero repo pollution | proves=financial core scales with HMR, WAL readers, and chains`,
  );
} finally {
  try {
    host?.disposeAsRemoval();
  } catch {
    /* ignore */
  }
  if (lastHostMod) {
    const map = globalThis[lastHostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(lastHostMod.name);
    bucket?.state?.disposeAllStores();
    map?.delete(lastHostMod.name);
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
