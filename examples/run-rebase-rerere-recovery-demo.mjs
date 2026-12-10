#!/usr/bin/env node
/**
 * Large-Project Demo #55:
 * 3,000-File Trading Platform Mid-Rebase + rerere + Cherry-Pick Conflict Recovery.
 *
 * Architecture:
 *   - A single work repo seeded via `git fast-import` with 3,000+ files and a
 *     20-commit `main` branch (orders-ts TS+vitest, risk-go real `go test -json`,
 *     pricing-py real `unittest`), plus a DIVERGED `feature` branch and a
 *     `hotfix` branch used as the cherry-pick source.
 *   - The conflict target is `services/orders-ts/src/policy.ts` (a shared
 *     MATCHING_MODE constant edited independently on main / feature / hotfix).
 *
 * Stages:
 *   1. Start a REAL `git rebase main` on `feature` that STOPS on conflict
 *      (`.git/rebase-merge` present + unmerged `UU` index entries). Characterize
 *      verifyGitControlPlane / capturePreDispatchSnapshot / compiled CLI
 *      check+status mid-rebase (no crash, no false tamper). WATCH & verify that
 *      an out-of-lease firewall rollback fails closed WITHOUT destroying a human
 *      conflict resolution (unmerged UU entries) or the rebase state. Then abort.
 *   2. Enable `git rerere`, re-run the rebase, resolve the conflict,
 *      `git rebase --continue`, then RESET + re-rebase to verify rerere REPLAY.
 *   3. `git cherry-pick` the hotfix commit -> conflict -> resolve ->
 *      `git cherry-pick --continue`; assert CHERRY_PICK_HEAD cleanup.
 *   4. After recovery: full T2 run with 3 real built-in oracles (0 custom
 *      verifiers) + locked-test rollback + non-destructive crash recovery +
 *      compiled CLI check / status / export --json --curia + real
 *      check-docs.mjs --strict (0 warnings).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with isolated temp repos + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-rebase-rerere-recovery-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzersGreen, checkAnalyzerState, checkHeadlineNonGitSkipped, cliCheckAnalyzersSummary, cliCheckSummary, parseAnalyzerLine } from './lib/cli-check-output.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_ORDER_API_KEY = ['sk', 'proj', 'TradingOrderRoutingKey55081726'].join('-');
const SYNTH_RISK_TOKEN = ['ghp', 'TradingRiskMarginToken55081726'].join('_');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(80));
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

function verifyBuiltBundles() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo55=${tag}-${++importSeq}-${Date.now()}`);
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Trading Platform Maintainer',
  GIT_AUTHOR_EMAIL: 'trading@berrycode.local',
  GIT_COMMITTER_NAME: 'Trading Platform Maintainer',
  GIT_COMMITTER_EMAIL: 'trading@berrycode.local',
  GIT_EDITOR: 'true',
  EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
};

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  }).trim();
}

function gitSyncRaw(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
}

function gitProbe(cwd, args) {
  const proc = spawnSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, LC_ALL: 'C' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function resultText(res) {
  if (!res) return '';
  if (typeof res.content === 'string') return res.content;
  if (Array.isArray(res.content)) {
    return res.content
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : JSON.stringify(b)))
      .join('\n');
  }
  return JSON.stringify(res);
}

function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (testFn(ent.name, true, abs)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (testFn(ent.name, false, abs)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  if (existsSync(dirRoot)) walk(dirRoot);
  return found.sort();
}

function listTsEmitArtifacts(repoRoot) {
  const emitted = [];
  for (const pkg of ['services/orders-ts', 'tests/integration']) {
    const dir = join(repoRoot, pkg);
    const hits = listMatchingFiles(dir, (name, isDir) => {
      if (isDir) return false;
      return /\.(?:[cm]?js(?:\.map)?|d\.[cm]?ts(?:\.map)?|tsbuildinfo)$/i.test(name);
    });
    for (const rel of hits) emitted.push(`${pkg}/${rel}`);
  }
  return emitted.sort();
}

function detectToolchain(binName, versionArgs, extraDirs = []) {
  const candidates = [];
  for (const dir of [...extraDirs, ...(process.env.PATH ?? '').split(delimiter)]) {
    if (dir && existsSync(join(dir, binName)) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const binPath = join(dir, binName);
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      continue;
    }
    const res = spawnSync(binPath, versionArgs, { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && (res.stdout.trim() || res.stderr.trim())) {
      return { binDir: dir, version: (res.stdout.trim() || res.stderr.trim()).split('\n')[0] };
    }
  }
  return null;
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 30_000) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function queryOracleRow(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT proof_status, dirty_epoch, proven_epoch, v8_diff_coverage, cwd, red_receipt_sha, last_exit_code, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?',
      )
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

// ============================================================================
// Domain Source Templates: 3,000+ File Trading Platform
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Trading Platform Architecture Manifest',
  'layers:',
  '  - name: orders-ts',
  '    globs: ["services/orders-ts/src/**"]',
  '    forbid_imports: ["**/risk-go/**", "**/pricing-py/**"]',
  '  - name: risk-go',
  '    globs: ["services/risk-go/pkg/**"]',
  '    forbid_imports: ["**/orders-ts/**", "**/pricing-py/**"]',
  '  - name: pricing-py',
  '    globs: ["services/pricing-py/pricing/**"]',
  '    forbid_imports: ["**/orders-ts/**", "**/risk-go/**"]',
  'public_api:',
  '  services/orders-ts/src/matching.ts: [matchOrder, validateOrder]',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify(
  { name: 'trading-platform', private: true, type: 'module' },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/orders-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const ORDERS_TSCONFIG_JSON = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)}\n`;

// --- Conflict target: shared MATCHING_MODE policy constant (edited on main/feature/hotfix) ---
const policyWithMode = (mode) =>
  ['// Order matching policy mode (shared across desks; edit conflicts on rebase).', `export const MATCHING_MODE = '${mode}';`, ''].join('\n');
const POLICY_BASE = policyWithMode('BASE');
const POLICY_MAIN = policyWithMode('MAIN_FIFO');
const POLICY_FEATURE = policyWithMode('FEATURE_PRO_RATA');
const POLICY_RESOLVED = policyWithMode('MAIN_FIFO_PRO_RATA');
const POLICY_HOTFIX = policyWithMode('HOTFIX_FIFO');
const POLICY_CHERRY_RESOLVED = policyWithMode('HOTFIX_FIFO_PRO_RATA');

// --- Language #1: orders-ts (TS + vitest) ---
const MATCHING_STUB_TS = [
  'export interface Order {',
  '  readonly orderId: string;',
  "  readonly side: 'BUY' | 'SELL';",
  '  readonly qty: number;',
  '  readonly priceCents: number;',
  '}',
  '',
  'export interface Fill {',
  '  readonly orderId: string;',
  '  readonly filledQty: number;',
  '  readonly remainingQty: number;',
  '  readonly avgPriceCents: number;',
  '}',
  '',
  'export function matchOrder(_order: Order, _availableLiquidity: number): Fill {',
  "  return { orderId: '', filledQty: 0, remainingQty: 0, avgPriceCents: 0 };",
  '}',
  '',
  'export function validateOrder(_order: Order): boolean {',
  '  return false;',
  '}',
  '',
].join('\n');

const MATCHING_IMPL_TS = [
  'export interface Order {',
  '  readonly orderId: string;',
  "  readonly side: 'BUY' | 'SELL';",
  '  readonly qty: number;',
  '  readonly priceCents: number;',
  '}',
  '',
  'export interface Fill {',
  '  readonly orderId: string;',
  '  readonly filledQty: number;',
  '  readonly remainingQty: number;',
  '  readonly avgPriceCents: number;',
  '}',
  '',
  'export function matchOrder(order: Order, availableLiquidity: number): Fill {',
  '  const liquidity = Math.max(0, Math.floor(availableLiquidity));',
  '  const filledQty = Math.min(Math.max(0, order.qty), liquidity);',
  '  return {',
  '    orderId: order.orderId,',
  '    filledQty,',
  '    remainingQty: Math.max(0, order.qty - filledQty),',
  '    avgPriceCents: filledQty > 0 ? order.priceCents : 0,',
  '  };',
  '}',
  '',
  'export function validateOrder(order: Order): boolean {',
  '  if (order.qty <= 0 || order.priceCents <= 0) {',
  '    return false;',
  '  }',
  "  return order.side === 'BUY' || order.side === 'SELL';",
  '}',
  '',
].join('\n');

const MATCHING_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { matchOrder, validateOrder, type Order } from '../src/matching.ts';",
  '',
  'const ORDER: Order = {',
  "  orderId: 'ORD-0001',",
  "  side: 'BUY',",
  '  qty: 100,',
  '  priceCents: 1_500,',
  '};',
  '',
  "describe('orders-ts matching engine', () => {",
  "  it('partially fills against limited liquidity and reports remainder', () => {",
  '    const fill = matchOrder(ORDER, 60);',
  '    expect(fill.filledQty).toBe(60);',
  '    expect(fill.remainingQty).toBe(40);',
  '    expect(fill.avgPriceCents).toBe(1_500);',
  '  });',
  '',
  "  it('fully fills when liquidity covers the order and guards zero liquidity', () => {",
  '    expect(matchOrder(ORDER, 200).filledQty).toBe(100);',
  '    expect(matchOrder(ORDER, 200).remainingQty).toBe(0);',
  '    const empty = matchOrder(ORDER, 0);',
  '    expect(empty.filledQty).toBe(0);',
  '    expect(empty.avgPriceCents).toBe(0);',
  '  });',
  '',
  "  it('validates side, quantity and price', () => {",
  '    expect(validateOrder(ORDER)).toBe(true);',
  '    expect(validateOrder({ ...ORDER, qty: 0 })).toBe(false);',
  '    expect(validateOrder({ ...ORDER, priceCents: -1 })).toBe(false);',
  '  });',
  '});',
  '',
].join('\n');

// --- Language #2: risk-go (real `go test -json`) ---
const GO_MOD = ['module berrycode.local/risk-go', '', 'go 1.21', ''].join('\n');

const GO_RISK_STUB = [
  'package risk',
  '',
  'type Position struct {',
  '\tSymbol     string',
  '\tQty        int64',
  '\tPriceCents int64',
  '\tMarginBps  int64',
  '}',
  '',
  '// RequiredMargin (stub) ignores the position entirely.',
  'func RequiredMargin(p Position) int64 {',
  '\treturn 0',
  '}',
  '',
  '// CheckMargin (stub) always approves.',
  'func CheckMargin(p Position, equityCents int64) bool {',
  '\treturn true',
  '}',
  '',
].join('\n');

const GO_RISK_IMPL = [
  'package risk',
  '',
  'type Position struct {',
  '\tSymbol     string',
  '\tQty        int64',
  '\tPriceCents int64',
  '\tMarginBps  int64',
  '}',
  '',
  '// RequiredMargin computes notional * marginBps / 10000 with a zero guard.',
  'func RequiredMargin(p Position) int64 {',
  '\tif p.Qty <= 0 || p.PriceCents <= 0 || p.MarginBps <= 0 {',
  '\t\treturn 0',
  '\t}',
  '\treturn (p.Qty * p.PriceCents * p.MarginBps) / 10_000',
  '}',
  '',
  '// CheckMargin approves only when equity covers the required margin.',
  'func CheckMargin(p Position, equityCents int64) bool {',
  '\treturn equityCents >= RequiredMargin(p)',
  '}',
  '',
].join('\n');

const GO_RISK_TEST = [
  'package risk',
  '',
  'import "testing"',
  '',
  'func TestRequiredMarginBasic(t *testing.T) {',
  '\tp := Position{Symbol: "AAPL", Qty: 100, PriceCents: 15_000, MarginBps: 2_500}',
  '\tif got := RequiredMargin(p); got != 375_000 {',
  '\t\tt.Fatalf("expected margin 375000, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestRequiredMarginZeroGuard(t *testing.T) {',
  '\tif got := RequiredMargin(Position{Qty: 0, PriceCents: 15_000, MarginBps: 2_500}); got != 0 {',
  '\t\tt.Fatalf("expected zero margin for zero qty, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestCheckMarginApprovesWhenCovered(t *testing.T) {',
  '\tp := Position{Symbol: "AAPL", Qty: 100, PriceCents: 15_000, MarginBps: 2_500}',
  '\tif !CheckMargin(p, 375_000) {',
  '\t\tt.Fatalf("expected approval at exact margin")',
  '\t}',
  '}',
  '',
  'func TestCheckMarginRejectsWhenUnder(t *testing.T) {',
  '\tp := Position{Symbol: "AAPL", Qty: 100, PriceCents: 15_000, MarginBps: 2_500}',
  '\tif CheckMargin(p, 374_999) {',
  '\t\tt.Fatalf("expected rejection below margin")',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: pricing-py (real `unittest`) ---
const PY_FEES_STUB = [
  'def compute_fee(notional_cents, fee_bps, min_fee_cents):',
  '    return 0',
  '',
  'def apply_tier(notional_cents, tiers):',
  '    return -1',
  '',
  'def effective_fee_bps(notional_cents, fee_bps, rebate_bps):',
  '    return 0',
  '',
].join('\n');

const PY_FEES_IMPL = [
  '"""Deterministic fee schedule for the trading pricing desk."""',
  '',
  'def compute_fee(notional_cents, fee_bps, min_fee_cents):',
  '    if notional_cents <= 0 or fee_bps <= 0:',
  '        return 0',
  '    proportional = (notional_cents * fee_bps) // 10_000',
  '    return max(min_fee_cents, proportional)',
  '',
  'def apply_tier(notional_cents, tiers):',
  '    selected = 0',
  '    for threshold, bps in tiers:',
  '        if notional_cents >= threshold:',
  '            selected = bps',
  '    return selected',
  '',
  'def effective_fee_bps(notional_cents, fee_bps, rebate_bps):',
  '    if notional_cents <= 0:',
  '        return 0',
  '    return max(0, fee_bps - rebate_bps)',
  '',
].join('\n');

const PY_FEES_TEST = [
  'import unittest',
  '',
  'from pricing.fees import apply_tier, compute_fee, effective_fee_bps',
  '',
  'class TestPricingFees(unittest.TestCase):',
  '    def test_compute_fee_proportional_with_floor(self):',
  '        self.assertEqual(compute_fee(1_000_000, 5, 10), 500)',
  '        self.assertEqual(compute_fee(1_000, 5, 10), 10)',
  '        self.assertEqual(compute_fee(0, 5, 10), 0)',
  '',
  '    def test_apply_tier_selects_highest_crossed_threshold(self):',
  '        tiers = [(0, 8), (100_000, 5), (1_000_000, 2)]',
  '        self.assertEqual(apply_tier(50_000, tiers), 8)',
  '        self.assertEqual(apply_tier(500_000, tiers), 5)',
  '        self.assertEqual(apply_tier(2_000_000, tiers), 2)',
  '',
  '    def test_effective_fee_bps_rebate_floor(self):',
  '        self.assertEqual(effective_fee_bps(1_000_000, 5, 2), 3)',
  '        self.assertEqual(effective_fee_bps(1_000_000, 2, 5), 0)',
  '        self.assertEqual(effective_fee_bps(0, 5, 2), 0)',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// 3,000+ File / 20-Commit Fast-Import Sandbox Builder (main + feature + hotfix)
// ============================================================================

function buildTradingFileEntries(checkDocsContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', '.DS_Store', ''].join('\n'));
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Trading Platform Mid-Rebase + rerere + Cherry-Pick Recovery (Demo #55)\n');
  add(
    'AGENTS.md',
    [
      '# Trading Platform Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/TRADING_PLATFORM_STANDARD.md',
    [
      '# Trading Platform 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 3-language trading architecture across the TypeScript order matching engine (`services/orders-ts/`, vitest), the Go risk/margin checker (`services/risk-go/`, `go test -json`), and the Python pricing fee library (`services/pricing-py/`, `unittest`), plus the shared MATCHING_MODE policy constant that diverges across branches and must survive rebase / rerere / cherry-pick conflict recovery.',
      '',
    ].join('\n'),
  );
  add('shared/contracts/order-contract.json', '{"contract":"ORDER-RISK-2026.1","version":1}\n');

  // Language #1: orders-ts (1,004 files)
  add('services/orders-ts/tsconfig.json', ORDERS_TSCONFIG_JSON);
  add('services/orders-ts/src/policy.ts', POLICY_BASE);
  add('services/orders-ts/src/matching.ts', MATCHING_STUB_TS);
  add('services/orders-ts/tests/matching.test.ts', MATCHING_TEST_TS);
  for (let i = 1; i <= 1000; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/orders-ts/catalog/order_form_${id}.json`,
      `{"formId":"OF-${id}","venue":"${['NYSE', 'NASDAQ', 'ARCA', 'BATS'][i % 4]}","rev":1,"lotSize":${100 + (i % 9) * 10}}\n`,
    );
  }

  // Language #2: risk-go (1,003 files)
  add('services/risk-go/go.mod', GO_MOD);
  add('services/risk-go/pkg/risk/risk.go', GO_RISK_STUB);
  add('services/risk-go/pkg/risk/risk_test.go', GO_RISK_TEST);
  for (let i = 1; i <= 1000; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/risk-go/limits/limit_${id}.json`,
      `{"limitId":"RL-${id}","assetClass":"${['EQUITY', 'FX', 'FUTURES', 'CRYPTO'][i % 4]}","rev":1,"marginBps":${1_000 + (i % 40) * 50}}\n`,
    );
  }

  // Language #3: pricing-py (1,003 files)
  add('services/pricing-py/pricing/__init__.py', '');
  add('services/pricing-py/pricing/fees.py', PY_FEES_STUB);
  add('services/pricing-py/tests/test_fees.py', PY_FEES_TEST);
  for (let i = 1; i <= 1000; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/pricing-py/schedules/schedule_${id}.json`,
      `{"scheduleId":"PS-${id}","desk":"${['MAKING', 'TAKING', 'AUCTION', 'BLOCK'][i % 4]}","rev":1,"feeBps":${1 + (i % 12)}}\n`,
    );
  }

  return entries;
}

/**
 * Fast-import stream:
 *   main    :1 seed all files; :2..:19 catalog refresh; :20 sets policy MAIN (20 commits).
 *   feature :21 from :1 sets policy FEATURE (conflicting); :22 adds a feature-only file.
 *   hotfix  :23 from :20 sets policy HOTFIX (cherry-pick source).
 */
