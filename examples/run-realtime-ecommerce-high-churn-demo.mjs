#!/usr/bin/env node
/**
 * Large-Project Demo #21: 3,000-File 12-Package High-Churn Real-Time E-Commerce Marathon
 * (Double Consecutive SIGKILL Crash Recovery + 25-Task 5-Slice UltraCode +
 * Standalone Unpacked `.tgz` Host<->CLI Interop on 3,000 Files).
 *
 * Run with: node examples/run-realtime-ecommerce-high-churn-demo.mjs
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
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const PACK_RELEASE_SCRIPT = resolve(REPO_ROOT, 'scripts/pack-release.mjs');
const HOST_PKG_JSON = resolve(REPO_ROOT, 'packages/dsh-host/package.json');
const CLI_PKG_JSON = resolve(REPO_ROOT, 'packages/cli/package.json');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');

const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const REUSE_CATALOG_MAX_BYTES = 1200;

// Assemble synthetic secrets dynamically so Dogfood Diff Guard stays 100% clean.
const SYNTH_SK = ['sk', 'ecom', '9988776655443322'].join('-');
const SYNTH_GH = ['ghp', 'EcomCrashDemoToken9876543210'].join('_');
const SYNTH_PEM_HDR = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
const SYNTH_PEM_FTR = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
const SYNTH_PEM_INLINE = `${SYNTH_PEM_HDR}MIIEDEMO9999${SYNTH_PEM_FTR}`;
const SYNTH_PEM_BLOCK = [SYNTH_PEM_HDR, 'MIIEowIBAAKCAQEADemoEcomHighChurnSecretPayload999999', SYNTH_PEM_FTR].join('\n');

const HUMAN_WIP_REL = 'notes/ecommerce-wip.txt';
const HUMAN_WIP_BODY = 'Human SRE checkout hotfix notes — must survive BOTH consecutive SIGKILL crashes untouched.\n';

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Enable bare Node TypeScript resolution ONLY for Stage 1 O(dirty) microbenchmark & hash-chain helper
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

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', ...args], {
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

function collectTreeEntries(rootDir) {
  const files = [];
  const dirs = [];
  const symlinks = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) symlinks.push(abs);
      else if (st.isDirectory()) {
        dirs.push(abs);
        walk(abs);
      } else {
        files.push(abs);
      }
    }
  };
  walk(rootDir);
  return { files, dirs, symlinks };
}

function hasPathSegment(rootDir, absPath, segment) {
  return relative(rootDir, absPath).split(sep).includes(segment);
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

function loadClassicClientBundle(bundlePath) {
  assert.ok(existsSync(bundlePath), `Missing unpacked client bundle: ${bundlePath}`);
  let loaded;
  runInNewContext(readFileSync(bundlePath, 'utf8'), {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loaded = entry;
        },
      },
    },
  });
  assert.equal(loaded?.id, 'dsh-berrycode', 'Expected unpacked client.js to register dsh-berrycode');
  return loaded.factory(() => {
    throw new Error('Unexpected external require in unpacked client.js');
  });
}

function assertZeroRuntimeDeps(pkgJsonPath) {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const map = pkg[field];
    if (!map) continue;
    assert.deepEqual(Object.keys(map), [], `Expected zero ${field} in ${pkgJsonPath}`);
  }
}

// ============================================================================
// 12-Package Real-Time E-Commerce Architecture & 25-Unit / 5-Slice Specs
// ============================================================================

const ECOMMERCE_DOMAINS = [
  '01-catalog',
  '02-inventory',
  '03-pricing',
  '04-promotions',
  '05-cart',
  '06-checkout',
  '07-payments',
  '08-fraud',
  '09-fulfillment',
  '10-shipping',
  '11-notifications',
  '12-settlement',
];

const FILES_PER_DOMAIN = 250; // 12 x 250 = 3,000 real tracked domain files
const IGNORED_CACHE_COUNT = 100;
const TARGET_COMMIT_COUNT = 50;

function buildArchManifestYaml() {
  const lines = ['# Real-Time E-Commerce 12-Package Architecture Manifest', 'layers:'];
  for (let i = 0; i < ECOMMERCE_DOMAINS.length; i += 1) {
    const dom = ECOMMERCE_DOMAINS[i];
    const forbidden = ECOMMERCE_DOMAINS.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${dom}`);
    lines.push(`    globs: ["domains/${dom}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeSettlementDigest: domains/12-settlement/src/settlement-digest.mjs');
  lines.push('public_api:');
  lines.push('  domains/12-settlement/src/settlement-digest.mjs: [computeSettlementDigest]');
  return `${lines.join('\n')}\n`;
}

function makeUnitTest(srcRelFromTest, fnName, testTitle, bodyLines) {
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { ${fnName} } from '${srcRelFromTest}';`,
    '',
    `test('${testTitle}', () => {`,
    ...bodyLines.map((l) => `  ${l}`),
    '});',
    '',
  ].join('\n');
}

const UNIT_SPECS = {
  // ---- Slice 1 (S-1): Catalog, Inventory & Base Pricing ----
  'u-s1-01': {
    sliceId: 'S-1', reqId: 'REQ-S1-01', oracleId: 'orc-s1-01', domain: '01-catalog',
    srcPath: 'domains/01-catalog/src/sku-normalizer.mjs',
    testPath: 'domains/01-catalog/tests/sku-normalizer.test.mjs',
    title: 'Normalize SKU codes in 01-catalog',
    statement: 'normalizeSkuCode must uppercase, trim, and hyphenate SKU codes in domains/01-catalog/src/sku-normalizer.mjs',
    stub: "export function normalizeSkuCode() { return ''; }\n",
    impl: [
      'export function normalizeSkuCode(raw) {',
      "  const cleaned = String(raw ?? '').trim().replace(/[\\s_]+/g, '-').toUpperCase();",
      "  if (!cleaned) throw new RangeError('SKU cannot be empty');",
      '  return cleaned;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/sku-normalizer.mjs', 'normalizeSkuCode', 'normalizes SKU codes', [
      "assert.equal(normalizeSkuCode('  shoe_air 01 '), 'SHOE-AIR-01');",
      "assert.throws(() => normalizeSkuCode('   '), RangeError);",
    ]),
  },
  'u-s1-02': {
    sliceId: 'S-1', reqId: 'REQ-S1-02', oracleId: 'orc-s1-02', domain: '01-catalog',
    srcPath: 'domains/01-catalog/src/catalog-index.mjs',
    testPath: 'domains/01-catalog/tests/catalog-index.test.mjs',
    title: 'Build normalized SKU catalog index in 01-catalog',
    statement: 'buildCatalogIndex must index active products by normalized SKU in domains/01-catalog/src/catalog-index.mjs',
    stub: 'export function buildCatalogIndex() { return {}; }\n',
    impl: [
      "import { normalizeSkuCode } from './sku-normalizer.mjs';",
      'export function buildCatalogIndex(items) {',
      '  const out = {};',
      '  for (const item of items) {',
      '    if (item.active === false) continue;',
      '    out[normalizeSkuCode(item.sku)] = { priceCents: item.priceCents, title: item.title };',
      '  }',
      '  return out;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/catalog-index.mjs', 'buildCatalogIndex', 'indexes active catalog SKUs', [
      "const idx = buildCatalogIndex([{ sku: 'bag_01', priceCents: 4900, title: 'Tote', active: true }, { sku: 'old_01', priceCents: 100, title: 'Old', active: false }]);",
      "assert.deepEqual(Object.keys(idx), ['BAG-01']);",
      "assert.equal(idx['BAG-01'].priceCents, 4900);",
    ]),
  },
  'u-s1-03': {
    sliceId: 'S-1', reqId: 'REQ-S1-03', oracleId: 'orc-s1-03', domain: '02-inventory',
    srcPath: 'domains/02-inventory/src/stock-ledger.mjs',
    testPath: 'domains/02-inventory/tests/stock-ledger.test.mjs',
    title: 'Reserve available inventory units in 02-inventory',
    statement: 'reserveStockUnits must atomically deduct stock or reject oversell in domains/02-inventory/src/stock-ledger.mjs',
    stub: 'export function reserveStockUnits() { return { reserved: false, remaining: 0 }; }\n',
    impl: [
      'export function reserveStockUnits(available, requested) {',
      '  if (!Number.isInteger(requested) || requested <= 0) throw new RangeError("invalid qty");',
      '  if (requested > available) return { reserved: false, remaining: available };',
      '  return { reserved: true, remaining: available - requested };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/stock-ledger.mjs', 'reserveStockUnits', 'prevents stock oversell', [
      'assert.deepEqual(reserveStockUnits(10, 4), { reserved: true, remaining: 6 });',
      'assert.deepEqual(reserveStockUnits(2, 5), { reserved: false, remaining: 2 });',
    ]),
  },
  'u-s1-04': {
    sliceId: 'S-1', reqId: 'REQ-S1-04', oracleId: 'orc-s1-04', domain: '02-inventory',
    srcPath: 'domains/02-inventory/src/replenishment.mjs',
    testPath: 'domains/02-inventory/tests/replenishment.test.mjs',
    title: 'Compute safety-stock reorder point in 02-inventory',
    statement: 'computeReorderPoint must compute lead-time demand plus safety buffer in domains/02-inventory/src/replenishment.mjs',
    stub: 'export function computeReorderPoint() { return 0; }\n',
    impl: [
      'export function computeReorderPoint(dailyVelocity, leadTimeDays, safetyBuffer) {',
      '  return Math.ceil(dailyVelocity * leadTimeDays) + Math.max(0, safetyBuffer);',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/replenishment.mjs', 'computeReorderPoint', 'calculates reorder point', [
      'assert.equal(computeReorderPoint(12.5, 4, 15), 65);',
    ]),
  },
  'u-s1-05': {
    sliceId: 'S-1', reqId: 'REQ-S1-05', oracleId: 'orc-s1-05', domain: '03-pricing',
    srcPath: 'domains/03-pricing/src/tiered-price.mjs',
    testPath: 'domains/03-pricing/tests/tiered-price.test.mjs',
    title: 'Compute volume-tiered unit pricing in 03-pricing',
    statement: 'computeTieredPriceCents must apply bulk tier discounts in domains/03-pricing/src/tiered-price.mjs',
    stub: 'export function computeTieredPriceCents() { return 0; }\n',
    impl: [
      'export function computeTieredPriceCents(qty, unitCents) {',
      '  const bps = qty >= 20 ? 8500 : qty >= 5 ? 9200 : 10000;',
      '  return Math.round((qty * unitCents * bps) / 10000);',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/tiered-price.mjs', 'computeTieredPriceCents', 'applies volume price tiers', [
      'assert.equal(computeTieredPriceCents(2, 1000), 2000);',
      'assert.equal(computeTieredPriceCents(5, 1000), 4600);',
      'assert.equal(computeTieredPriceCents(20, 1000), 17000);',
    ]),
  },

  // ---- Slice 2 (S-2): Regional Tax, Promotions & Shopping Cart ----
  'u-s2-01': {
    sliceId: 'S-2', reqId: 'REQ-S2-01', oracleId: 'orc-s2-01', domain: '03-pricing',
    srcPath: 'domains/03-pricing/src/tax-engine.mjs',
    testPath: 'domains/03-pricing/tests/tax-engine.test.mjs',
    title: 'Compute regional basis-point tax in 03-pricing',
    statement: 'applyRegionalTaxCents must compute tax and grand total in domains/03-pricing/src/tax-engine.mjs',
    stub: 'export function applyRegionalTaxCents() { return { taxCents: 0, totalCents: 0 }; }\n',
    impl: [
      'export function applyRegionalTaxCents(subtotalCents, taxBps) {',
      '  const taxCents = Math.round((subtotalCents * taxBps) / 10000);',
      '  return { taxCents, totalCents: subtotalCents + taxCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/tax-engine.mjs', 'applyRegionalTaxCents', 'calculates regional tax cents', [
      'assert.deepEqual(applyRegionalTaxCents(10000, 825), { taxCents: 825, totalCents: 10825 });',
    ]),
  },
  'u-s2-02': {
    sliceId: 'S-2', reqId: 'REQ-S2-02', oracleId: 'orc-s2-02', domain: '04-promotions',
    srcPath: 'domains/04-promotions/src/coupon-engine.mjs',
    testPath: 'domains/04-promotions/tests/coupon-engine.test.mjs',
    title: 'Evaluate capped coupon discount in 04-promotions',
    statement: 'evaluateCouponDiscount must enforce minimum spend and max cap in domains/04-promotions/src/coupon-engine.mjs',
    stub: 'export function evaluateCouponDiscount() { return 0; }\n',
    impl: [
      'export function evaluateCouponDiscount(subtotalCents, { minSpendCents, percentOff, maxCapCents }) {',
      '  if (subtotalCents < minSpendCents) return 0;',
      '  return Math.min(maxCapCents, Math.round((subtotalCents * percentOff) / 100));',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/coupon-engine.mjs', 'evaluateCouponDiscount', 'enforces coupon thresholds and cap', [
      'assert.equal(evaluateCouponDiscount(4000, { minSpendCents: 5000, percentOff: 20, maxCapCents: 1500 }), 0);',
      'assert.equal(evaluateCouponDiscount(10000, { minSpendCents: 5000, percentOff: 20, maxCapCents: 1500 }), 1500);',
    ]),
  },
  'u-s2-03': {
    sliceId: 'S-2', reqId: 'REQ-S2-03', oracleId: 'orc-s2-03', domain: '04-promotions',
    srcPath: 'domains/04-promotions/src/bundle-selector.mjs',
    testPath: 'domains/04-promotions/tests/bundle-selector.test.mjs',
    title: 'Select highest-savings promo bundle in 04-promotions',
    statement: 'selectBestBundleDeal must pick the highest eligible discount in domains/04-promotions/src/bundle-selector.mjs',
    stub: 'export function selectBestBundleDeal() { return null; }\n',
    impl: [
      'export function selectBestBundleDeal(itemCount, deals) {',
      '  const eligible = deals.filter((d) => itemCount >= d.minItems);',
      '  if (eligible.length === 0) return null;',
      '  return eligible.reduce((best, cur) => (cur.discountCents > best.discountCents ? cur : best));',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/bundle-selector.mjs', 'selectBestBundleDeal', 'picks best eligible bundle deal', [
      "const pick = selectBestBundleDeal(3, [{ id: 'B2', minItems: 2, discountCents: 400 }, { id: 'B3', minItems: 3, discountCents: 900 }, { id: 'B5', minItems: 5, discountCents: 2000 }]);",
      "assert.equal(pick?.id, 'B3');",
    ]),
  },
  'u-s2-04': {
    sliceId: 'S-2', reqId: 'REQ-S2-04', oracleId: 'orc-s2-04', domain: '05-cart',
    srcPath: 'domains/05-cart/src/cart-merger.mjs',
    testPath: 'domains/05-cart/tests/cart-merger.test.mjs',
    title: 'Merge duplicate cart SKU lines in 05-cart',
    statement: 'mergeCartLineItems must combine quantities per normalized SKU in domains/05-cart/src/cart-merger.mjs',
    stub: 'export function mergeCartLineItems() { return []; }\n',
    impl: [
      "import { normalizeSkuCode } from '../../01-catalog/src/sku-normalizer.mjs';",
      'export function mergeCartLineItems(lines) {',
      '  const map = new Map();',
      '  for (const l of lines) {',
      '    const sku = normalizeSkuCode(l.sku);',
      '    const prev = map.get(sku);',
      '    map.set(sku, { sku, qty: (prev?.qty ?? 0) + l.qty, unitCents: l.unitCents });',
      '  }',
      '  return [...map.values()];',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/cart-merger.mjs', 'mergeCartLineItems', 'merges duplicate SKU lines', [
      "const merged = mergeCartLineItems([{ sku: 'hat_1', qty: 1, unitCents: 1500 }, { sku: 'HAT-1', qty: 2, unitCents: 1500 }]);",
      "assert.deepEqual(merged, [{ sku: 'HAT-1', qty: 3, unitCents: 1500 }]);",
    ]),
  },
  'u-s2-05': {
    sliceId: 'S-2', reqId: 'REQ-S2-05', oracleId: 'orc-s2-05', domain: '05-cart',
    srcPath: 'domains/05-cart/src/cart-summary.mjs',
    testPath: 'domains/05-cart/tests/cart-summary.test.mjs',
    title: 'Summarize cart subtotal, discount & tax in 05-cart',
    statement: 'summarizeCartTotals must combine tiered pricing, coupon discount, and tax in domains/05-cart/src/cart-summary.mjs',
    stub: 'export function summarizeCartTotals() { return { subtotalCents: 0, discountCents: 0, taxCents: 0, totalCents: 0 }; }\n',
    impl: [
      "import { computeTieredPriceCents } from '../../03-pricing/src/tiered-price.mjs';",
      "import { applyRegionalTaxCents } from '../../03-pricing/src/tax-engine.mjs';",
      "import { evaluateCouponDiscount } from '../../04-promotions/src/coupon-engine.mjs';",
      'export function summarizeCartTotals(lines, coupon, taxBps) {',
      '  const subtotalCents = lines.reduce((sum, l) => sum + computeTieredPriceCents(l.qty, l.unitCents), 0);',
      '  const discountCents = coupon ? evaluateCouponDiscount(subtotalCents, coupon) : 0;',
      '  const taxed = applyRegionalTaxCents(Math.max(0, subtotalCents - discountCents), taxBps);',
      '  return { subtotalCents, discountCents, taxCents: taxed.taxCents, totalCents: taxed.totalCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/cart-summary.mjs', 'summarizeCartTotals', 'summarizes cart totals end to end', [
      'const res = summarizeCartTotals([{ qty: 5, unitCents: 2000 }], { minSpendCents: 5000, percentOff: 10, maxCapCents: 1000 }, 500);',
      'assert.deepEqual(res, { subtotalCents: 9200, discountCents: 920, taxCents: 414, totalCents: 8694 });',
    ]),
  },

  // ---- Slice 3 (S-3): Checkout, Payments & Fraud Gate (Double SIGKILL Crash on u-s3-03!) ----
  'u-s3-01': {
    sliceId: 'S-3', reqId: 'REQ-S3-01', oracleId: 'orc-s3-01', domain: '06-checkout',
    srcPath: 'domains/06-checkout/src/session-guard.mjs',
    testPath: 'domains/06-checkout/tests/session-guard.test.mjs',
    title: 'Validate checkout session expiry & currency in 06-checkout',
    statement: 'validateCheckoutSession must verify non-expired checkout sessions in domains/06-checkout/src/session-guard.mjs',
    stub: 'export function validateCheckoutSession() { return { ok: false, reason: "stub" }; }\n',
    impl: [
      'export function validateCheckoutSession(session, nowMs) {',
      '  if (!session || !session.id) return { ok: false, reason: "MISSING_SESSION" };',
      '  if (session.expiresAt <= nowMs) return { ok: false, reason: "SESSION_EXPIRED" };',
      '  if (!session.items || session.items.length === 0) return { ok: false, reason: "EMPTY_CART" };',
      '  return { ok: true, reason: "OK" };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/session-guard.mjs', 'validateCheckoutSession', 'validates checkout session state', [
      "assert.equal(validateCheckoutSession({ id: 'chk-1', expiresAt: 2000, items: [1] }, 1000).ok, true);",
      "assert.equal(validateCheckoutSession({ id: 'chk-1', expiresAt: 1000, items: [1] }, 1000).reason, 'SESSION_EXPIRED');",
    ]),
  },
  'u-s3-02': {
    sliceId: 'S-3', reqId: 'REQ-S3-02', oracleId: 'orc-s3-02', domain: '06-checkout',
    srcPath: 'domains/06-checkout/src/order-snapshot.mjs',
    testPath: 'domains/06-checkout/tests/order-snapshot.test.mjs',
    title: 'Build immutable checkout order snapshot in 06-checkout',
    statement: 'buildOrderSnapshot must freeze order lines and total cents in domains/06-checkout/src/order-snapshot.mjs',
    stub: 'export function buildOrderSnapshot() { return null; }\n',
    impl: [
      'export function buildOrderSnapshot(orderId, customerId, totalCents, lineCount) {',
      '  return Object.freeze({ orderId, customerId, totalCents, lineCount, status: "PENDING_AUTH" });',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/order-snapshot.mjs', 'buildOrderSnapshot', 'freezes immutable order snapshot', [
      "const snap = buildOrderSnapshot('ORD-9', 'CUST-1', 8694, 2);",
      'assert.equal(Object.isFrozen(snap), true);',
      "assert.equal(snap.status, 'PENDING_AUTH');",
    ]),
  },
  'u-s3-03': {
    sliceId: 'S-3', reqId: 'REQ-S3-03', oracleId: 'orc-s3-03', domain: '07-payments',
    srcPath: 'domains/07-payments/src/auth-hold.mjs',
    testPath: 'domains/07-payments/tests/auth-hold.test.mjs',
    title: 'Create idempotent payment auth hold in 07-payments',
    statement: 'createPaymentAuthHold must issue deterministic payment authorization holds in domains/07-payments/src/auth-hold.mjs',
    stub: 'export function createPaymentAuthHold() { return { authorized: false }; }\n',
    impl: [
      'export function createPaymentAuthHold(orderId, amountCents, idempotencyKey) {',
      '  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new RangeError("positive amount required");',
      '  return { authorized: true, holdId: `HOLD-${orderId}-${idempotencyKey}`, amountCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/auth-hold.mjs', 'createPaymentAuthHold', 'creates deterministic payment auth hold', [
      "const hold = createPaymentAuthHold('ORD-9', 8694, 'IK1');",
      "assert.deepEqual(hold, { authorized: true, holdId: 'HOLD-ORD-9-IK1', amountCents: 8694 });",
    ]),
  },
  'u-s3-04': {
    sliceId: 'S-3', reqId: 'REQ-S3-04', oracleId: 'orc-s3-04', domain: '07-payments',
    srcPath: 'domains/07-payments/src/payment-capture.mjs',
    testPath: 'domains/07-payments/tests/payment-capture.test.mjs',
    title: 'Capture authorized payment within hold limit in 07-payments',
    statement: 'captureAuthorizedPayment must enforce capture <= authorized amount in domains/07-payments/src/payment-capture.mjs',
    stub: 'export function captureAuthorizedPayment() { return { captured: false }; }\n',
    impl: [
      'export function captureAuthorizedPayment(hold, captureCents) {',
      '  if (!hold?.authorized || captureCents <= 0 || captureCents > hold.amountCents) {',
      '    return { captured: false, capturedCents: 0 };',
      '  }',
      '  return { captured: true, holdId: hold.holdId, capturedCents: captureCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/payment-capture.mjs', 'captureAuthorizedPayment', 'enforces auth hold ceiling on capture', [
      "assert.equal(captureAuthorizedPayment({ authorized: true, holdId: 'H1', amountCents: 5000 }, 4500).captured, true);",
      "assert.equal(captureAuthorizedPayment({ authorized: true, holdId: 'H1', amountCents: 5000 }, 6000).captured, false);",
    ]),
  },
  'u-s3-05': {
    sliceId: 'S-3', reqId: 'REQ-S3-05', oracleId: 'orc-s3-05', domain: '08-fraud',
    srcPath: 'domains/08-fraud/src/velocity-scorer.mjs',
    testPath: 'domains/08-fraud/tests/velocity-scorer.test.mjs',
    title: 'Score card velocity risk signals in 08-fraud',
    statement: 'scoreTransactionVelocity must compute bounded 0-100 risk score in domains/08-fraud/src/velocity-scorer.mjs',
    stub: 'export function scoreTransactionVelocity() { return 0; }\n',
    impl: [
      'export function scoreTransactionVelocity(txLastHour, newDevice, amountCents) {',
      '  let score = txLastHour * 15 + (newDevice ? 25 : 0) + (amountCents >= 100000 ? 30 : 0);',
      '  return Math.min(100, Math.max(0, score));',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/velocity-scorer.mjs', 'scoreTransactionVelocity', 'computes bounded velocity risk score', [
      'assert.equal(scoreTransactionVelocity(2, true, 50000), 55);',
      'assert.equal(scoreTransactionVelocity(8, true, 150000), 100);',
    ]),
  },

  // ---- Slice 4 (S-4): Fraud Decisions, Fulfillment & Shipping ----
  'u-s4-01': {
    sliceId: 'S-4', reqId: 'REQ-S4-01', oracleId: 'orc-s4-01', domain: '08-fraud',
    srcPath: 'domains/08-fraud/src/risk-decision.mjs',
    testPath: 'domains/08-fraud/tests/risk-decision.test.mjs',
    title: 'Map fraud risk score to APPROVE/REVIEW/BLOCK in 08-fraud',
    statement: 'decideRiskAction must classify scores into APPROVE, REVIEW, or BLOCK in domains/08-fraud/src/risk-decision.mjs',
    stub: "export function decideRiskAction() { return 'BLOCK'; }\n",
    impl: [
      'export function decideRiskAction(score) {',
      '  if (score >= 80) return "BLOCK";',
      '  if (score >= 45) return "REVIEW";',
      '  return "APPROVE";',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/risk-decision.mjs', 'decideRiskAction', 'classifies fraud risk thresholds', [
      "assert.equal(decideRiskAction(20), 'APPROVE');",
      "assert.equal(decideRiskAction(60), 'REVIEW');",
      "assert.equal(decideRiskAction(85), 'BLOCK');",
    ]),
  },
  'u-s4-02': {
    sliceId: 'S-4', reqId: 'REQ-S4-02', oracleId: 'orc-s4-02', domain: '09-fulfillment',
    srcPath: 'domains/09-fulfillment/src/warehouse-router.mjs',
    testPath: 'domains/09-fulfillment/tests/warehouse-router.test.mjs',
    title: 'Select nearest in-stock warehouse in 09-fulfillment',
    statement: 'allocateWarehouseRoute must pick lowest-distance warehouse with sufficient stock in domains/09-fulfillment/src/warehouse-router.mjs',
    stub: 'export function allocateWarehouseRoute() { return null; }\n',
    impl: [
      'export function allocateWarehouseRoute(warehouses, requiredQty) {',
      '  const ok = warehouses.filter((w) => w.stock >= requiredQty).sort((a, b) => a.distanceKm - b.distanceKm);',
      '  return ok[0]?.warehouseId ?? null;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/warehouse-router.mjs', 'allocateWarehouseRoute', 'routes to closest stocked warehouse', [
      "assert.equal(allocateWarehouseRoute([{ warehouseId: 'WH-A', stock: 1, distanceKm: 10 }, { warehouseId: 'WH-B', stock: 5, distanceKm: 40 }, { warehouseId: 'WH-C', stock: 8, distanceKm: 25 }], 4), 'WH-C');",
    ]),
  },
  'u-s4-03': {
    sliceId: 'S-4', reqId: 'REQ-S4-03', oracleId: 'orc-s4-03', domain: '09-fulfillment',
    srcPath: 'domains/09-fulfillment/src/pick-pack.mjs',
    testPath: 'domains/09-fulfillment/tests/pick-pack.test.mjs',
    title: 'Build sorted warehouse pick-pack manifest in 09-fulfillment',
    statement: 'buildPickPackManifest must sort picks by aisle and count units in domains/09-fulfillment/src/pick-pack.mjs',
    stub: 'export function buildPickPackManifest() { return { totalUnits: 0, picks: [] }; }\n',
    impl: [
      'export function buildPickPackManifest(items) {',
      '  const picks = [...items].sort((a, b) => a.aisle.localeCompare(b.aisle));',
      '  const totalUnits = picks.reduce((sum, p) => sum + p.qty, 0);',
      '  return { totalUnits, picks };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/pick-pack.mjs', 'buildPickPackManifest', 'sorts pick list by aisle', [
      "const m = buildPickPackManifest([{ aisle: 'C2', qty: 1 }, { aisle: 'A1', qty: 3 }]);",
      'assert.equal(m.totalUnits, 4);',
      "assert.equal(m.picks[0].aisle, 'A1');",
    ]),
  },
  'u-s4-04': {
    sliceId: 'S-4', reqId: 'REQ-S4-04', oracleId: 'orc-s4-04', domain: '10-shipping',
    srcPath: 'domains/10-shipping/src/carrier-rate.mjs',
    testPath: 'domains/10-shipping/tests/carrier-rate.test.mjs',
    title: 'Calculate parcel carrier rate by weight & zone in 10-shipping',
    statement: 'calculateCarrierRateCents must price weight + zone surcharge in domains/10-shipping/src/carrier-rate.mjs',
    stub: 'export function calculateCarrierRateCents() { return 0; }\n',
    impl: [
      'export function calculateCarrierRateCents(weightGrams, zone, express = false) {',
      '  const base = 499 + Math.ceil(weightGrams / 500) * 150 + zone * 75;',
      '  return express ? Math.round(base * 1.5) : base;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/carrier-rate.mjs', 'calculateCarrierRateCents', 'prices carrier shipping rates', [
      'assert.equal(calculateCarrierRateCents(1200, 2, false), 1099);',
      'assert.equal(calculateCarrierRateCents(1200, 2, true), 1649);',
    ]),
  },
  'u-s4-05': {
    sliceId: 'S-4', reqId: 'REQ-S4-05', oracleId: 'orc-s4-05', domain: '10-shipping',
    srcPath: 'domains/10-shipping/src/tracking-feed.mjs',
    testPath: 'domains/10-shipping/tests/tracking-feed.test.mjs',
    title: 'Format carrier tracking milestone feed in 10-shipping',
    statement: 'formatTrackingMilestone must normalize carrier status events in domains/10-shipping/src/tracking-feed.mjs',
    stub: 'export function formatTrackingMilestone() { return ""; }\n',
    impl: [
      'export function formatTrackingMilestone(carrier, trackingNo, status) {',
      '  return `[${String(carrier).toUpperCase()}] ${trackingNo}: ${String(status).toUpperCase()}`;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/tracking-feed.mjs', 'formatTrackingMilestone', 'formats carrier tracking status', [
      "assert.equal(formatTrackingMilestone('dhl', 'TRK-77', 'in_transit'), '[DHL] TRK-77: IN_TRANSIT');",
    ]),
  },

  // ---- Slice 5 (S-5): Notifications & Financial Settlement ----
  'u-s5-01': {
    sliceId: 'S-5', reqId: 'REQ-S5-01', oracleId: 'orc-s5-01', domain: '11-notifications',
    srcPath: 'domains/11-notifications/src/dispatch-alert.mjs',
    testPath: 'domains/11-notifications/tests/dispatch-alert.test.mjs',
    title: 'Render order dispatch notification payload in 11-notifications',
    statement: 'renderOrderDispatchAlert must compose order + tracking notice in domains/11-notifications/src/dispatch-alert.mjs',
    stub: 'export function renderOrderDispatchAlert() { return ""; }\n',
    impl: [
      "import { formatTrackingMilestone } from '../../10-shipping/src/tracking-feed.mjs';",
      'export function renderOrderDispatchAlert(orderId, carrier, trackingNo) {',
      '  return `Order ${orderId} dispatched -> ${formatTrackingMilestone(carrier, trackingNo, "DISPATCHED")}`;',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/dispatch-alert.mjs', 'renderOrderDispatchAlert', 'renders dispatch notification with tracking', [
      "assert.equal(renderOrderDispatchAlert('ORD-9', 'ups', '1Z99'), 'Order ORD-9 dispatched -> [UPS] 1Z99: DISPATCHED');",
    ]),
  },
  'u-s5-02': {
    sliceId: 'S-5', reqId: 'REQ-S5-02', oracleId: 'orc-s5-02', domain: '11-notifications',
    srcPath: 'domains/11-notifications/src/webhook-dedupe.mjs',
    testPath: 'domains/11-notifications/tests/webhook-dedupe.test.mjs',
    title: 'Deduplicate inbound order webhook events in 11-notifications',
    statement: 'dedupeWebhookEvents must keep first-seen event per eventId in domains/11-notifications/src/webhook-dedupe.mjs',
    stub: 'export function dedupeWebhookEvents() { return []; }\n',
    impl: [
      'export function dedupeWebhookEvents(events) {',
      '  const seen = new Set();',
      '  return events.filter((e) => { if (seen.has(e.eventId)) return false; seen.add(e.eventId); return true; });',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/webhook-dedupe.mjs', 'dedupeWebhookEvents', 'deduplicates webhook deliveries by eventId', [
      "assert.equal(dedupeWebhookEvents([{ eventId: 'E1' }, { eventId: 'E2' }, { eventId: 'E1' }]).length, 2);",
    ]),
  },
  'u-s5-03': {
    sliceId: 'S-5', reqId: 'REQ-S5-03', oracleId: 'orc-s5-03', domain: '12-settlement',
    srcPath: 'domains/12-settlement/src/merchant-payout.mjs',
    testPath: 'domains/12-settlement/tests/merchant-payout.test.mjs',
    title: 'Compute net merchant payout after marketplace fee in 12-settlement',
    statement: 'computeMerchantPayoutCents must deduct platform bps fee in domains/12-settlement/src/merchant-payout.mjs',
    stub: 'export function computeMerchantPayoutCents() { return { feeCents: 0, netCents: 0 }; }\n',
    impl: [
      'export function computeMerchantPayoutCents(grossCents, platformFeeBps) {',
      '  const feeCents = Math.round((grossCents * platformFeeBps) / 10000);',
      '  return { feeCents, netCents: grossCents - feeCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/merchant-payout.mjs', 'computeMerchantPayoutCents', 'calculates net merchant payout', [
      'assert.deepEqual(computeMerchantPayoutCents(10000, 290), { feeCents: 290, netCents: 9710 });',
    ]),
  },
  'u-s5-04': {
    sliceId: 'S-5', reqId: 'REQ-S5-04', oracleId: 'orc-s5-04', domain: '12-settlement',
    srcPath: 'domains/12-settlement/src/ledger-reconciler.mjs',
    testPath: 'domains/12-settlement/tests/ledger-reconciler.test.mjs',
    title: 'Reconcile captured payments vs merchant payouts in 12-settlement',
    statement: 'reconcileLedgerBatch must report exact variance between captured and settled cents in domains/12-settlement/src/ledger-reconciler.mjs',
    stub: 'export function reconcileLedgerBatch() { return { balanced: false, varianceCents: -1 }; }\n',
    impl: [
      'export function reconcileLedgerBatch(capturedCents, payoutCents, feeCents) {',
      '  const varianceCents = capturedCents - (payoutCents + feeCents);',
      '  return { balanced: varianceCents === 0, varianceCents };',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/ledger-reconciler.mjs', 'reconcileLedgerBatch', 'verifies zero-variance settlement batch', [
      'assert.deepEqual(reconcileLedgerBatch(10000, 9710, 290), { balanced: true, varianceCents: 0 });',
      'assert.deepEqual(reconcileLedgerBatch(10000, 9700, 290), { balanced: false, varianceCents: 10 });',
    ]),
  },
  'u-s5-05': {
    sliceId: 'S-5', reqId: 'REQ-S5-05', oracleId: 'orc-s5-05', domain: '12-settlement',
    srcPath: 'domains/12-settlement/src/settlement-digest.mjs',
    testPath: 'domains/12-settlement/tests/settlement-digest.test.mjs',
    title: 'Implement canonical computeSettlementDigest owner in 12-settlement',
    statement: 'computeSettlementDigest must deterministically SHA-256 hash settlement batches in domains/12-settlement/src/settlement-digest.mjs',
    stub: "export function computeSettlementDigest() { return ''; }\n",
    impl: [
      "import { createHash } from 'node:crypto';",
      'export function computeSettlementDigest(batchId, totalCents, currency = "USD") {',
      '  return createHash("sha256").update(`${batchId}|${totalCents}|${String(currency).toUpperCase()}`).digest("hex");',
      '}',
      '',
    ].join('\n'),
    test: makeUnitTest('../src/settlement-digest.mjs', 'computeSettlementDigest', 'produces deterministic SHA-256 digest', [
      "const d1 = computeSettlementDigest('SET-21', 9710, 'usd');",
      "const d2 = computeSettlementDigest('SET-21', 9710, 'USD');",
      'assert.equal(d1, d2);',
      'assert.match(d1, /^[0-9a-f]{64}$/);',
    ]),
  },
};

const SLICE_UNIT_IDS = {
  'S-1': ['u-s1-01', 'u-s1-02', 'u-s1-03', 'u-s1-04', 'u-s1-05'],
  'S-2': ['u-s2-01', 'u-s2-02', 'u-s2-03', 'u-s2-04', 'u-s2-05'],
  'S-3': ['u-s3-01', 'u-s3-02', 'u-s3-03', 'u-s3-04', 'u-s3-05'],
  'S-4': ['u-s4-01', 'u-s4-02', 'u-s4-03', 'u-s4-04', 'u-s4-05'],
  'S-5': ['u-s5-01', 'u-s5-02', 'u-s5-03', 'u-s5-04', 'u-s5-05'],
};

const ALL_UNIT_IDS = Object.values(SLICE_UNIT_IDS).flat();
assert.equal(ALL_UNIT_IDS.length, 25);

// ============================================================================
// Seed 3,000-File 12-Package High-Churn E-Commerce Temp Repo + 50 Commits
// ============================================================================

function createEcommerceSandbox() {
  const seedT0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-ecommerce-high-churn-demo-')));
  const releaseDir = join(root, 'release');
  const unpackDir = join(root, 'unpack');
  const hostUnpackDir = join(unpackDir, 'host');
  const cliUnpackDir = join(unpackDir, 'cli');
  const repoRoot = join(root, 'ecommerce-repo');
  const dshHome = join(root, 'dsh-home');

  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  // Root manifests & gitignore (100 ignored cache files live under .cache/)
  writeFileSync(join(repoRoot, '.gitignore'), '.cache/\n*.tmp.local\n', 'utf8');
  writeFileSync(
    join(repoRoot, 'package.json'),
    JSON.stringify({ name: 'realtime-ecommerce-platform', version: '1.0.0', type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  writeFileSync(
    join(repoRoot, 'README.md'),
    '# Real-Time E-Commerce 12-Package High-Churn Platform\n\n3,000 tracked domain files across 12 packages.\n',
    'utf8',
  );
  mkdirSync(join(repoRoot, '.berrycode'), { recursive: true });
  writeFileSync(join(repoRoot, '.berrycode/arch-manifest.yaml'), buildArchManifestYaml(), 'utf8');

  // Seed 25 unit stubs + tests into their respective domains
  const perDomainCount = new Map(ECOMMERCE_DOMAINS.map((d) => [d, 0]));
  for (const unitId of ALL_UNIT_IDS) {
    const spec = UNIT_SPECS[unitId];
    const srcAbs = join(repoRoot, spec.srcPath);
    const tstAbs = join(repoRoot, spec.testPath);
    mkdirSync(dirname(srcAbs), { recursive: true });
    mkdirSync(dirname(tstAbs), { recursive: true });
    writeFileSync(srcAbs, spec.stub, 'utf8');
    writeFileSync(tstAbs, spec.test, 'utf8');
    perDomainCount.set(spec.domain, (perDomainCount.get(spec.domain) ?? 0) + 2);
  }

  // Seed mixed CJK / spaces / brackets / binary assets + filler modules so EACH domain has EXACTLY 250 files
  const binaryPngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0xff, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01,
  ]);
  let specialAssetCount = 0;

  for (let dIdx = 0; dIdx < ECOMMERCE_DOMAINS.length; dIdx += 1) {
    const dom = ECOMMERCE_DOMAINS[dIdx];
    const domDir = join(repoRoot, 'domains', dom);
    const assetsDir = join(domDir, 'assets');
    const genDir = join(domDir, 'src/generated');
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(genDir, { recursive: true });

    // 4 special tracked assets per domain (48 total across 12 domains): CJK + spaces + brackets + binary NUL bytes
    writeFileSync(
      join(assetsDir, `商品目录 [v2] (${dom}).json`),
      JSON.stringify({ domain: dom, label: '热销清单 [实时]', seq: dIdx + 1 }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, `双十一 规则 [满减] (${dom}).txt`),
      `E-commerce high-churn ruleset for ${dom}: 支持中文路径、空格与方括号。\n`,
      'utf8',
    );
    writeFileSync(
      join(assetsDir, `支付回执 [凭证] (${dom}).bin`),
      Buffer.concat([binaryPngHeader, Buffer.from(`|${dom}|bin-1`, 'utf8')]),
    );
    writeFileSync(
      join(assetsDir, `shard snapshot [raw] (${dom}).bin`),
      Buffer.concat([binaryPngHeader, Buffer.from([0x00, dIdx + 1, 0xfe, 0xed])]),
    );
    // Write entity-001.mjs up front so 48 rapid high-churn commits cycle across all 12 domains quickly
    writeFileSync(
      join(genDir, 'entity-001.mjs'),
      `export const DOMAIN_${dIdx + 1}_ENTITY_001 = { domain: '${dom}', id: 1, rev: 1 };\n`,
      'utf8',
    );
    perDomainCount.set(dom, (perDomainCount.get(dom) ?? 0) + 5);
    specialAssetCount += 4;
  }

  // Create 100 ignored cache files under .cache/
  const cacheDir = join(repoRoot, '.cache');
  mkdirSync(cacheDir, { recursive: true });
  for (let i = 1; i <= IGNORED_CACHE_COUNT; i += 1) {
    const id = String(i).padStart(3, '0');
    writeFileSync(join(cacheDir, `hot-shard-${id}.cache`), `cache-shard=${id};ts=1700000000\n`, 'utf8');
  }

  // Init Git repo + 50 real high-churn commits (Commit 1 = core + CJK/binary assets, Commits 2..49 = 48 high-churn commits across 12 domains, Commit 50 = full 3,000-file scale expansion)
  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Berry E-Commerce Marathon']);
  gitSync(repoRoot, ['config', 'user.email', 'ecom-marathon@berrycode.local']);
  gitSync(repoRoot, ['config', 'core.quotepath', 'false']);
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['commit', '-m', 'chore: seed 12-package e-commerce core & CJK/brackets/binary assets']);

  for (let c = 2; c < TARGET_COMMIT_COUNT; c += 1) {
    const dIdx = (c - 2) % ECOMMERCE_DOMAINS.length;
    const dom = ECOMMERCE_DOMAINS[dIdx];
    const targetRel = `domains/${dom}/src/generated/entity-001.mjs`;
    writeFileSync(
      join(repoRoot, targetRel),
      `export const DOMAIN_${dIdx + 1}_ENTITY_001 = { domain: '${dom}', id: 1, rev: ${c} };\n`,
      'utf8',
    );
    gitSync(repoRoot, ['add', targetRel]);
    gitSync(repoRoot, ['commit', '-m', `chore(${dom}): high-churn snapshot #${c}`]);
  }

  // Expand remaining generated entities up to EXACTLY 250 tracked files per domain (3,000 total) in Commit #50
  for (let dIdx = 0; dIdx < ECOMMERCE_DOMAINS.length; dIdx += 1) {
    const dom = ECOMMERCE_DOMAINS[dIdx];
    const genDir = join(repoRoot, 'domains', dom, 'src/generated');
    const current = perDomainCount.get(dom) ?? 0;
    const needed = FILES_PER_DOMAIN - current;
    for (let i = 2; i <= needed + 1; i += 1) {
      const id = String(i).padStart(3, '0');
      writeFileSync(
        join(genDir, `entity-${id}.mjs`),
        `export const DOMAIN_${dIdx + 1}_ENTITY_${id} = { domain: '${dom}', id: ${i}, rev: ${TARGET_COMMIT_COUNT} };\n`,
        'utf8',
      );
    }
    perDomainCount.set(dom, current + needed);
  }
  gitSync(repoRoot, ['add', 'domains']);
  gitSync(repoRoot, ['commit', '-m', 'chore: scale 12 e-commerce domains to 3,000 tracked files (#50)']);

  const baseHeadSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  const seedMs = Math.round(performance.now() - seedT0);
  return {
    root,
    releaseDir,
    unpackDir,
    hostUnpackDir,
    cliUnpackDir,
    repoRoot,
    dshHome,
    baseHeadSha,
    specialAssetCount,
    seedMs,
  };
}

// ============================================================================
// Minimal Cordis-Compatible Host Harness for Standalone Unpacked Bundle
// ============================================================================

function createUnpackedCordisHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const projectionsMap = new Map();
  const agentsMap = new Map();
  const toolGuards = [];
  const cleanups = [];
  let mountedBrowserDock = null;
  let activeMod = null;
  let activeService = null;
  let tokenSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const emit = (ev, ...args) => {
    for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
  };

  const services = {
    agents: {
      get: (id) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid),
    },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-ecom-${Date.now()}`, objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: {
      register: (def) => {
        projectionsMap.set(def.key, def);
        return () => projectionsMap.delete(def.key);
      },
      appendPluginRecord: () => {},
    },
    commands: {
      register: (def) => {
        commandsMap.set(def.name, def);
        return () => commandsMap.delete(def.name);
      },
    },
    tools: {
      register: (def, options) => {
        toolsMap.set(def.name, { def, options });
        return () => toolsMap.delete(def.name);
      },
      guard: (fn) => {
        toolGuards.push(fn);
        return () => {
          const idx = toolGuards.indexOf(fn);
          if (idx >= 0) toolGuards.splice(idx, 1);
        };
      },
      get: (toolName) => toolsMap.get(toolName)?.def,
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
        const idx = cur ? cur.indexOf(fn) : -1;
        if (idx >= 0) cur.splice(idx, 1);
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
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
      }
    }
    const preListeners = [...(listeners.get('tools/pre-execute') ?? [])];
    let preIdx = 0;
    const runPre = async () => {
      const fn = preListeners[preIdx++];
      return fn ? fn(exec, runPre) : undefined;
    };
    const preDecision = await runPre();
    if (preDecision?.kind === 'deny') {
      return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }) };
    }
    const middlewares = [...(listeners.get('tools/execute') ?? [])];
    let idx = 0;
    const next = async () => (idx < middlewares.length ? middlewares[idx++](exec, next) : leaf());
    const result = await next();
    for (const fn of [...(listeners.get('tools/post-execute') ?? [])]) await fn(exec, result);
    return result;
  }

  return {
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit,
    mountUnpackedHost: (hostMod, config) => {
      activeMod = hostMod;
      activeService = hostMod.apply(ctx, config);
      return activeService;
    },
    mountUnpackedClient: (clientMod) => {
      const connection = {
        getSessionProjection: (sid, key) => (sid ? (projectionsMap.get(key)?.project(sid) ?? null) : null),
        sendCommand: () => {},
      };
      const conversation = {
        registerInputDock: (reg) => {
          mountedBrowserDock = reg;
          return () => {
            if (mountedBrowserDock === reg) mountedBrowserDock = null;
          };
        },
        submitCommand: () => {},
      };
      const clientServices = {
        connection,
        '@deepseek-ai/dsh-client-connection': connection,
        conversation,
        '@deepseek-ai/dsh-client-ui-conversation': conversation,
      };
      clientMod.apply({ connection, conversation, get: (k) => clientServices[k] });
    },
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getService: () => activeService,
    getState: () => activeMod.acquireRetainedState(activeMod.name).state,
    getMod: () => activeMod,
    runCommandHandler: async (cmdName, input, execCtx) => {
      const def = commandsMap.get(cmdName);
      assert.ok(def, `Command /${cmdName} not registered`);
      return def.handler({ sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, input, agent: execCtx.agent });
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = toolsMap.get(toolName);
      assert.ok(entry, `Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => entry.def.execute(args, exec));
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
      return dispatch(exec, () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    simulateSigkillTeardown: () => {
      if (activeMod) {
        emit('internal/plugin', {
          uid: null,
          callback: activeMod.apply,
          runtime: { callback: activeMod.apply },
          reason: 'removal',
        });
      }
      while (cleanups.length > 0) cleanups.pop()?.();
      if (activeMod) {
        const map = globalThis[activeMod.HMR_RETAINER_SYMBOL];
        const bucket = map?.get(activeMod.name);
        bucket?.state?.disposeAllStores();
        map?.delete(activeMod.name);
      }
      mountedBrowserDock = null;
      activeService = null;
    },
  };
}

// ============================================================================
// Main Demo Execution
// ============================================================================

const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const { ContextPrewarmerEngine, GitWorkspaceEngine, readTailRedacted, verifyGitControlPlane } = await import(
  pathToFileURL(ENGINES_ENTRY).href
);

let sandbox = null;
let host = null;
let lastHostMod = null;
const exposedBugs = [];

try {
  sandbox = createEcommerceSandbox();
  const {
    root,
    releaseDir,
    unpackDir,
    hostUnpackDir,
    cliUnpackDir,
    repoRoot,
    dshHome,
    baseHeadSha,
    specialAssetCount,
    seedMs,
  } = sandbox;

  assert.equal(root.startsWith(REPO_ROOT), false, 'Temp sandbox must live completely outside the monorepo');

  console.log('Large-Project Demo #21: 3,000-File 12-Package High-Churn Real-Time E-Commerce Marathon');
  console.log(`Temp Sandbox   : ${root}`);
  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 3,000-File Scale Benchmark & Standalone Unpacked Release Tarballs
  // ==========================================================================
  stage(1, '3,000-File Scale Benchmark & Standalone Unpacked Release Tarballs');

  const trackedDomainFiles = gitSync(repoRoot, ['ls-files', 'domains']).split('\n').filter(Boolean);
  assert.equal(trackedDomainFiles.length, 3000, `Expected 3,000 tracked domain files, got ${trackedDomainFiles.length}`);
  const commitCount = Number(gitSync(repoRoot, ['rev-list', '--count', 'HEAD']));
  assert.equal(commitCount, TARGET_COMMIT_COUNT, `Expected ${TARGET_COMMIT_COUNT} commits, got ${commitCount}`);
  const ignoredCacheFiles = readdirSync(join(repoRoot, '.cache')).filter((f) => f.endsWith('.cache'));
  assert.equal(ignoredCacheFiles.length, IGNORED_CACHE_COUNT);
  const ignoredGitEntries = gitSync(repoRoot, ['status', '--ignored', '--porcelain']).split('\n').filter((l) => l.startsWith('!!'));
  assert.ok(ignoredGitEntries.length >= 1, 'Expected .cache/ ignored in git status');
  assert.equal(specialAssetCount, 48, 'Expected 48 CJK/spaces/brackets/binary assets across 12 domains');

  // Verify git control plane & O(dirty) capture+reconcile median latency on 3,000 tracked files (< 450ms)
  const cpCheck = await verifyGitControlPlane(repoRoot);
  assert.equal(cpCheck.ok, true, `verifyGitControlPlane failed: ${cpCheck.detail}`);

  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'domains/01-catalog/src/generated/entity-002.mjs';
  const benchOrig = readFileSync(join(repoRoot, benchRel), 'utf8');
  const runDirtyCycle = async (tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['domains/01-catalog/tests/sku-normalizer.test.mjs']);
    writeFileSync(join(repoRoot, benchRel), `${benchOrig}// churn:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['domains/01-catalog/src/**'],
      lockedPaths: ['domains/01-catalog/tests/sku-normalizer.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `O(dirty) cycle failed: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };
  await runDirtyCycle('warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) dirtyLatencies.push(await runDirtyCycle(`iter-${i}`));
  writeFileSync(join(repoRoot, benchRel), benchOrig, 'utf8');
  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  assert.ok(medianDirtyMs < perfBudget(450), `Expected O(dirty) median < 450ms on 3,000 files, got ${medianDirtyMs.toFixed(1)}ms`);

  // Pack BOTH real release tarballs via scripts/pack-release.mjs --ignore-scripts
  const hostPkg = JSON.parse(readFileSync(HOST_PKG_JSON, 'utf8'));
  const cliPkg = JSON.parse(readFileSync(CLI_PKG_JSON, 'utf8'));
  assert.equal(hostPkg.version, cliPkg.version);
  const version = hostPkg.version;
  const releaseTag = `v${version}`;
  const hostTgzName = `dsh-berrycode-${version}.tgz`;
  const cliTgzName = `berrycode-cli-${version}.tgz`;

  const packProc = spawnSync(
    process.execPath,
    [PACK_RELEASE_SCRIPT, '--out', releaseDir, '--tag', releaseTag, '--ignore-scripts'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 25_000 },
  );
  assert.equal(packProc.status, 0, `pack-release.mjs failed:\n${packProc.stdout}\n${packProc.stderr}`);
  const packManifest = JSON.parse(packProc.stdout);
  assert.equal(packManifest.version, version);
  assert.deepEqual(packManifest.files.map((f) => f.name).sort(), [cliTgzName, hostTgzName].sort());

  // Verify OS SHA256SUMS.txt checksums
  const checksumCmd = process.platform === 'darwin' ? 'shasum' : 'sha256sum';
  const checksumArgs = process.platform === 'darwin' ? ['-a', '256', '-c', 'SHA256SUMS.txt'] : ['-c', 'SHA256SUMS.txt'];
  const checksumProc = spawnSync(checksumCmd, checksumArgs, { cwd: releaseDir, encoding: 'utf8', timeout: 15_000 });
  assert.equal(checksumProc.status, 0, `${checksumCmd} failed:\n${checksumProc.stdout}\n${checksumProc.stderr}`);
  assert.ok(checksumProc.stdout.includes(`${hostTgzName}: OK`));
  assert.ok(checksumProc.stdout.includes(`${cliTgzName}: OK`));

  // Extract BOTH tarballs outside monorepo and verify ZERO node_modules & ZERO symlinks
  mkdirSync(hostUnpackDir, { recursive: true });
  mkdirSync(cliUnpackDir, { recursive: true });
  execFileSync('tar', ['-xzf', join(releaseDir, hostTgzName), '-C', hostUnpackDir], { stdio: 'pipe', timeout: 15_000 });
  execFileSync('tar', ['-xzf', join(releaseDir, cliTgzName), '-C', cliUnpackDir], { stdio: 'pipe', timeout: 15_000 });

  const unpackTree = collectTreeEntries(unpackDir);
  assert.deepEqual(unpackTree.symlinks, [], 'Zero symlinks permitted in unpacked release tarballs');
  assert.equal(
    [...unpackTree.dirs, ...unpackTree.files].some((p) => hasPathSegment(unpackDir, p, 'node_modules')),
    false,
    'Zero node_modules permitted in unpacked release tarballs',
  );

  const unpackedHostIndex = join(hostUnpackDir, 'package', 'lib', 'index.js');
  const unpackedHostClient = join(hostUnpackDir, 'package', 'lib', 'client.js');
  const unpackedCliBin = join(cliUnpackDir, 'package', 'lib', 'bin.js');
  assert.ok(existsSync(unpackedHostIndex) && statSync(unpackedHostIndex).size > 0);
  assert.ok(existsSync(unpackedHostClient) && statSync(unpackedHostClient).size > 0);
  assert.ok(existsSync(unpackedCliBin) && statSync(unpackedCliBin).size > 0);
  assertZeroRuntimeDeps(join(hostUnpackDir, 'package', 'package.json'));
  assertZeroRuntimeDeps(join(cliUnpackDir, 'package', 'package.json'));

  // Boot the UNPACKED host & client directly on the 3,000-file repo
  let bootSeq = 0;
  const importUnpackedHost = async (tag) =>
    import(`${pathToFileURL(unpackedHostIndex).href}?demo21=${tag}-${++bootSeq}-${Date.now()}`);
  const unpackedClientMod = loadClassicClientBundle(unpackedHostClient);
  const hostMod1 = await importUnpackedHost('initial');
  lastHostMod = hostMod1;
  assert.equal(hostMod1.name, 'dsh-berrycode');
  assert.deepEqual(hostMod1.provide, ['berrycode']);

  const hostConfig = { dshHome };
  host = createUnpackedCordisHost();
  host.mountUnpackedHost(hostMod1, hostConfig);
  host.mountUnpackedClient(unpackedClientMod);

  const makeExecCtx = (sessionId, agentId) => {
    const agent = { id: agentId, sessionId, parentId: null, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);
    return { sessionId, workspaceRoot: repoRoot, agent };
  };
  let execCtx = makeExecCtx('sess-ecom-main', 'agent-ecom-main');

  console.log(
    `Scale verified : 12 domains x ${FILES_PER_DOMAIN} = ${trackedDomainFiles.length} tracked files | ${IGNORED_CACHE_COUNT} ignored cache | ${commitCount} commits | ${specialAssetCount} CJK/brackets/binary assets | seed=${(seedMs).toFixed(1)}ms`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 450ms across 5 cycles on 3,000 files)`,
  );
  console.log(
    `Release unpack : ${hostTgzName} + ${cliTgzName} (${releaseTag}) | SHA256=OK | node_modules=0 | symlinks=0 | booted outside monorepo`,
  );

  // ==========================================================================
  // Stage 2 — 25-Task / 5-Slice UltraCode Marathon (Slices 1..2 + Slice 3 Start)
  // ==========================================================================
  stage(2, '25-Task / 5-Slice UltraCode Marathon (5 Slices x 5 Units + L1 Reuse Catalog <= 1,200 B)');

  const startReply = await host.runCommandHandler(
    'ultracode',
    'Deliver 12-package 3,000-file real-time e-commerce marathon across 5 slices (25 units) --budget 25 --hours 4',
    execCtx,
  );
  assert.equal(startReply.ok, true, `UltraCode start failed: ${startReply.text}`);
  assert.ok(startReply.text.includes('Started T3 run'));

  const initialStore = host.getState().stores.get(repoRoot);
  assert.ok(initialStore && !initialStore.dbPath.startsWith(repoRoot), 'SQLite state.db must live outside repoRoot');
  const runId = initialStore.getActiveRun(repoRoot).runId;

  // Preflight (3-agent read-only workflow) + clarification
  host.setWorkflowHandler(async () => ({
    id: 'wf-ecom-preflight',
    agentsStarted: 3,
    result: Promise.resolve({
      codebaseSummary: '12-domain 3,000-file ESM e-commerce monorepo with node --test oracles.',
      candidateRequirements: ALL_UNIT_IDS.map((id) => ({
        id: UNIT_SPECS[id].reqId,
        kind: 'REQ',
        statement: UNIT_SPECS[id].statement,
        source: 'objective',
      })),
      autoResolvedDecisions: [{ topic: 'Oracle runner', decision: 'node --test', evidence: 'package.json:1' }],
      blockingQuestions: [],
    }),
  }));
  const preflightRes = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, execCtx));
  assert.equal(preflightRes.ok, true, `preflight failed: ${JSON.stringify(preflightRes)}`);

  const clarRes = parseJson(await host.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, execCtx));
  assert.equal(clarRes.ok, true);
  assert.equal(clarRes.ultracodeClarified, true);

  // lock_plan: all 25 reqs + Slice 1 concrete (5 tasks) + Slices 2..5 sketch + Slice 1 oracles
  const makeTaskDefs = (sliceId, seqOffset) =>
    SLICE_UNIT_IDS[sliceId].map((id, idx) => ({
      unitId: id,
      parentId: sliceId,
      kind: 'task',
      seq: seqOffset + idx + 1,
      wave: idx === 0 ? 0 : 1,
      title: UNIT_SPECS[id].title,
      reqIds: [UNIT_SPECS[id].reqId],
      allowedWriteGlobs: [UNIT_SPECS[id].srcPath],
    }));

  const makeOracleDefs = (sliceId) =>
    SLICE_UNIT_IDS[sliceId].map((id) => ({
      oracleId: UNIT_SPECS[id].oracleId,
      kind: 'unit',
      reqIds: [UNIT_SPECS[id].reqId],
      argv: [process.execPath, '--test', UNIT_SPECS[id].testPath],
      lockedTestPaths: [UNIT_SPECS[id].testPath],
      timeoutTier: 'fast_30s',
    }));

  const lockRes = parseJson(
    await host.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: SLICE_UNIT_IDS['S-1'].map((id) => ({ reqId: UNIT_SPECS[id].reqId, kind: 'REQ', statement: UNIT_SPECS[id].statement })),
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Catalog, Inventory & Base Pricing',
            reqIds: SLICE_UNIT_IDS['S-1'].map((id) => UNIT_SPECS[id].reqId),
          },
          ...makeTaskDefs('S-1', 10),
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2 (Sketch): Regional Tax, Promotions & Cart',
            reqIds: SLICE_UNIT_IDS['S-2'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            isSketch: true,
            title: 'Slice 3 (Sketch): Checkout, Payments & Fraud Gate',
            reqIds: SLICE_UNIT_IDS['S-3'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-4',
            kind: 'slice',
            seq: 4,
            isSketch: true,
            title: 'Slice 4 (Sketch): Fraud Rules, Fulfillment & Shipping',
            reqIds: SLICE_UNIT_IDS['S-4'].map((id) => UNIT_SPECS[id].reqId),
          },
          {
            unitId: 'S-5',
            kind: 'slice',
            seq: 5,
            isSketch: true,
            title: 'Slice 5 (Sketch): Notifications & Financial Settlement',
            reqIds: SLICE_UNIT_IDS['S-5'].map((id) => UNIT_SPECS[id].reqId),
          },
        ],
        oracles: makeOracleDefs('S-1'),
      },
      execCtx,
    ),
  );
  assert.equal(lockRes.ok, true, `lock_plan failed: ${JSON.stringify(lockRes)}`);
  assert.equal(lockRes.state, 'EXECUTING');

  // Record one active technical debt note via berry_recall so Stage 4 unpacked CLI `debt` verifies cross-process read
  const debtRes = parseJson(
    await host.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'domains/03-pricing/src/tax-engine.mjs',
        title: 'EU VAT nexus table placeholder',
        summary: 'Static basis-point tax table used during marathon; replace with live nexus lookup.',
        ceiling: 'max 1 static regional tax table',
        upgradePlan: 'Integrate dynamic tax-nexus adapter in Q4 release.',
      },
      execCtx,
    ),
  );
  assert.equal(debtRes.ok, true, `record_debt failed: ${JSON.stringify(debtRes)}`);

  const reuseCatalogSnapshots = [];
  const provenUnitIds = new Set();

  const executeUnit = async (unitId, alreadyClaimed = false) => {
    const spec = UNIT_SPECS[unitId];
    if (!alreadyClaimed) {
      const claim = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId }, execCtx));
      assert.equal(claim.ok, true, `claim_unit ${unitId} failed: ${JSON.stringify(claim)}`);
    }
    const wr = await host.dispatchWriteTool(spec.srcPath, spec.impl, execCtx);
    assert.equal(wr.isError, false, `write ${spec.srcPath} failed: ${wr.content}`);
    const sub = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId, summary: spec.title }, execCtx),
    );
    assert.equal(sub.ok, true, `submit_unit ${unitId} failed: ${JSON.stringify(sub)}`);
    assert.equal(sub.unitStatus, 'done');
    assert.equal(sub.receipts[0]?.ok, true);
    assert.ok((sub.receipts[0]?.passedCount ?? 0) >= 1);
    provenUnitIds.add(unitId);
    return sub;
  };

  const runSliceCloseoutAndRefine = async (doneSliceId, nextSliceId, seqOffset) => {
    let observedWfReuseCatalog;
    const verifiedReqList = [...provenUnitIds].map((id) => ({
      reqId: UNIT_SPECS[id].reqId,
      status: 'VERIFIED_100',
      evidenceRef: `${UNIT_SPECS[id].srcPath}:1`,
      gap: '',
    }));

    host.setWorkflowHandler(async (opts) => {
      assert.equal(opts.args?.checkpoint, 'slice_closeout');
      observedWfReuseCatalog = opts.args?.reuseCatalog;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-${doneSliceId}-1`, toolName: 'read', payload: { callId: `r-${doneSliceId}` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-${doneSliceId}-2`, toolName: 'grep', payload: { callId: `g-${doneSliceId}` } });
      return {
        id: `wf-closeout-${doneSliceId}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REFINE_NEXT_SLICE',
          requirementAudit: verifiedReqList,
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const closeout = parseJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx),
    );
    assert.equal(closeout.ok, true, `slice_closeout ${doneSliceId} failed: ${JSON.stringify(closeout)}`);
    assert.equal(closeout.verdict, 'REFINE_NEXT_SLICE', `Expected REFINE_NEXT_SLICE for ${doneSliceId}, got ${JSON.stringify(closeout)}`);
    assert.equal(closeout.state, 'SCOPING');

    const refine = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'refine_sketch',
          sliceId: nextSliceId,
          reqIds: SLICE_UNIT_IDS[nextSliceId].map((id) => UNIT_SPECS[id].reqId),
          tasks: makeTaskDefs(nextSliceId, seqOffset),
          oracles: makeOracleDefs(nextSliceId),
        },
        execCtx,
      ),
    );
    assert.equal(refine.ok, true, `refine_sketch ${nextSliceId} failed: ${JSON.stringify(refine)}`);
    assert.equal(refine.tasksUpserted, 5);

    const lockNext = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: nextSliceId,
          reqs: SLICE_UNIT_IDS[nextSliceId].map((id) => ({
            reqId: UNIT_SPECS[id].reqId,
            kind: 'REQ',
            statement: UNIT_SPECS[id].statement,
          })),
        },
        execCtx,
      ),
    );
    assert.equal(lockNext.ok, true, `lock_plan ${nextSliceId} failed: ${JSON.stringify(lockNext)}`);
    assert.equal(lockNext.state, 'EXECUTING');

    const catalog = host.getState().reuseCatalogs.get(runId) ?? '';
    const catalogBytes = Buffer.byteLength(catalog, 'utf8');
    assert.ok(catalogBytes > 0, `Expected non-empty L1 Reuse Catalog after ${doneSliceId} -> ${nextSliceId}`);
    assert.ok(
      catalogBytes <= REUSE_CATALOG_MAX_BYTES,
      `L1 Reuse Catalog exceeded ${REUSE_CATALOG_MAX_BYTES} B after ${nextSliceId}: ${catalogBytes} B`,
    );
    reuseCatalogSnapshots.push({ slice: nextSliceId, bytes: catalogBytes, lines: catalog.split('\n').length });
    return { closeout, refine, lockNext, catalogBytes, observedWfReuseCatalog };
  };

  // Execute Slice 1 (5/5 units) -> A1 slice_closeout -> refine_sketch(S-2)
  for (const id of SLICE_UNIT_IDS['S-1']) await executeUnit(id);
  const s1ToS2 = await runSliceCloseoutAndRefine('S-1', 'S-2', 20);
  console.log(`Slice 1 -> S-2 : 5/5 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-2) | L1 Catalog=${s1ToS2.catalogBytes}B <= ${REUSE_CATALOG_MAX_BYTES}B`);

  // Execute Slice 2 (5/5 units) -> A1 slice_closeout -> refine_sketch(S-3)
  for (const id of SLICE_UNIT_IDS['S-2']) await executeUnit(id);
  const s2ToS3 = await runSliceCloseoutAndRefine('S-2', 'S-3', 30);
  assert.ok(typeof s2ToS3.observedWfReuseCatalog === 'string' && s2ToS3.observedWfReuseCatalog.length > 0, 'Expected cached reuseCatalog passed into S-2 slice_closeout');
  console.log(`Slice 2 -> S-3 : 10/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-3) | L1 Catalog=${s2ToS3.catalogBytes}B <= ${REUSE_CATALOG_MAX_BYTES}B`);

  // Start Slice 3: finish u-s3-01 & u-s3-02, then claim u-s3-03 before injecting Double Consecutive SIGKILL Crashes!
  await executeUnit('u-s3-01');
  await executeUnit('u-s3-02');
  const claimS3_3 = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s3-03' }, execCtx));
  assert.equal(claimS3_3.ok, true);

  // ==========================================================================
  // Stage 3 — Double Consecutive Mid-Run SIGKILL Crash Recovery (Wave 73 Bug 6 Proof!)
  // ==========================================================================
  stage(3, 'Double Consecutive Mid-Run SIGKILL Crash Recovery (Wave 73 Bug 6 Proof)');

  const targetRel = UNIT_SPECS['u-s3-03'].srcPath;
  const targetAbs = join(repoRoot, targetRel);
  const targetBaseline = UNIT_SPECS['u-s3-03'].stub;
  const wipAbs = join(repoRoot, HUMAN_WIP_REL);
  const indexLockAbs = join(repoRoot, '.git', 'index.lock');

  // Create unmanaged human WIP file outside allowedWriteGlobs
  mkdirSync(dirname(wipAbs), { recursive: true });
  writeFileSync(wipAbs, HUMAN_WIP_BODY, 'utf8');

  // Record synthetic secret-bearing pre-crash ruling events + crash log (redacted during recovery briefing)
  const rSecret1 = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: targetRel,
        title: `Pre-crash auth trace key=${SYNTH_SK}`,
        summary: `Captured synthetic token ${SYNTH_GH} before SIGKILL #1`,
      },
      execCtx,
    ),
  );
  assert.equal(rSecret1.ok, true);

  const rSecret2 = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: targetRel,
        title: `PEM trace ${SYNTH_PEM_INLINE}`,
        summary: 'Captured synthetic PEM before SIGKILL #1',
      },
      execCtx,
    ),
  );
  assert.equal(rSecret2.ok, true);

  const crashLogDir = join(dshHome, 'berrycode', 'logs');
  const crashLogPath = join(crashLogDir, `${runId}.log`);
  mkdirSync(crashLogDir, { recursive: true });
  writeFileSync(
    crashLogPath,
    `[FATAL] SIGKILL mid-Slice-3 u-s3-03; auth=${SYNTH_SK}; gh=${SYNTH_GH}\n${SYNTH_PEM_BLOCK}\n`,
    'utf8',
  );
  const redactedCrashTail = readTailRedacted(crashLogPath, 4096);
  assert.ok(redactedCrashTail.includes('[REDACTED]'), 'Expected readTailRedacted to redact crash log secrets');
  assert.equal(redactedCrashTail.includes(SYNTH_SK), false);
  assert.equal(redactedCrashTail.includes(SYNTH_GH), false);
  assert.equal(redactedCrashTail.includes('MIIEowIBAAK'), false);

  // Helper to inject a mid-EXECUTING SIGKILL crash and perform cold unpacked-host restart + /berry resume
  const injectCrashAndColdResume = async (crashNum, lockAgeMin) => {
    const preStore = host.getState().stores.get(repoRoot);
    assert.ok(preStore, `Expected open store before crash #${crashNum}`);
    // 1) Corrupt managed file for active unit u-s3-03
    writeFileSync(targetAbs, `export const SIGKILL_CORRUPTION_${crashNum} = true;\n// truncated write...\n`, 'utf8');
    // 2) Create stale .git/index.lock backdated beyond STALE_LOCK_AGE_MS
    writeFileSync(indexLockAbs, '999999\n', 'utf8');
    const staleDate = new Date(Date.now() - lockAgeMin * 60_000);
    utimesSync(indexLockAbs, staleDate, staleDate);
    // 3) Expire run lease while state remains EXECUTING, then simulate cold SIGKILL teardown
    preStore.updateRunFields(runId, { leaseExpiresAt: Date.now() - 10_000 });
    assert.equal(preStore.runInShortTx((tx) => tx.getRun(runId))?.state, 'EXECUTING');
    host.simulateSigkillTeardown();

    // Cold restart with fresh unpacked host module instance
    const freshMod = await importUnpackedHost(`recovery-${crashNum}`);
    lastHostMod = freshMod;
    host = createUnpackedCordisHost();
    host.mountUnpackedHost(freshMod, hostConfig);
    host.mountUnpackedClient(unpackedClientMod);
    execCtx = makeExecCtx(`sess-ecom-rec-${crashNum}`, `agent-ecom-rec-${crashNum}`);

    let seenWfArgs = null;
    host.setWorkflowHandler(async (opts) => {
      assert.equal(opts.args?.checkpoint, 'recovery');
      seenWfArgs = opts.args;
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-rec${crashNum}-1`, toolName: 'read', payload: { callId: `rec${crashNum}-r` } });
      host.emit('session/event', { type: 'tool/executed', agentId: `aud-rec${crashNum}-2`, toolName: 'grep', payload: { callId: `rec${crashNum}-g` } });
      return {
        id: `wf-a4-recovery-${crashNum}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'CONTINUE',
          // IDENTICAL requirementAudit gap across BOTH crashes to prove Wave 73 Bug 6 fix prevents false duplicateGap!
          requirementAudit: [
            {
              reqId: 'REQ-S3-03',
              status: 'PARTIAL',
              evidenceRef: `${targetRel}:1`,
              gap: 'u-s3-03 payment auth hold not yet completed',
            },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: false, blockingFindings: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const resumeRes = await host.runCommandHandler('berry', 'resume', execCtx);
    assert.equal(resumeRes.ok, true, `Cold /berry resume #${crashNum} failed: ${resumeRes.text}`);
    assert.ok(resumeRes.text.includes('EXECUTING -> PAUSED -> EXECUTING'), `Expected recovery transition in: ${resumeRes.text}`);

    const jsonIdx = resumeRes.text.indexOf('{');
    assert.ok(jsonIdx >= 0, `Expected JSON payload in resume #${crashNum} output`);
    const payload = JSON.parse(resumeRes.text.slice(jsonIdx));
    const { briefing, assessment } = payload;

    assert.match(briefing.crashRef, /^refs\/berrycode\/crash\//);
    const crashRefSha = gitSync(repoRoot, ['rev-parse', '--verify', briefing.crashRef]);
    assert.match(crashRefSha, /^[0-9a-f]{40}$/);
    assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), baseHeadSha, 'HEAD must remain unchanged across crash recovery');
    assert.equal(existsSync(indexLockAbs), false, 'Stale .git/index.lock must be cleared');
    assert.equal(readFileSync(targetAbs, 'utf8'), targetBaseline, 'Corrupted managed file must be restored to baseline');
    assert.equal(readFileSync(wipAbs, 'utf8'), HUMAN_WIP_BODY, 'Human WIP file must remain completely intact');
    assert.ok(briefing.restoredPaths.includes(targetRel));

    const briefingJson = JSON.stringify(briefing);
    const briefingBytes = Buffer.byteLength(briefingJson, 'utf8');
    assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `RecoveryBriefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);
    assert.equal(briefingJson.includes(SYNTH_SK), false, 'SYNTH_SK leaked into RecoveryBriefing');
    assert.equal(briefingJson.includes(SYNTH_GH), false, 'SYNTH_GH leaked into RecoveryBriefing');
    assert.equal(briefingJson.includes('MIIEDEMO'), false, 'PEM leaked into RecoveryBriefing');

    assert.equal(assessment.ok, true);
    assert.equal(assessment.mode, 'workflow');

    const postStore = host.getState().stores.get(repoRoot);
    const postRun = postStore.runInShortTx((tx) => tx.getRun(runId));
    const summary = host.getService().getActiveRunSummary(execCtx.sessionId);
    assert.equal(postRun.state, 'EXECUTING', `Crash #${crashNum}: expected state=EXECUTING, got ${postRun.state}`);
    assert.equal(postRun.remediationRounds, 0, `Crash #${crashNum}: expected remediationRounds=0, got ${postRun.remediationRounds}`);
    assert.equal(summary?.pauseReason ?? null, null, `Crash #${crashNum}: unexpected pauseReason=${summary?.pauseReason}`);

    return { briefing, briefingBytes, assessment, crashRefSha, postRun, seenWfArgs };
  };

  // Crash #1 -> Cold /berry resume #1 (advisory A4 recovery #1, remediationRounds === 0)
  const rec1 = await injectCrashAndColdResume(1, 5);

  // Check whether cold /berry resume rehydrated in-memory state.reuseCatalogs from SQLite shared_primitive notes!
  const storeAfterRec1 = host.getState().stores.get(repoRoot);
  const persistedPrimitives = storeAfterRec1.listLedgerNotes(repoRoot, 'shared_primitive').filter((n) => n.status === 'active');
  const inMemCatalogAfterRec1 = host.getState().reuseCatalogs.get(runId);

  // IMMEDIATE Crash #2 BEFORE finishing u-s3-03 -> Cold /berry resume #2 (Wave 73 Bug 6 Proof!)
  const rec2 = await injectCrashAndColdResume(2, 6);
  assert.notEqual(rec2.briefing.crashRef, rec1.briefing.crashRef, 'Second crash must preserve a distinct crashRef');

  // Verify Slices 1-2 & u-s3-01/02 completed files survived BOTH consecutive SIGKILL crashes untouched!
  for (const prevId of [...SLICE_UNIT_IDS['S-1'], ...SLICE_UNIT_IDS['S-2'], 'u-s3-01', 'u-s3-02']) {
    assert.equal(
      readFileSync(join(repoRoot, UNIT_SPECS[prevId].srcPath), 'utf8'),
      UNIT_SPECS[prevId].impl,
      `Completed unit ${prevId} file must survive both SIGKILL crashes intact`,
    );
  }

  console.log(
    `Crash #1 rec   : EXECUTING -> PAUSED -> EXECUTING | crashRef=${rec1.briefing.crashRef} (${rec1.crashRefSha.slice(0, 12)}) | A4=${rec1.assessment.mode} | remediationRounds=${rec1.postRun.remediationRounds} | briefing=${rec1.briefingBytes}B (redacted)`,
  );
  console.log(
    `Crash #2 rec   : EXECUTING -> PAUSED -> EXECUTING | crashRef=${rec2.briefing.crashRef} (${rec2.crashRefSha.slice(0, 12)}) | A4=${rec2.assessment.mode} | state=${rec2.postRun.state} | remediationRounds=${rec2.postRun.remediationRounds} | NO REMEDIATION_LIMIT_REACHED`,
  );
  console.log(
    `Wave 73 Bug 6  : PROVEN (2 consecutive SIGKILL crashes on identical u-s3-03 gap -> state=EXECUTING, remediationRounds=0, WIP=INTACT, HEAD=UNCHANGED)`,
  );

  // Resume Stage 2 marathon: finish u-s3-03 (still claimed/in_progress!), u-s3-04, u-s3-05 -> Slices 4 & 5!
  await executeUnit('u-s3-03', true);
  await executeUnit('u-s3-04');
  await executeUnit('u-s3-05');
  const s3ToS4 = await runSliceCloseoutAndRefine('S-3', 'S-4', 40);
  if (
    persistedPrimitives.length > 0 &&
    (!inMemCatalogAfterRec1 || !rec1.seenWfArgs?.reuseCatalog || !rec2.seenWfArgs?.reuseCatalog || !s3ToS4.observedWfReuseCatalog)
  ) {
    exposedBugs.push(
      `packages/dsh-host/src/index.ts:227-246 onResume() reads \`state.reuseCatalogs.get(runId)\` without rehydrating it from SQLite via ContextPrewarmerEngine.compileSliceReuseCatalog(runId); after cold SIGKILL restarts when ${persistedPrimitives.length} active \`shared_primitive\` notes exist in SQLite, in-memory \`state.reuseCatalogs.get(runId)\` is undefined so A4 recovery #1, A4 recovery #2, and Slice 3 \`slice_closeout\` workflows all receive \`reuseCatalog=undefined\` until the next \`refine_sketch\` call.`,
    );
  }
  console.log(`Slice 3 -> S-4 : 15/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-4) | L1 Catalog=${s3ToS4.catalogBytes}B <= ${REUSE_CATALOG_MAX_BYTES}B`);

  for (const id of SLICE_UNIT_IDS['S-4']) await executeUnit(id);
  const s4ToS5 = await runSliceCloseoutAndRefine('S-4', 'S-5', 50);
  assert.ok(typeof s4ToS5.observedWfReuseCatalog === 'string' && s4ToS5.observedWfReuseCatalog.length > 0);
  console.log(`Slice 4 -> S-5 : 20/25 units done -> A1 slice_closeout (REFINE_NEXT_SLICE) -> refine_sketch(S-5) | L1 Catalog=${s4ToS5.catalogBytes}B <= ${REUSE_CATALOG_MAX_BYTES}B`);

  for (const id of SLICE_UNIT_IDS['S-5']) await executeUnit(id);
  const finalStore = host.getState().stores.get(repoRoot);
  const finalCompiledCatalog = new ContextPrewarmerEngine({ store: finalStore, workspaceRoot: repoRoot }).compileSliceReuseCatalog(runId);
  const finalCatalogBytes = Buffer.byteLength(finalCompiledCatalog, 'utf8');
  assert.ok(finalCatalogBytes > 0 && finalCatalogBytes <= REUSE_CATALOG_MAX_BYTES);
  reuseCatalogSnapshots.push({ slice: 'S-5-final', bytes: finalCatalogBytes, lines: finalCompiledCatalog.split('\n').length });
  const totalPrimitives = finalStore.listLedgerNotes(repoRoot, 'shared_primitive').filter((n) => n.status === 'active').length;
  assert.ok(totalPrimitives >= 25, `Expected >= 25 recorded shared_primitive exports, got ${totalPrimitives}`);

  console.log(
    `25-task 5-slice: 5 slices (S-1..S-5) | 25/25 task units done | 25/25 real node --test oracles proven | primitives=${totalPrimitives}`,
  );
  console.log(
    `L1 Catalog cap : ${reuseCatalogSnapshots.map((s) => `${s.slice}=${s.bytes}B`).join(' -> ')} (all <= ${REUSE_CATALOG_MAX_BYTES}B)`,
  );

  // ==========================================================================
  // Stage 4 — Full P1–P4 Closeout (>= 120 Events) + Unpacked CLI Interop on 3,000 Files
  // ==========================================================================
  stage(4, 'Full P1–P4 Closeout (>= 120 Hash-Chain Events) + Unpacked CLI Interop on 3,000 Files');

  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.args?.checkpoint, 'final_100pct');
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-read' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-grep' } });
    return {
      id: 'wf-ecom-final-100pct',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: ALL_UNIT_IDS.map((id) => ({
          reqId: UNIT_SPECS[id].reqId,
          status: 'VERIFIED_100',
          evidenceRef: `${UNIT_SPECS[id].srcPath}:1`,
          gap: '',
        })),
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(
    await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx),
  );
  assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(host.getMod().isHostAttestedWorkflowId(host.getState(), runId, 'wf-ecom-final-100pct'), true);

  const closeRes = parseJson(
    await host.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: '3,000-file 12-package e-commerce marathon completed 25/25 units across 5 slices with double SIGKILL recovery.',
      },
      execCtx,
    ),
  );
  assert.equal(closeRes.ok, true, `close failed: ${JSON.stringify(closeRes)}`);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');
  assert.equal(host.renderBrowserDock(execCtx.sessionId), null, 'Browser Dock must hide after IDLE closeout');

  const events = finalStore.listEvents(runId);
  const chainCheck = verifyEventHashChain(events);
  assert.equal(chainCheck.ok, true, `Event hash chain broken at index ${chainCheck.brokenAtIndex}`);
  assert.ok(events.length >= 120, `Expected >= 120 hash-chain events, got ${events.length}`);

  const roDb = new DatabaseSync(finalStore.dbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  // Run ALL FOUR commands via the UNPACKED berrycode-cli-*.tgz outside the monorepo!
  const cliEnv = { ...process.env, DSH_HOME: dshHome };

  // 4a. Unpacked CLI `check` (with hook forbidding node:sqlite load!)
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const cliCheck = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', forbidSqliteHook, unpackedCliBin, 'check'],
    { cwd: repoRoot, env: cliEnv, encoding: 'utf8', timeout: 25_000 },
  );
  assert.equal(cliCheck.status, 0, `Unpacked CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

  // 4b. Unpacked CLI `status`
  const cliStatus = spawnSync(process.execPath, ['--no-warnings', unpackedCliBin, 'status'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliStatus.status, 0, `Unpacked CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE'));
  assert.ok(cliStatus.stdout.includes('sentinel=PINNED@open'));

  // 4c. Unpacked CLI `debt`
  const cliDebt = spawnSync(process.execPath, ['--no-warnings', unpackedCliBin, 'debt'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliDebt.status, 0, `Unpacked CLI debt failed:\n${cliDebt.stdout}\n${cliDebt.stderr}`);
  assert.ok(cliDebt.stdout.includes('Active debt ledger (1):'), `Unexpected debt output:\n${cliDebt.stdout}`);
  assert.ok(cliDebt.stdout.includes('EU VAT nexus table placeholder'));

  // 4d. Copy real .agents/tools/check-docs.mjs & run unpacked CLI `export --json --curia`
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', unpackedCliBin, 'export', '--json', '--curia'], {
    cwd: repoRoot,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliExport.status, 0, `Unpacked CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
  assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
  assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

  const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedRun.run.runId, runId);
  assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 25);
  assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 25);

  // 4e. Real check-docs.mjs --strict (0 warnings!)
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // 4f. Final Zero Pollution & Integrity Audit
  const sqliteInsideRepo = listSqliteFiles(repoRoot);
  assert.deepEqual(sqliteInsideRepo, [], `Zero SQLite files allowed inside repoRoot, found: ${sqliteInsideRepo.join(', ')}`);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), baseHeadSha);
  assert.equal(readFileSync(wipAbs, 'utf8'), HUMAN_WIP_BODY);

  console.log(`P1-P4 closeout : ${runId} -> state=${closeRes.state} / ${closeRes.outcome} | Dock=hidden | PRAGMA integrity_check=ok`);
  console.log(`Event chain    : ${events.length} events (>= 120) | verifyEventHashChain=VALID`);
  console.log(`Unpacked CLI   : check=PASS (zero node:sqlite) | status=IDLE/sentinel=PINNED@open | debt=1 active | export=eventChainValid:true (25 units/25 oracles)`);
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(`Integrity audit: sqliteInRepo=0 | HEAD=UNCHANGED | WIP=INTACT | exposedBugs=${exposedBugs.length}`);
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 12 domains/3000 files+100 cache+50 commits | O(dirty)=${medianDirtyMs.toFixed(1)}ms | 25 units/5 slices | double SIGKILL recovery=PASS | events=${events.length} | unpacked .tgz host<->CLI=PASS | proves=high-churn commerce repo survives double SIGKILL`,
  );
} finally {
  try {
    host?.simulateSigkillTeardown();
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