function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_800_000;
  const author = (epoch) => `author Trading Bot <trading@berrycode.local> ${epoch} +0000\ncommitter Trading Bot <trading@berrycode.local> ${epoch} +0000\n`;
  const message = (text) => {
    const msg = Buffer.from(`${text}\n`, 'utf8');
    pushStr(`data ${msg.length}\n`);
    chunks.push(msg);
  };
  const putFiles = (files) => {
    for (const [relPath, raw, mode] of files) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
      pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
      chunks.push(buf);
      pushStr('\n');
    }
  };
  const byPath = new Map(entries.map((e) => [e[0], e]));
  const refreshCatalog = (c) => {
    const idx = ((c * 7) % 1000) + 1;
    const id = String(idx).padStart(4, '0');
    const out = [];
    for (const rel of [
      `services/orders-ts/catalog/order_form_${id}.json`,
      `services/risk-go/limits/limit_${id}.json`,
      `services/pricing-py/schedules/schedule_${id}.json`,
    ]) {
      const json = JSON.parse(byPath.get(rel)[1].toString('utf8'));
      json.rev = c;
      out.push([rel, Buffer.from(`${JSON.stringify(json)}\n`, 'utf8'), '100644']);
    }
    return out;
  };

  // main commit 1: seed everything
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(author(baseEpoch));
  message('feat(trading): seed 3,000+ file trading platform (orders-ts / risk-go / pricing-py)');
  putFiles(entries);

  // main commits 2..20
  for (let c = 2; c <= 20; c += 1) {
    pushStr(`\ncommit refs/heads/main\nmark :${c}\n`);
    pushStr(author(baseEpoch + c * 3600));
    message(c === 20 ? 'feat(policy): main desk adopts MAIN_FIFO matching mode' : `chore(catalog): refresh order/risk/pricing forms rev ${c}`);
    pushStr(`from :${c - 1}\n`);
    const files = refreshCatalog(c);
    if (c === 20) files.push(['services/orders-ts/src/policy.ts', Buffer.from(POLICY_MAIN, 'utf8'), '100644']);
    putFiles(files);
  }

  // feature commit :21 diverges from :1 with a conflicting policy edit
  pushStr('\ncommit refs/heads/feature\nmark :21\n');
  pushStr(author(baseEpoch + 21 * 3600));
  message('feat(policy): feature desk adopts FEATURE_PRO_RATA matching mode');
  pushStr('from :1\n');
  putFiles([['services/orders-ts/src/policy.ts', Buffer.from(POLICY_FEATURE, 'utf8'), '100644']]);

  // feature commit :22 adds a feature-only file (non-conflicting)
  pushStr('\ncommit refs/heads/feature\nmark :22\n');
  pushStr(author(baseEpoch + 22 * 3600));
  message('feat(orders): add alpha strategy descriptor');
  pushStr('from :21\n');
  putFiles([['services/orders-ts/feature/alpha_strategy.json', Buffer.from('{"strategy":"ALPHA-PRO-RATA","rev":1}\n', 'utf8'), '100644']]);

  // hotfix commit :23 from main HEAD (:20) -> cherry-pick source
  pushStr('\ncommit refs/heads/hotfix\nmark :23\n');
  pushStr(author(baseEpoch + 23 * 3600));
  message('hotfix(policy): emergency HOTFIX_FIFO matching mode');
  pushStr('from :20\n');
  putFiles([['services/orders-ts/src/policy.ts', Buffer.from(POLICY_HOTFIX, 'utf8'), '100644']]);

  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createTradingSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-rebase-demo55-')));
  try {
    const workRoot = join(root, 'work-repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(workRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(workRoot, ['init', '-b', 'main']);
    gitSync(workRoot, ['config', 'user.name', GIT_IDENTITY.GIT_AUTHOR_NAME]);
    gitSync(workRoot, ['config', 'user.email', GIT_IDENTITY.GIT_AUTHOR_EMAIL]);
    gitSync(workRoot, ['config', 'rerere.enabled', 'false']);
    gitSync(workRoot, ['config', 'rebase.backend', 'merge']);
    gitSync(workRoot, ['config', 'core.editor', 'true']);
    gitSync(workRoot, ['config', 'sequence.editor', 'true']);

    const entries = buildTradingFileEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'));
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: workRoot,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);

    // Populate the worktree on the diverged feature branch
    gitSync(workRoot, ['checkout', '-f', 'feature']);

    // Symlink gitignored node_modules/.bin/tsc for real `tsc -p ... --noEmit` analyzers
    const binDir = join(workRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(workRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 3000, `Expected >= 3000 tracked files, got ${trackedFiles.length}`);
    const mainCommitCount = Number(gitSync(workRoot, ['rev-list', '--count', 'main']));
    assert.equal(mainCommitCount, 20, `Expected exactly 20 main commits, got ${mainCommitCount}`);

    const featureOrigSha = gitSync(workRoot, ['rev-parse', 'feature']);
    const mainHeadSha = gitSync(workRoot, ['rev-parse', 'main']);
    const hotfixSha = gitSync(workRoot, ['rev-parse', 'hotfix']);

    return {
      root,
      workRoot,
      dshHome,
      trackedCount: trackedFiles.length,
      mainCommitCount,
      featureOrigSha,
      mainHeadSha,
      hotfixSha,
      seedMs,
      setupMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated Compiled DSH Host Runtime Harness
// ============================================================================

function createIsolatedDshHost(label, dshHomeOverride) {
  const agentsMap = new Map();
  const eventListeners = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const toolGuards = [];
  const providedServices = new Map();
  const registryCallbacks = new Set();
  let activeScope = null;
  let isolatedBucket = null;
  let tokenSeq = 0;

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start invocation');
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

    const services = {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
        bySession: (sid) => [...agentsMap.values()].find((a) => a.sessionId === sid),
      },
      tools: {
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
      },
      commands: {
        register: (def) => {
          registeredCommands.set(def.name, def);
          return track(() => {
            if (registeredCommands.get(def.name) === def) registeredCommands.delete(def.name);
          });
        },
      },
      systemPrompt: {
        context: () => () => {},
      },
      sessionProjections: {
        register: (spec) => {
          registeredProjections.set(spec.id, spec);
          return track(() => {
            if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
          });
        },
        appendPluginRecord: () => {},
      },
      goals: {
        create: async (opts) => ({
          id: `goal-${label}-${Date.now()}`,
          revision: 1,
          objective: opts.objective,
          status: 'active',
        }),
        get: () => undefined,
        update: () => undefined,
      },
      workflowEngine: {
        start: (opts) => workflowHandler(opts),
      },
    };

    const ctx = {
      ...services,
      registry: { has: (cb) => registryCallbacks.has(cb) },
      get: (svcName) => services[svcName] ?? providedServices.get(svcName),
      provide: (svcName, value) => {
        providedServices.set(svcName, value);
        services[svcName] = value;
      },
      inject: (deps, callback) => {
        if (deps.every((d) => d in services)) void callback(ctx);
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

    return {
      ctx,
      disposeScope: () => {
        while (scopeEffects.length > 0) scopeEffects.pop()?.();
        while (scopeDisposers.length > 0) scopeDisposers.pop()?.();
      },
    };
  };

  const dispatchToolPipeline = async (exec, leaf) => {
    for (const guard of [...toolGuards]) {
      const decision = guard(exec);
      if (decision) {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, phase: 'guard', reason: decision.reason, info: decision.info }),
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
        content: JSON.stringify({ ok: false, blocked: true, phase: 'pre-execute', reason: preDecision.reason, info: preDecision.info }),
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
    const retainerMap = globalThis[mod.HMR_RETAINER_SYMBOL];
    retainerMap?.delete(mod.name);
    registryCallbacks.add(mod.apply);
    const service = mod.apply(ctx, config);
    isolatedBucket = mod.acquireRetainedState(mod.name);
    globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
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
      isolatedBucket?.state?.disposeAllStores?.();
      activeScope = null;
    }
  };

  return {
    mountBuiltHost,
    disposeAsRemoval,
    registerAgent(agent) {
      agentsMap.set(agent.id, agent);
      if (agent.sessionId) agentsMap.set(agent.sessionId, agent);
    },
    setWorkflowHandler(fn) {
      workflowHandler = fn;
    },
    emit,
    getActiveMod: () => activeScope?.mod,
    async runCommand(name, input, agent) {
      const cmd = registeredCommands.get(name);
      assert.ok(cmd, `Command /${name} not registered`);
      return cmd.handler({
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        input,
        agent,
      });
    },
    async callBerryTool(name, args, agent) {
      const entry = registeredTools.get(name);
      assert.ok(entry, `Tool ${name} not registered`);
      const exec = {
        token: Symbol(`${label}-${name}-${++tokenSeq}`),
        name,
        arguments: args,
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, () => entry.def.execute(args, exec));
    },
    async dispatchWriteTool(targetPath, content, agent) {
      const absPath = targetPath.startsWith('/') ? targetPath : join(agent.workspaceRoot, targetPath);
      const exec = {
        token: Symbol(`${label}-write-${++tokenSeq}`),
        name: 'write',
        arguments: { file_path: targetPath, content },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${targetPath}` };
      });
    },
    async dispatchBashTool(command, agent, customLeaf = null) {
      const exec = {
        token: Symbol(`${label}-bash-${++tokenSeq}`),
        name: 'bash',
        arguments: { command },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        if (customLeaf) return customLeaf();
        const proc = spawnSync('bash', ['-c', command], {
          cwd: agent.workspaceRoot,
          env: {
            ...process.env,
            ...(dshHomeOverride ? { DSH_HOME: dshHomeOverride } : {}),
            ...GIT_IDENTITY,
          },
          encoding: 'utf8',
          timeout: 15_000,
        });
        return {
          isError: proc.status !== 0,
          content: `${proc.stdout ?? ''}${proc.stderr ?? ''}`.trim() || `exit=${proc.status}`,
        };
      });
    },
    getState() {
      return isolatedBucket?.state;
    },
  };
}

// ============================================================================
// Rebase / conflict helpers
// ============================================================================

function unmergedEntries(repoRoot) {
  return gitSyncRaw(repoRoot, ['ls-files', '-u']).trim();
}

function rebaseInProgress(repoRoot) {
  return existsSync(join(repoRoot, '.git', 'rebase-merge')) || existsSync(join(repoRoot, '.git', 'rebase-apply'));
}

function forceAbortRebase(repoRoot, featureOrigSha) {
  // Best-effort return to a clean feature checkout regardless of rebase state.
  gitProbe(repoRoot, ['rebase', '--abort']);
  gitProbe(repoRoot, ['rebase', '--quit']);
  gitProbe(repoRoot, ['cherry-pick', '--abort']);
  gitProbe(repoRoot, ['cherry-pick', '--quit']);
  gitSync(repoRoot, ['checkout', '-f', 'feature']);
  gitSync(repoRoot, ['reset', '--hard', featureOrigSha]);
  gitSync(repoRoot, ['clean', '-fd']);
}

// ============================================================================
// Main Live Execution (Stages 1 - 4)
// ============================================================================

async function main() {
  verifyBuiltBundles();

  const [coreMod, enginesMod, hostModMain] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('main'),
  ]);

  const { verifyEventHashChain } = coreMod;
  const {
    GitWorkspaceEngine,
    augmentWithMachineReport,
    listDirtyPaths,
    parseMachineReport,
    validateOracleArgv,
    verifyGitControlPlane,
  } = enginesMod;

  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  assert.ok(pyInfo, 'Real `python3` toolchain is required for Stage 4 pricing unittest');
  assert.ok(goInfo, 'Real `go` toolchain is required for Stage 4 risk go test -json');

  const exposedBugs = [];
  const sandbox = createTradingSandbox();
  const { root, workRoot, dshHome, trackedCount, mainCommitCount, featureOrigSha, mainHeadSha, hotfixSha, seedMs } = sandbox;

  const policyRel = 'services/orders-ts/src/policy.ts';
  const matchingRel = 'services/orders-ts/src/matching.ts';
  const matchingTestRel = 'services/orders-ts/tests/matching.test.ts';
  const riskRel = 'services/risk-go/pkg/risk/risk.go';
  const riskTestRel = 'services/risk-go/pkg/risk/risk_test.go';
  const feesRel = 'services/pricing-py/pricing/fees.py';
  const feesTestRel = 'services/pricing-py/tests/test_fees.py';
  const policyAbs = join(workRoot, policyRel);

  const savedEnv = {
    PATH: process.env.PATH,
    GOTOOLCHAIN: process.env.GOTOOLCHAIN,
    GOPROXY: process.env.GOPROXY,
    CGO_ENABLED: process.env.CGO_ENABLED,
  };
  let hostMain = null;

  try {
    const pathPrefix = [goInfo.binDir, pyInfo.binDir];
    process.env.PATH = `${pathPrefix.join(delimiter)}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.GOTOOLCHAIN = 'local';
    process.env.GOPROXY = 'off';
    process.env.CGO_ENABLED = '0';

    console.log(
      'Large-Project Demo #55: 3,000-File Trading Platform Mid-Rebase + rerere + Cherry-Pick Conflict Recovery',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Toolchains     : node=${process.version} | go=${goInfo.version} | python3=${pyInfo.version}`);
    console.log(`Temp Root Dir  : ${root}`);
    console.log(`Temp Work Repo : ${workRoot}`);
    console.log(`External DSH   : ${dshHome}`);

    // ========================================================================
    // Stage 1 — Real mid-rebase conflict state + control-plane / snapshot / CLI
    //           characterization + UU rollback WATCH
    // ========================================================================
    stage(
      1,
      'Real git rebase main STOPS on conflict (rebase-merge + unmerged UU) + control-plane/snapshot/CLI characterization + UU rollback WATCH',
    );

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 3000) | commits=${mainCommitCount} | fast-import=${(seedMs).toFixed(1)}ms | feature diverged from main`,
    );

    const engine = new GitWorkspaceEngine({ dshHome });

    // Baseline control plane on the clean feature checkout (before rebase)
    const cpPre = await verifyGitControlPlane(workRoot);
    assert.equal(cpPre.ok, true, `Control plane invalid on clean feature checkout: ${cpPre.detail}`);

    // Start a REAL rebase of feature onto main; it MUST stop on the policy conflict.
    const rebaseStart = gitProbe(workRoot, ['rebase', 'main']);
    assert.notEqual(rebaseStart.status, 0, `Expected git rebase main to stop on conflict, got exit=${rebaseStart.status}\n${rebaseStart.stdout}\n${rebaseStart.stderr}`);
    assert.ok(rebaseInProgress(workRoot), 'Expected .git/rebase-merge (or rebase-apply) to be present mid-rebase');
    assert.ok(existsSync(join(workRoot, '.git', 'rebase-merge')), 'Expected merge-backend .git/rebase-merge directory');
    const uuMid = unmergedEntries(workRoot);
    assert.ok(uuMid.length > 0, 'Expected unmerged index entries mid-rebase');
    assert.ok(uuMid.includes(policyRel), `Expected ${policyRel} to be unmerged, got: ${uuMid}`);
    const conflictBody = readFileSync(policyAbs, 'utf8');
    assert.ok(conflictBody.includes('<<<<<<<') && conflictBody.includes('>>>>>>>'), 'Expected conflict markers in policy.ts worktree');
    const statusMid = gitSyncRaw(workRoot, ['status', '--porcelain']);
    assert.ok(/^UU /m.test(statusMid), `Expected UU status entry, got: ${statusMid}`);

    // 1a. verifyGitControlPlane mid-rebase: must not crash / must not false-tamper.
    const cpMid = await verifyGitControlPlane(workRoot);
    const cpMidOk = cpMid.ok === true;
    // Detached HEAD legitimately changes the digest vs the pre-rebase branch HEAD.
    const cpDigestMoved = cpMid.digest !== cpPre.digest;

    // 1b. capturePreDispatchSnapshot mid-rebase: must handle UU entries cleanly.
    let snapMidOk = false;
    let snapMidDirtyCount = 0;
    let snapMidError = '';
    try {
      const snapMid = await engine.capturePreDispatchSnapshot(workRoot, [matchingTestRel]);
      snapMidOk = true;
      // W97 起 capture 会持有本次作业的派发锁（防止跨进程 reconcile 互相覆盖）；本阶段只做只读探针，
      // 必须立即用一次对账释放，否则后续 capture 会被自身进程判定为"并发写者"而失败关闭。
      await engine.reconcilePostDispatch({ repoRoot: workRoot, snapshot: snapMid, lockedPaths: [], forbiddenGlobs: [], allowedWriteGlobs: ['README.md'] });
      snapMidDirtyCount = snapMid.dirtyPaths.length;
      // W97-F02: capture holds the workspace dispatch lock until reconcile. This
      // characterization capture is not a real dispatch, so close the window now;
      // otherwise every later capture in this live process fails closed as if a
      // concurrent dispatcher were still active.
      await engine.reconcilePostDispatch({
        repoRoot: workRoot,
        snapshot: snapMid,
        lockedPaths: [matchingTestRel],
        forbiddenGlobs: [],
      });
    } catch (err) {
      snapMidError = String(err?.message ?? err);
    }

    // 1c. Compiled CLI check + status mid-rebase: must not crash.
    const cliCheckMid = runCompiledCli(['check'], workRoot, dshHome);
    const cliStatusMid = runCompiledCli(['status'], workRoot, dshHome);
    const checkMidNoCrash = cliCheckMid.status === 0 || cliCheckMid.status === 1;
    const statusMidIdle = cliStatusMid.stdout.includes('IDLE');

    console.log(
      `Mid-rebase     : rebase-merge=PRESENT | UU=${policyRel} | conflictMarkers=PRESENT | gitRebaseExit=${rebaseStart.status}`,
    );
    console.log(
      `Control plane  : verifyGitControlPlane mid-rebase ok=${cpMidOk} | digestMovedVsBranch=${cpDigestMoved} (detached HEAD) | noCrash=true`,
    );
    console.log(
      `PreDispatch    : capturePreDispatchSnapshot mid-rebase ok=${snapMidOk} | dirtyPaths=${snapMidDirtyCount}${snapMidError ? ` | error=${snapMidError}` : ''}`,
    );
    console.log(
      `CLI mid-rebase : check exit=${cliCheckMid.status} (noCrash=${checkMidNoCrash}) | status exit=${cliStatusMid.status} IDLE=${statusMidIdle}`,
    );

    // 1d. UU WATCH (safe case): an out-of-lease write elsewhere must be rolled back
    //     WITHOUT touching the unmerged conflict entry or its worktree markers.
    const catalogRel = 'services/orders-ts/catalog/order_form_0001.json';
    const catalogAbs = join(workRoot, catalogRel);
    const catalogOriginal = readFileSync(catalogAbs, 'utf8');
    const uuBeforeSafe = unmergedEntries(workRoot);
    const markersBeforeSafe = readFileSync(policyAbs, 'utf8');
    const snapSafe = await engine.capturePreDispatchSnapshot(workRoot, [matchingTestRel]);
    writeFileSync(catalogAbs, `${catalogOriginal.trimEnd()}\n// out-of-lease agent edit during rebase\n`, 'utf8');
    const recSafe = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snapSafe,
      allowedWriteGlobs: ['services/orders-ts/src/**'],
      lockedPaths: [matchingTestRel],
      forbiddenGlobs: [],
    });
    const uuAfterSafe = unmergedEntries(workRoot);
    const markersAfterSafe = readFileSync(policyAbs, 'utf8');
    const safeUuPreserved = uuAfterSafe === uuBeforeSafe && markersAfterSafe === markersBeforeSafe && rebaseInProgress(workRoot);
    assert.equal(recSafe.ok, false, 'Out-of-lease catalog edit during rebase must fail reconciliation');
    assert.equal(recSafe.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recSafe.rolledBackPaths.includes(catalogRel), `Expected catalog rollback, got: ${JSON.stringify(recSafe.rolledBackPaths)}`);
    assert.equal(readFileSync(catalogAbs, 'utf8'), catalogOriginal, 'Out-of-lease catalog must be byte-restored');
    assert.ok(safeUuPreserved, 'SAFE UU WATCH FAILED: rollback disturbed the unmerged conflict entry / markers / rebase state');
    console.log(
      `UU watch SAFE  : out-of-lease rollback=${recSafe.rolledBackPaths.length} path(s) | unmergedUU=PRESERVED | conflictMarkers=PRESERVED | rebase-merge=INTACT`,
    );

    // 1e. UU WATCH (dangerous case): a HUMAN conflict resolution that lands
    //     out-of-lease during a dispatch window. The firewall MUST fail closed
    //     (report the violation) WITHOUT destroying the resolution / rebase state.
    const snapDanger = await engine.capturePreDispatchSnapshot(workRoot, []);
    writeFileSync(policyAbs, POLICY_RESOLVED, 'utf8');
    gitSync(workRoot, ['add', '--', policyRel]);
    const resolutionStaged = unmergedEntries(workRoot) === '';
    const stageBeforeReconcile = gitSyncRaw(workRoot, ['ls-files', '-s', '--', policyRel]).trim();
    const recDanger = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snapDanger,
      allowedWriteGlobs: ['shared/**'],
      lockedPaths: [],
      forbiddenGlobs: [],
    });
    const postDangerBody = readFileSync(policyAbs, 'utf8');
    const resolutionSurvived = postDangerBody === POLICY_RESOLVED;
    const dangerRolledBack = recDanger.rolledBackPaths.includes(policyRel);
    // Fail-closed evidence: the staged resolution's index entry and worktree bytes
    // must be UNTOUCHED by rollback (no stage collapse, no conflict-marker restore).
    const postDangerStage0 = gitSyncRaw(workRoot, ['ls-files', '-s', '--', policyRel]).trim();
    const stagesCollapsed = postDangerStage0 !== stageBeforeReconcile;
    const markersRestored = postDangerBody.includes('<<<<<<<');
    const rebaseIntact = rebaseInProgress(workRoot);
    assert.equal(recDanger.ok, false, 'Out-of-lease UU resolution must still fail reconciliation');
    assert.equal(recDanger.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(String(recDanger.detail).includes('conflict-state preserved'), `Expected fail-closed conflict preservation: ${recDanger.detail}`);
    assert.ok(resolutionSurvived && !dangerRolledBack && !stagesCollapsed && !markersRestored && rebaseIntact, 'UU resolution / rebase state must survive fail-closed rollback');
    const uuWatchVerdict = resolutionSurvived && !dangerRolledBack && !stagesCollapsed && rebaseIntact ? 'PRESERVED' : 'DESTROYED';
    if (uuWatchVerdict === 'DESTROYED') {
      exposedBugs.push(
        `REBASE_UU_ROLLBACK_DESTROYS_RESOLUTION: packages/engines/src/git-workspace.ts rollbackUnauthorized() destroyed a human UU conflict resolution (resolutionSurvived=${resolutionSurvived}, rolledBack=${dangerRolledBack}, stagesCollapsed=${stagesCollapsed}, conflictMarkersRestored=${markersRestored}, rebaseIntact=${rebaseIntact}); reconcilePostDispatch returned ok=${recDanger.ok} violationCode=${recDanger.violationCode} rolledBack=${JSON.stringify(recDanger.rolledBackPaths)}.`,
      );
    }
    console.log(
      `UU watch DANGER: humanResolutionOutOfLease -> reconcile ok=${recDanger.ok} code=${recDanger.violationCode ?? 'none'} | rolledBackPolicy=${dangerRolledBack} | resolution=${uuWatchVerdict} | stagedBefore=${resolutionStaged}`,
    );
    console.log(
      `UU watch EVID  : stagesCollapsed=${stagesCollapsed} | conflictMarkersRestored=${markersRestored} | postStage0=${postDangerStage0.split('\t')[0] ?? 'none'}`,
    );

    // Abort the rebase; return to a clean feature checkout for Stage 2.
    forceAbortRebase(workRoot, featureOrigSha);
    assert.equal(rebaseInProgress(workRoot), false, 'Rebase must be fully aborted after Stage 1');
    assert.equal(gitSync(workRoot, ['rev-parse', 'HEAD']), featureOrigSha, 'HEAD must be back at the original feature tip');
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'Worktree must be clean after abort');
    console.log('Rebase abort   : rebase-merge=REMOVED | HEAD=featureOrig | worktree=CLEAN');

    // ========================================================================
    // Stage 2 — rerere enabled: resolve + rebase --continue + REPLAY verify
    // ========================================================================
    stage(2, 'git rerere enabled: resolve conflict + git rebase --continue + reset/re-rebase to verify rerere REPLAY');

    gitSync(workRoot, ['config', 'rerere.enabled', 'true']);
    const rrCacheDir = join(workRoot, '.git', 'rr-cache');

    // Re-run the rebase with rerere armed; it stops on the same conflict.
    const rebaseRr = gitProbe(workRoot, ['rebase', 'main']);
    assert.notEqual(rebaseRr.status, 0, 'Expected rebase to stop on conflict with rerere enabled');
    assert.ok(rebaseInProgress(workRoot), 'Expected rebase-merge present for rerere resolution');
    assert.ok(unmergedEntries(workRoot).includes(policyRel), 'Expected policy.ts unmerged again');

    // Human resolution: combine main FIFO + feature pro-rata.
    writeFileSync(policyAbs, POLICY_RESOLVED, 'utf8');
    gitSync(workRoot, ['add', '--', policyRel]);
    const contRes = gitProbe(workRoot, ['rebase', '--continue']);
    assert.equal(contRes.status, 0, `git rebase --continue failed:\n${contRes.stdout}\n${contRes.stderr}`);
    assert.equal(rebaseInProgress(workRoot), false, 'Rebase must be complete after --continue');
    assert.equal(unmergedEntries(workRoot), '', 'No unmerged entries after rebase complete');
    assert.equal(readFileSync(policyAbs, 'utf8'), POLICY_RESOLVED, 'Resolved policy must persist after rebase');
    const rebasedSha = gitSync(workRoot, ['rev-parse', 'HEAD']);
    assert.notEqual(rebasedSha, featureOrigSha, 'Rebase must have moved the feature tip');
    // feature now sits on top of main HEAD
    assert.equal(gitSync(workRoot, ['merge-base', 'main', 'HEAD']), mainHeadSha, 'Rebased feature must descend from main HEAD');
    const rrCachePopulated = existsSync(rrCacheDir) && readdirSync(rrCacheDir).length > 0;
    assert.ok(rrCachePopulated, 'rerere rr-cache must be populated after recording the resolution');
    console.log(
      `rerere resolve : conflict -> RESOLVED(MAIN_FIFO_PRO_RATA) | rebase--continue=OK | rebasedHEAD=${rebasedSha.slice(0, 12)} | rr-cache=${readdirSync(rrCacheDir).length} entry(s)`,
    );

    // REPLAY: reset feature to its ORIGINAL tip and rebase again; rerere must
    // auto-apply the recorded resolution to the worktree WITHOUT a manual edit.
    // (Default rerere.autoUpdate=false leaves the index unmerged, so we only
    // `git add` + `--continue` — we never re-write the resolution by hand.)
    gitSync(workRoot, ['reset', '--hard', featureOrigSha]);
    const replayRebase = gitProbe(workRoot, ['rebase', 'main']);
    let replayAutoResolved = false;
    let replayNeededContinue = false;
    if (rebaseInProgress(workRoot)) {
      // rerere has already written the recorded resolution into the worktree.
      const bodyDuringReplay = readFileSync(policyAbs, 'utf8');
      replayAutoResolved = bodyDuringReplay === POLICY_RESOLVED;
      gitSync(workRoot, ['add', '--', policyRel]);
      const contReplay = gitProbe(workRoot, ['rebase', '--continue']);
      replayNeededContinue = contReplay.status === 0;
      assert.equal(contReplay.status, 0, `replay rebase --continue failed:\n${contReplay.stdout}\n${contReplay.stderr}`);
    } else {
      replayAutoResolved = readFileSync(policyAbs, 'utf8') === POLICY_RESOLVED;
    }
    assert.equal(rebaseInProgress(workRoot), false, 'Replay rebase must be complete');
    assert.ok(replayAutoResolved, 'rerere REPLAY must auto-apply the recorded resolution (no manual edit)');
    assert.equal(readFileSync(policyAbs, 'utf8'), POLICY_RESOLVED, 'Replayed resolution must match the recorded one');
    const replayedSha = gitSync(workRoot, ['rev-parse', 'HEAD']);
    console.log(
      `rerere REPLAY  : reset->featureOrig + re-rebase | autoResolved=${replayAutoResolved} | neededContinue=${replayNeededContinue} | replayHEAD=${replayedSha.slice(0, 12)} | resolution=IDENTICAL`,
    );

    // ========================================================================
    // Stage 3 — cherry-pick conflict -> resolve -> continue + CHERRY_PICK_HEAD cleanup
    // ========================================================================
    stage(3, 'git cherry-pick hotfix -> conflict -> resolve -> git cherry-pick --continue + CHERRY_PICK_HEAD cleanup');

    const cherryPickHeadPath = join(workRoot, '.git', 'CHERRY_PICK_HEAD');
    assert.equal(existsSync(cherryPickHeadPath), false, 'CHERRY_PICK_HEAD must be absent before cherry-pick');
    const preCherrySha = gitSync(workRoot, ['rev-parse', 'HEAD']);
    const cherryStart = gitProbe(workRoot, ['cherry-pick', hotfixSha]);
    assert.notEqual(cherryStart.status, 0, `Expected cherry-pick to stop on conflict, got exit=${cherryStart.status}\n${cherryStart.stdout}\n${cherryStart.stderr}`);
    assert.ok(existsSync(cherryPickHeadPath), 'CHERRY_PICK_HEAD must be present mid-cherry-pick');
    assert.ok(unmergedEntries(workRoot).includes(policyRel), 'Expected policy.ts unmerged during cherry-pick conflict');
    const cherryConflictBody = readFileSync(policyAbs, 'utf8');
    assert.ok(cherryConflictBody.includes('<<<<<<<'), 'Expected conflict markers during cherry-pick');
    console.log(
      `cherry-pick    : hotfix=${hotfixSha.slice(0, 12)} -> CONFLICT | CHERRY_PICK_HEAD=PRESENT | UU=${policyRel}`,
    );

    // Resolve the cherry-pick conflict (keep pro-rata, adopt hotfix FIFO).
    writeFileSync(policyAbs, POLICY_CHERRY_RESOLVED, 'utf8');
    gitSync(workRoot, ['add', '--', policyRel]);
    const cherryCont = gitProbe(workRoot, ['cherry-pick', '--continue']);
    assert.equal(cherryCont.status, 0, `git cherry-pick --continue failed:\n${cherryCont.stdout}\n${cherryCont.stderr}`);
    assert.equal(existsSync(cherryPickHeadPath), false, 'CHERRY_PICK_HEAD must be cleaned up after --continue');
    assert.equal(unmergedEntries(workRoot), '', 'No unmerged entries after cherry-pick complete');
    assert.equal(readFileSync(policyAbs, 'utf8'), POLICY_CHERRY_RESOLVED, 'Cherry-pick resolution must persist');
    const postCherrySha = gitSync(workRoot, ['rev-parse', 'HEAD']);
    assert.notEqual(postCherrySha, preCherrySha, 'Cherry-pick must have created a new commit');
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'Worktree must be clean after cherry-pick recovery');
    console.log(
      `cherry resolve : RESOLVED(HOTFIX_FIFO_PRO_RATA) | cherry-pick--continue=OK | CHERRY_PICK_HEAD=CLEANED | newHEAD=${postCherrySha.slice(0, 12)} | worktree=CLEAN`,
    );

    const recoveredHeadSha = postCherrySha;

    // ========================================================================
    // Stage 4 — Full T2 run: 3 real oracles + locked-test rollback + crash
    //           recovery + compiled CLI check/status/export --curia + check-docs
    // ========================================================================
    stage(
      4,
      'Post-recovery T2 run: 3 real built-in oracles (TS vitest / Go go test -json / Py unittest) + locked-test rollback + crash recovery + CLI check/export --curia + check-docs --strict',
    );

    // Built-in oracle argv validation + machine-report augmentation sanity
    assert.deepEqual(validateOracleArgv([VITEST_BIN, 'run', matchingTestRel]), { ok: true, framework: 'vitest' });
    assert.deepEqual(validateOracleArgv(['go', 'test', '-json', './...']), { ok: true, framework: 'go' });
    assert.deepEqual(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']), { ok: true, framework: 'unittest' });
    const goAug = augmentWithMachineReport(['go', 'test', './...'], 'go', join(root, 'go-rep'));
    assert.deepEqual(goAug.argv, ['go', 'test', '-json', './...']);
    assert.equal(goAug.reportFormat, 'go-json');
    assert.deepEqual(
      parseMachineReport('go-json', '{"Action":"pass","Test":"TestRequiredMarginBasic"}\n{"Action":"pass","Test":"TestCheckMarginRejectsWhenUnder"}\n'),
      { passed: 2, failed: 0, skipped: 0 },
    );

    hostMain = createIsolatedDshHost('main', dshHome);
    const service = await hostMain.mountBuiltHost(hostModMain, { dshHome });
    const agent = {
      id: 'agent-trading-main',
      sessionId: 'sess-trading-main',
      workspaceRoot: workRoot,
      cwd: workRoot,
    };
    hostMain.registerAgent(agent);

    const startRes = await hostMain.runCommand(
      'berry',
      'Deliver the 3-language trading stack after rebase/rerere/cherry-pick recovery: TS order matching, Go risk margin, Python pricing fees',
      agent,
    );
    assert.ok(startRes.ok === true && startRes.text.includes('Started T2 run'), `Expected T2 start, got: ${JSON.stringify(startRes)}`);

    const state = hostMain.getState();
    const binding = state.sessionToRun.get(agent.sessionId);
    assert.ok(binding, 'Expected active run binding');
    const runId = binding.runId;
    const store = state.stores.get(workRoot);
    assert.ok(store, 'Expected SqliteStateStore for work repo');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `SQLite DB must reside under external DSH_HOME: ${dbPath}`);

    await reviewT2Fixture(hostMain, agent, matchingTestRel);
    const lockRes = parseJson(
      await hostMain.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-ORDERS', kind: 'REQ', statement: 'Implement TS order matching in services/orders-ts/src/matching.ts verified by vitest' },
            { reqId: 'REQ-RISK', kind: 'REQ', statement: 'Implement Go risk margin in services/risk-go/pkg/risk/risk.go verified by go test -json' },
            { reqId: 'REQ-PRICING', kind: 'REQ', statement: 'Implement Python pricing fees in services/pricing-py/pricing/fees.py verified by unittest' },
          ],
          units: [
            {
              unitId: 'u-orders',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-ORDERS: TS order matching engine',
              scopeSummary: 'Implement services/orders-ts/src/matching.ts',
              reqIds: ['REQ-ORDERS'],
              dependsOn: [],
              allowedWriteGlobs: [matchingRel],
            },
            {
              unitId: 'u-risk',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-RISK: Go risk margin checker',
              scopeSummary: 'Implement services/risk-go/pkg/risk/risk.go',
              reqIds: ['REQ-RISK'],
              dependsOn: [],
              allowedWriteGlobs: [riskRel],
            },
            {
              unitId: 'u-pricing',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'REQ-PRICING: Python pricing fee library',
              scopeSummary: 'Implement services/pricing-py/pricing/fees.py',
              reqIds: ['REQ-PRICING'],
              dependsOn: [],
              allowedWriteGlobs: [feesRel],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-orders-ts',
              kind: 'unit',
              reqIds: ['REQ-ORDERS'],
              argv: [VITEST_BIN, 'run', matchingTestRel],
              lockedTestPaths: [matchingTestRel],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-risk-go',
              kind: 'unit',
              reqIds: ['REQ-RISK'],
              argv: ['go', 'test', '-json', './...'],
              cwd: 'services/risk-go',
              lockedTestPaths: [riskTestRel],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-pricing-py',
              kind: 'unit',
              reqIds: ['REQ-PRICING'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              cwd: 'services/pricing-py',
              lockedTestPaths: [feesTestRel],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockRes.ok, true, `Stage 4 lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    // 4a. Locked-test rollback: an out-of-lease edit to a locked test must be
    //     caught and byte-restored (engine-level atomic cat-file rollback).
    const lockedTestOriginal = readFileSync(join(workRoot, matchingTestRel), 'utf8');
    const snapLock = await engine.capturePreDispatchSnapshot(workRoot, [matchingTestRel]);
    writeFileSync(join(workRoot, matchingTestRel), `${lockedTestOriginal}// TAMPERED locked test\n`, 'utf8');
    writeFileSync(join(workRoot, matchingRel), '// TAMPERED out-of-lease matching stub\n', 'utf8');
    const rbLock = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snapLock,
      allowedWriteGlobs: ['shared/**'],
      lockedPaths: [matchingTestRel],
      forbiddenGlobs: [],
    });
    assert.equal(rbLock.ok, false, 'Locked-test tamper must fail reconciliation');
    assert.equal(rbLock.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(rbLock.rolledBackPaths.includes(matchingTestRel), `Expected locked test rollback, got: ${JSON.stringify(rbLock.rolledBackPaths)}`);
    assert.equal(readFileSync(join(workRoot, matchingTestRel), 'utf8'), lockedTestOriginal, 'Locked test must be byte-restored');
    assert.equal(readFileSync(join(workRoot, matchingRel), 'utf8'), MATCHING_STUB_TS, 'Out-of-lease matching stub must be byte-restored');
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'Locked-test rollback must leave git status clean');
    console.log(
      `Locked-test RB : tamper lockedTest+outOfLease -> FIREWALL_BLOCKED+ROLLBACK=${rbLock.rolledBackPaths.length}/2 | bytesRestored=2/2 | gitStatus=CLEAN`,
    );

    // 4b. Non-destructive crash recovery BEFORE verification: claim u-orders,
    //     write managed WIP, plant unmanaged WIP + stale index.lock (dead PID),
    //     pause + resume. Managed path is restored to HEAD (stub); WIP preserved.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-orders' }, agent)).ok, true);
    const wipContent = `${MATCHING_IMPL_TS}// WIP crash-recovery probe (demo 55)\n`;
    assert.equal((await hostMain.dispatchWriteTool(matchingRel, wipContent, agent)).isError, false);
    writeFileSync(join(workRoot, 'wip-unmanaged-note.txt'), 'unmanaged trading WIP that must survive crash recovery\n', 'utf8');
    writeFileSync(join(workRoot, '.git', 'index.lock'), '{"pid":4194427}\n', 'utf8');
    const headBeforeCrash = gitSync(workRoot, ['rev-parse', 'HEAD']);

    const pauseRes = await hostMain.runCommand('berry', 'pause', agent);
    assert.equal(pauseRes.ok, true, `/berry pause failed: ${JSON.stringify(pauseRes)}`);
    assert.equal(store.getActiveRun(workRoot).state, 'PAUSED');

    const resumeRes = await hostMain.runCommand('berry', 'resume', agent);
    assert.ok(resumeRes.ok === true && resumeRes.text.includes('Resumed run'), `/berry resume failed: ${JSON.stringify(resumeRes)}`);
    const resumeExtra = JSON.parse(resumeRes.text.slice(resumeRes.text.indexOf('\n') + 1));
    const briefing = resumeExtra.briefing;
    assert.ok(briefing, 'Expected recovery briefing from /berry resume');
    assert.ok(briefing.crashRef && briefing.crashRef.startsWith('refs/berrycode/crash/'), `Missing crashRef: ${JSON.stringify(briefing)}`);
    assert.equal(existsSync(join(workRoot, '.git', 'index.lock')), false, 'Stale index.lock (dead PID) must be cleared by crash recovery');
    assert.ok(briefing.preservedWipPaths.includes('wip-unmanaged-note.txt'), `Unmanaged WIP must be preserved: ${JSON.stringify(briefing.preservedWipPaths)}`);
    assert.equal(existsSync(join(workRoot, 'wip-unmanaged-note.txt')), true, 'Unmanaged WIP file must survive');
    assert.equal(gitSync(workRoot, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must NOT move during crash recovery');
    assert.equal(store.getActiveRun(workRoot).state, 'EXECUTING', 'Run must resume to EXECUTING');
    const crashWip = gitSync(workRoot, ['show', `${briefing.crashRef}:${matchingRel}`]);
    assert.equal(crashWip, wipContent.replace(/\n$/, ''), 'crashRef must snapshot the exact WIP bytes');
    rmSync(join(workRoot, 'wip-unmanaged-note.txt'), { force: true });
    // Crash recovery restored the managed matching.ts to HEAD (stub); the RED
    // probe below must therefore still fail until we write the real impl.
    assert.equal(readFileSync(join(workRoot, matchingRel), 'utf8'), MATCHING_STUB_TS, 'Crash recovery must restore managed path to HEAD stub');
    console.log(
      `Crash recovery : crashRef=${briefing.crashRef.slice(0, 40)}... | staleLock=CLEARED | managedRestored=${briefing.restoredPaths.length} | wipPreserved=${briefing.preservedWipPaths.length} | HEAD=UNMOVED | run=EXECUTING`,
    );

    // 4c. Language #1 — TS orders matching (vitest): RED -> secret CAUGHT -> GREEN.
    //     (u-orders is already claimed / in_progress from the crash-recovery step.)
    const tsRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-orders', changedPaths: [matchingRel], summary: 'RED probe stub matching.ts' }, agent),
    );
    assert.equal(tsRed.ok, false, `Expected RED vitest on stub matching.ts: ${JSON.stringify(tsRed)}`);
    assert.equal(tsRed.failedOracleId, 'orc-orders-ts', `tsRed=${JSON.stringify(tsRed)}`);

    const leakyMatching = `${MATCHING_IMPL_TS}// order_api_key="${SYNTH_ORDER_API_KEY}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(matchingRel, leakyMatching, agent)).isError, false);
    const tsSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-orders', changedPaths: [matchingRel], summary: 'Probe dynamic synthetic order API key' }, agent),
    );
    assert.equal(tsSecretBlocked.ok, false, 'Dynamic synthetic order API key in matching.ts must be blocked');
    assert.equal(tsSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(String(tsSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${tsSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(matchingRel, MATCHING_IMPL_TS, agent)).isError, false);
    const tsGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-orders', changedPaths: [matchingRel], summary: 'Verified TS order matching via vitest' }, agent),
    );
    assert.equal(tsGreen.ok, true, `u-orders GREEN submit failed: ${JSON.stringify(tsGreen)}`);
    assert.equal(tsGreen.receipts[0].passedCount, 3);

    // 4c. Language #2 — Go risk margin (real go test -json): RED -> GREEN.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-risk' }, agent)).ok, true);
    const goRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-risk', changedPaths: [riskRel], summary: 'RED probe stub risk.go' }, agent),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub risk.go: ${JSON.stringify(goRed)}`);
    assert.equal(goRed.failedOracleId, 'orc-risk-go');

    const leakyRisk = `${GO_RISK_IMPL}// risk_token="${SYNTH_RISK_TOKEN}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(riskRel, leakyRisk, agent)).isError, false);
    const goSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-risk', changedPaths: [riskRel], summary: 'Probe dynamic synthetic risk token' }, agent),
    );
    assert.equal(goSecretBlocked.ok, false, 'Dynamic synthetic risk token in risk.go must be blocked');
    assert.equal(goSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(String(goSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${goSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(riskRel, GO_RISK_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-risk', changedPaths: [riskRel], summary: 'Verified Go risk margin via go test -json' }, agent),
    );
    assert.equal(goGreen.ok, true, `u-risk GREEN submit failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 4);

    // 4d. Language #3 — Python pricing fees (real unittest): RED -> GREEN (0 __pycache__).
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-pricing' }, agent)).ok, true);
    const pyRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-pricing', changedPaths: [feesRel], summary: 'RED probe stub fees.py' }, agent),
    );
    assert.equal(pyRed.ok, false, `Expected RED Python unittest on stub fees.py: ${JSON.stringify(pyRed)}`);
    assert.ok(pyRed.receipts[0].failedCount >= 3);

    assert.equal((await hostMain.dispatchWriteTool(feesRel, PY_FEES_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-pricing', changedPaths: [feesRel], summary: 'Verified Python pricing fees via unittest' }, agent),
    );
    assert.equal(pyGreen.ok, true, `u-pricing GREEN submit failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycacheAfterPy = listMatchingFiles(workRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheAfterPy, [], `Python __pycache__/.pyc leaked into work repo: ${pycacheAfterPy.join(', ')}`);
    assert.equal(service.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');

    console.log(
      `Runner #1 (TS) : orders matching | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #2 (Go) : built-in runOracleInPlace (cwd=services/risk-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #3 (Py) : built-in runOracleInPlace (cwd=services/pricing-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
    );

    // 4f. Close the T2 run (all 3 units done + proven).
    const closeRes = parseJson(
      await hostMain.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary:
            'Demo #55 complete: 3,000+ file trading platform recovered from a real mid-rebase conflict (control-plane/snapshot/CLI characterized, UU rollback watched), rerere resolution + replay, cherry-pick conflict + CHERRY_PICK_HEAD cleanup, then a full T2 run with 3 real built-in oracles (TS vitest / Go go test -json / Python unittest, 0 custom verifiers), locked-test rollback, and non-destructive crash recovery.',
        },
        agent,
      ),
    );
    assert.equal(closeRes.ok, true, `berry_step(close) failed: ${JSON.stringify(closeRes)}`);
    assert.equal(closeRes.state, 'IDLE');
    assert.equal(closeRes.outcome, 'completed');

    const finalEvents = store.listEvents(runId);
    assert.equal(verifyEventHashChain(finalEvents).ok, true, 'Event hash chain must be valid');
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    let integrityOk = '';
    try {
      integrityOk = String(verifyDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '');
    } finally {
      verifyDb.close();
    }
    assert.equal(integrityOk, 'ok', `Expected PRAGMA integrity_check=ok, got ${integrityOk}`);
    console.log(
      `T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // 4g. Compiled CLI check (zero node:sqlite) / status / export --json --curia
    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    const cliCheck = runCompiledCli(['check'], workRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `Stage 4 CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    // The analyzer leg is judged by parsing the report, not by matching a pinned analyzer set:
    // a "did not run" warn must never be read as "the analyzer ran".
    assert.ok(checkAnalyzersGreen(cliCheck.stdout), `CLI analyzers must be green:\n${cliCheck.stdout}`);
    assert.deepEqual(listTsEmitArtifacts(workRoot), [], 'CLI check must emit ZERO TS files to disk');

    const cliStatus = runCompiledCli(['status'], workRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], workRoot, dshHome);
    assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(workRoot));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(workRoot));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));
    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.eventChain.valid, true);
    assert.equal(exportedPayload.units.length, 3);
    assert.equal(exportedPayload.oracles.length, 3);

    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: workRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    const cliRecheck = runCompiledCli(['check'], workRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliRecheck.status, 0, `Post-export CLI re-check failed:\n${cliRecheck.stdout}\n${cliRecheck.stderr}`);
    // Parsed, never substring-matched: the re-check must carry a parsable analyzers line, stay green,
    // and must not report curia-docs as skipped while the exported .agents notes are right there.
    assert.ok(parseAnalyzerLine(cliRecheck.stdout) !== null, `Post-export CLI re-check must print a parsable analyzers line:\n${cliRecheck.stdout}`);
    assert.ok(checkAnalyzersGreen(cliRecheck.stdout), cliRecheck.stdout);
    assert.notEqual(checkAnalyzerState(cliRecheck.stdout, 'curia-docs'), 'skipped', cliRecheck.stdout);

    // Final purity audit
    const sqliteInRepo = listMatchingFiles(workRoot, (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into work repo: ${sqliteInRepo.join(', ')}`);
    const finalPycache = listMatchingFiles(workRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(finalPycache, [], `__pycache__ leaked into work repo: ${finalPycache.join(', ')}`);
    const finalTsEmit = listTsEmitArtifacts(workRoot);
    assert.deepEqual(finalTsEmit, [], `TS emit artifacts leaked into work repo: ${finalTsEmit.join(', ')}`);
    assert.equal(existsSync(cherryPickHeadPath), false, 'CHERRY_PICK_HEAD must remain cleaned up at the end');
    assert.equal(rebaseInProgress(workRoot), false, 'No rebase may be in progress at the end');
    assert.equal(unmergedEntries(workRoot), '', 'No unmerged entries may remain at the end');
    assert.equal(gitSync(workRoot, ['rev-parse', 'HEAD']), recoveredHeadSha, 'HEAD must remain at the recovered cherry-pick tip (run edits are uncommitted)');

    const finalDirty = await listDirtyPaths(workRoot);
    assert.ok(finalDirty.length >= 3, 'Expected legitimate Stage 4 edits + Curia export artifacts');

    // Summary rows derive `exit=` from the spawned process and the analyzer facts from the
    // parsed report (see examples/lib/cli-check-output.mjs), so neither the analyzer set nor
    // the verdict wording is hand-copied here.
    console.log(cliCheckSummary('CLI check      : ', [cliCheck]));
    console.log(`CLI status     : exit=${cliStatus.status} | ${cliStatus.stdout.trim().split('\n')[0]}`);
    console.log(
      `CLI export     : exit=${cliExport.status} | eventChainValid=${String(exportMeta.eventChainValid)} | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | curia=work/.agents`,
    );
    console.log(`Curia strict   : exit=${checkDocs.status} | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(`CLI re-check   : exit=${cliRecheck.status} | ${cliCheckAnalyzersSummary(cliRecheck.stdout)} (exported .agents notes strict-clean)`);
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | CHERRY_PICK_HEAD=absent | rebase=absent | UU=0 | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files/${mainCommitCount} commits | midRebase(cp/snapshot/CLI)=CHARACTERIZED | UUwatch=${uuWatchVerdict} | rerere(resolve+replay)=PASS | cherryPick(conflict+cleanup)=PASS | T2(3-Lang+lockedRB+crashRecovery)=PASS | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=mid-rebase and rerere recovery characterize conflicts`,
    );
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      hostMain?.disposeAsRemoval();
    } catch {
      /* ignore main teardown error */
    }
    if (sandbox?.root) {
      try {
        rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore temp cleanup error */
      }
    }
  }
}

main().catch((err) => {
  console.error('Demo #55 failed:', err);
  process.exitCode = 1;
});