#!/usr/bin/env node
/**
 * Large-Project Demo #13: 6-Package, 400+ File Enterprise SaaS TypeScript/TSX Monorepo
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` in an isolated temp Git repo + external $DSH_HOME (100% cleaned in finally).
 *
 * Run with: node examples/run-enterprise-saas-monorepo-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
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
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(76));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

const PACKAGES = [
  'packages/kernel',
  'packages/auth',
  'packages/billing',
  'packages/analytics',
  'apps/api-server',
  'apps/web-dashboard',
];

const ARCH_MANIFEST_YAML = [
  'layers:',
  '  - name: kernel',
  '    globs:',
  '      - "packages/kernel/**"',
  '    forbid_imports:',
  '      - "packages/auth"',
  '      - "packages/billing"',
  '      - "packages/analytics"',
  '      - "apps/api-server"',
  '      - "apps/web-dashboard"',
  '      - "../auth"',
  '      - "../billing"',
  '      - "../analytics"',
  '      - "../../auth"',
  '      - "../../billing"',
  '      - "../../analytics"',
  '      - "apps/"',
  '  - name: auth',
  '    globs:',
  '      - "packages/auth/**"',
  '    forbid_imports:',
  '      - "packages/billing"',
  '      - "packages/analytics"',
  '      - "apps/api-server"',
  '      - "apps/web-dashboard"',
  '      - "../billing"',
  '      - "../analytics"',
  '      - "../../billing"',
  '      - "../../analytics"',
  '      - "apps/"',
  '  - name: billing',
  '    globs:',
  '      - "packages/billing/**"',
  '    forbid_imports:',
  '      - "packages/analytics"',
  '      - "apps/api-server"',
  '      - "apps/web-dashboard"',
  '      - "../analytics"',
  '      - "../../analytics"',
  '      - "apps/"',
  '  - name: analytics',
  '    globs:',
  '      - "packages/analytics/**"',
  '    forbid_imports:',
  '      - "apps/api-server"',
  '      - "apps/web-dashboard"',
  '      - "apps/"',
  '  - name: api-server',
  '    globs:',
  '      - "apps/api-server/**"',
  '    forbid_imports:',
  '      - "apps/web-dashboard"',
  '      - "../web-dashboard"',
  '      - "../../web-dashboard"',
  '  - name: web-dashboard',
  '    globs:',
  '      - "apps/web-dashboard/**"',
  '    forbid_imports: []',
  'canonical_owners:',
  '  formatMoneyCents: packages/kernel/src/money.ts',
  '  normalizeTenantId: packages/kernel/src/tenant.ts',
  '  verifyTenantSession: packages/auth/src/session.ts',
  'public_api:',
  '  packages/kernel/src/money.ts:',
  '    - formatMoneyCents',
  '  packages/kernel/src/tenant.ts:',
  '    - normalizeTenantId',
  '',
].join('\n');

function makeTsconfig(isTsx = false) {
  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022'],
        types: [],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        ...(isTsx ? { jsx: 'preserve' } : {}),
      },
      include: isTsx ? ['src/**/*.ts', 'src/**/*.tsx'] : ['src/**/*.ts'],
    },
    null,
    2,
  );
}

function ensureBuiltArtifacts() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function countSourceFiles(dir) {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(?:ts|tsx|mjs)$/i.test(entry.name)) count += 1;
    }
  }
  return count;
}

function listDbFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.db(?:-wal|-shm)?$/i.test(entry.name)) found.push(full);
    }
  }
  return found;
}

function queryDepIndex(dbPath, runId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare(
        "SELECT source_id, repo_path FROM dep_index WHERE run_id = ? AND source_kind = 'oracle' ORDER BY source_id, repo_path",
      )
      .all(runId);
    const byOracle = new Map();
    for (const row of rows) {
      const list = byOracle.get(row.source_id) ?? [];
      list.push(String(row.repo_path));
      byOracle.set(row.source_id, list);
    }
    return byOracle;
  } finally {
    ro.close();
  }
}

function queryOracleStates(dbPath, runId) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = ro
      .prepare('SELECT oracle_id, proof_status, dirty_epoch, proven_epoch FROM oracles WHERE run_id = ? ORDER BY oracle_id')
      .all(runId);
    return new Map(
      rows.map((r) => [
        String(r.oracle_id),
        { proofStatus: String(r.proof_status), dirtyEpoch: Number(r.dirty_epoch), provenEpoch: r.proven_epoch },
      ]),
    );
  } finally {
    ro.close();
  }
}

function createEnterpriseSaasMonorepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-enterprise-saas-demo-')));
  const repoRoot = join(root, 'repo');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const seed = {
    '.gitignore': 'node_modules/\ndist/\n',
    'package.json': JSON.stringify(
      {
        name: 'enterprise-saas-monorepo',
        private: true,
        type: 'module',
        workspaces: ['packages/*', 'apps/*'],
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
      "    setupFiles: ['./tests/vitest.setup.mjs'],",
      '  },',
      '};',
      '',
    ].join('\n'),
    'tests/vitest.setup.mjs': [
      'globalThis.__SAAS_TEST_ENV__ = {',
      "  defaultCurrency: 'USD',",
      '  taxBps: 800,',
      '  seatPricesCents: { starter: 1500, growth: 3500, enterprise: 7500 },',
      '};',
      '',
    ].join('\n'),
    '.berrycode/arch-manifest.yaml': ARCH_MANIFEST_YAML,
    'docs/SAAS_ARCH.md': [
      '# Enterprise SaaS Monorepo Architecture Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Strict 6-layer workspace hierarchy: `kernel -> auth -> billing -> analytics -> api-server -> web-dashboard`.',
      '',
    ].join('\n'),

    // Per-package tsconfig.json (intentionally NO root tsconfig.json!)
    'packages/kernel/tsconfig.json': makeTsconfig(false),
    'packages/auth/tsconfig.json': makeTsconfig(false),
    'packages/billing/tsconfig.json': makeTsconfig(false),
    'packages/analytics/tsconfig.json': makeTsconfig(false),
    'apps/api-server/tsconfig.json': makeTsconfig(false),
    'apps/web-dashboard/tsconfig.json': makeTsconfig(true),

    // Layer 1: packages/kernel
    'packages/kernel/src/money.ts': [
      'export interface MoneyAmount {',
      '  readonly cents: number;',
      '  readonly currency: string;',
      '}',
      '',
      'export function formatMoneyCents(cents: number, currency = "USD"): string {',
      '  return `${currency} ${cents}`;',
      '}',
      '',
    ].join('\n'),
    'packages/kernel/src/tenant.ts': [
      'export type TenantId = string;',
      '',
      'export function normalizeTenantId(raw: string): TenantId {',
      '  return raw.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");',
      '}',
      '',
    ].join('\n'),
    'packages/kernel/tests/money.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { formatMoneyCents } from '../src/money.ts';",
      "import { normalizeTenantId } from '../src/tenant.ts';",
      '',
      "test('formatMoneyCents formats minor units with sign and currency code', () => {",
      "  assert.equal(formatMoneyCents(7500, 'USD'), 'USD 75.00');",
      "  assert.equal(formatMoneyCents(-499, 'eur'), '-EUR 4.99');",
      "  assert.equal(normalizeTenantId(' Acme_Corp '), 'acme-corp');",
      '});',
      '',
    ].join('\n'),

    // Layer 2: packages/auth (session.ts intentionally absent until u-auth!)
    'packages/auth/tests/session.test.ts': [
      "import { issueTenantSession, verifyTenantSession } from '../src/session.ts';",
      '',
      "describe('packages/auth tenant sessions', () => {",
      "  it('issues and verifies signed tenant session headers', () => {",
      "    const sess = issueTenantSession('Acme_Corp', 'enterprise');",
      "    expect(sess.tenantId).toBe('acme-corp');",
      "    expect(sess.plan).toBe('enterprise');",
      '    const verified = verifyTenantSession(sess.token);',
      "    expect(verified).toEqual({ tenantId: 'acme-corp', plan: 'enterprise' });",
      "    expect(verifyTenantSession('invalid-header')).toBeNull();",
      '  });',
      '});',
      '',
    ].join('\n'),

    // Layer 3: packages/billing (invoice.ts intentionally absent until u-billing!)
    'packages/billing/src/pricing.ts': [
      'export type SaaSPlan = "starter" | "growth" | "enterprise";',
      '',
      'export const DEFAULT_TAX_BPS = 800;',
      '',
      'const PLAN_SEAT_CENTS: Readonly<Record<SaaSPlan, number>> = {',
      '  starter: 1500,',
      '  growth: 3500,',
      '  enterprise: 7500,',
      '};',
      '',
      'export function calculateSeatSubtotal(plan: SaaSPlan, seats: number): number {',
      '  if (!Number.isInteger(seats) || seats <= 0) {',
      '    throw new RangeError("seats must be a positive integer");',
      '  }',
      '  return PLAN_SEAT_CENTS[plan] * seats;',
      '}',
      '',
    ].join('\n'),
    'packages/billing/tests/invoice.test.ts': [
      "import { calculateSubscriptionInvoice } from '../src/invoice.ts';",
      '',
      "describe('packages/billing subscription invoices', () => {",
      "  it('prices seats, computes tax, and formats display total via kernel', () => {",
      '    const env = (globalThis as Record<string, { defaultCurrency: string; taxBps: number }>).__SAAS_TEST_ENV__;',
      "    const inv = calculateSubscriptionInvoice({ tenantId: 'acme-corp', plan: 'growth' }, 4, env.taxBps);",
      "    expect(inv.tenantId).toBe('acme-corp');",
      '    expect(inv.subtotalCents).toBe(14000);',
      '    expect(inv.taxCents).toBe(1120);',
      '    expect(inv.totalCents).toBe(15120);',
      "    expect(inv.displayTotal).toBe('USD 151.20');",
      '  });',
      '});',
      '',
    ].join('\n'),
    'packages/billing/tests/checkout-integration.test.ts': [
      "import { issueTenantSession, verifyTenantSession } from '../../auth/src/session.ts';",
      "import { calculateSubscriptionInvoice } from '../src/invoice.ts';",
      '',
      "describe('cross-package auth -> billing checkout integration', () => {",
      "  it('flows authenticated enterprise session cleanly into formatted invoice', () => {",
      '    const env = (globalThis as Record<string, { taxBps: number }>).__SAAS_TEST_ENV__;',
      "    const sess = issueTenantSession('Orbital_Labs', 'enterprise');",
      '    const principal = verifyTenantSession(sess.token);',
      '    expect(principal).not.toBeNull();',
      '    const inv = calculateSubscriptionInvoice(principal!, 2, env.taxBps);',
      "    expect(inv.tenantId).toBe('orbital-labs');",
      '    expect(inv.subtotalCents).toBe(15000);',
      '    expect(inv.taxCents).toBe(1200);',
      '    expect(inv.totalCents).toBe(16200);',
      "    expect(inv.displayTotal).toBe('USD 162.00');",
      '  });',
      '});',
      '',
    ].join('\n'),

    // Layer 4: packages/analytics
    'packages/analytics/tests/metering.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { summarizeTenantUsage } from '../src/metering.ts';",
      '',
      "test('summarizeTenantUsage aggregates seats and invoiced total', () => {",
      "  const rec = summarizeTenantUsage('acme-corp', 4, 15120);",
      "  assert.equal(rec.tenantId, 'acme-corp');",
      '  assert.equal(rec.avgCentsPerSeat, 3780);',
      "  assert.equal(rec.formattedTotal, 'USD 151.20');",
      '});',
      '',
    ].join('\n'),

    // Layer 5: apps/api-server
    'apps/api-server/tests/checkout-handler.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { handleCheckoutRequest } from '../src/checkout-handler.ts';",
      '',
      "test('handleCheckoutRequest orchestrates kernel, auth, billing, and analytics', () => {",
      "  const res = handleCheckoutRequest({ rawTenant: 'Acme_Corp', plan: 'enterprise', seats: 2 });",
      '  assert.equal(res.status, 200);',
      "  assert.equal(res.tenantId, 'acme-corp');",
      "  assert.equal(res.displayTotal, 'USD 162.00');",
      '  assert.equal(res.avgCentsPerSeat, 8100);',
      '});',
      '',
    ].join('\n'),
    'apps/api-server/tests/audit-handler.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { buildComplianceAuditRecord } from '../src/audit-handler.ts';",
      '',
      "test('buildComplianceAuditRecord emits amended currency-precision audit entry', () => {",
      "  const entry = buildComplianceAuditRecord('Acme_Corp', 16200, 'usd');",
      "  assert.equal(entry.tenantId, 'acme-corp');",
      "  assert.equal(entry.formattedAmount, 'USD 162.00');",
      '  assert.equal(entry.precisionDigits, 2);',
      '});',
      '',
    ].join('\n'),

    // Layer 6: apps/web-dashboard (real TSX components with generics & arrows!)
    'apps/web-dashboard/src/jsx.d.ts': [
      'declare namespace JSX {',
      '  interface Element {',
      '    readonly type: unknown;',
      '    readonly props: Record<string, unknown>;',
      '  }',
      '  interface IntrinsicElements {',
      '    [elemName: string]: Record<string, unknown>;',
      '  }',
      '}',
      '',
    ].join('\n'),
    'apps/web-dashboard/src/components/Table.tsx': [
      'export interface TableProps<T> {',
      '  readonly rows?: readonly T[];',
      '  readonly onClick: () => number;',
      '}',
      '',
      'export function Table<T>(_props: TableProps<T>): JSX.Element {',
      '  return { type: "Table", props: {} };',
      '}',
      '',
    ].join('\n'),
    'apps/web-dashboard/src/components/BillingView.tsx': [
      'import { Table } from "./Table.tsx";',
      '',
      'export interface Row {',
      '  readonly tenantId: string;',
      '  readonly totalLabel: string;',
      '}',
      '',
      'export function renderBillingPreview(rows: readonly Row[]): JSX.Element {',
      '  return <Table<Row> rows={rows} onClick={() => rows.length} />;',
      '}',
      '',
    ].join('\n'),
    'apps/web-dashboard/src/components/AuditPanel.tsx': [
      'export interface AuditRow {',
      '  readonly tenantId: string;',
      '  readonly amount: string;',
      '}',
      '',
      'export function formatAuditRow(row: AuditRow): string {',
      '  return `${row.tenantId}: ${row.amount}`;',
      '}',
      '',
    ].join('\n'),
    'apps/web-dashboard/tests/dashboard.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import { resolve, dirname } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      '',
      "test('BillingView.tsx renders generic Table<Row> with arrow handler', () => {",
      "  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/BillingView.tsx'), 'utf8');",
      "  assert.ok(src.includes('<Table<Row> onClick={() => 1} />'));",
      "  assert.ok(src.includes('export function BillingDashboard'));",
      '});',
      '',
    ].join('\n'),
    'apps/web-dashboard/tests/audit-panel.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import { resolve, dirname } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      '',
      "test('AuditPanel.tsx renders generic compliance summary card', () => {",
      "  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/components/AuditPanel.tsx'), 'utf8');",
      "  assert.ok(src.includes('export function AuditPanelView'));",
      "  assert.ok(src.includes('<Table<AuditRow>'));",
      '});',
      '',
    ].join('\n'),
  };

  // Generate 400+ real modular .ts / .tsx files across all 6 workspace packages
  for (let i = 1; i <= 66; i += 1) {
    const id = String(i).padStart(2, '0');
    seed[`packages/kernel/src/domain/entity-${id}.ts`] =
      `export interface KernelEntity${id} { readonly id: string; readonly version: number; }\nexport const KERNEL_ENTITY_${id}_TAG = "kernel-entity-${id}";\n`;
    seed[`packages/auth/src/policies/policy-${id}.ts`] =
      `export interface AuthPolicy${id} { readonly code: string; readonly allow: boolean; }\nexport function evaluatePolicy${id}(role: string): boolean { return role === "admin" || role === "owner"; }\n`;
    seed[`packages/billing/src/ledger/rule-${id}.ts`] =
      `export interface LedgerRule${id} { readonly bps: number; readonly label: string; }\nexport function applyLedgerRule${id}(cents: number): number { return cents + ${i}; }\n`;
    seed[`packages/analytics/src/metrics/metric-${id}.ts`] =
      `export interface MetricPoint${id} { readonly name: string; readonly value: number; }\nexport function metricName${id}(tenant: string): string { return \`\${tenant}.metric.${id}\`; }\n`;
    seed[`apps/api-server/src/routes/route-${id}.ts`] =
      `export interface RouteSpec${id} { readonly path: string; readonly method: "GET" | "POST"; }\nexport const ROUTE_SPEC_${id}: RouteSpec${id} = { path: "/api/v1/resource-${id}", method: "GET" };\n`;
  }
  for (let i = 1; i <= 70; i += 1) {
    const id = String(i).padStart(2, '0');
    seed[`apps/web-dashboard/src/widgets/Widget${id}.tsx`] = [
      `import { Table } from "../components/Table.tsx";`,
      `export interface WidgetRow${id} { readonly key: string; readonly score: number; }`,
      `export function Widget${id}(rows: readonly WidgetRow${id}[]): JSX.Element {`,
      `  return <Table<WidgetRow${id}> rows={rows} onClick={() => rows.length + ${i}} />;`,
      `}`,
      '',
    ].join('\n');
  }

  writeFiles(repoRoot, seed);

  // Ignored node_modules/ & dist/ caches + workspace tsc symlink (zero root tsconfig.json!)
  mkdirSync(join(repoRoot, 'node_modules/.bin'), { recursive: true });
  mkdirSync(join(repoRoot, 'node_modules/.cache'), { recursive: true });
  mkdirSync(join(repoRoot, 'dist'), { recursive: true });
  symlinkSync(TSC_BIN, join(repoRoot, 'node_modules/.bin/tsc'));
  for (let i = 1; i <= 40; i += 1) {
    writeFileSync(
      join(repoRoot, `node_modules/.cache/chunk-${String(i).padStart(2, '0')}.json`),
      JSON.stringify({ chunk: i, cached: true }),
      'utf8',
    );
  }
  for (let i = 1; i <= 20; i += 1) {
    const id = String(i).padStart(2, '0');
    writeFileSync(
      join(repoRoot, `dist/bundle-${id}.js.map`),
      JSON.stringify({ version: 3, file: `bundle-${id}.js`, sources: [], mappings: '' }),
      'utf8',
    );
  }

  const git = (args) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    }).trim();

  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Berry Enterprise SaaS Demo']);
  git(['config', 'user.email', 'enterprise-saas@berrycode.local']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'chore: seed 6-package 400+ file enterprise SaaS monorepo']);

  // 24 additional real co-change commits (25 total commits!) via git fast-import for fast, reliable history seeding
  const headSha = git(['rev-parse', 'HEAD']);
  const baseTime = Math.floor(Date.now() / 1000) - 3600;
  const fiChunks = [];
  const fileContents = new Map();
  const readCurrent = (rel) => {
    if (!fileContents.has(rel)) fileContents.set(rel, readFileSync(join(repoRoot, rel), 'utf8'));
    return fileContents.get(rel);
  };
  const appendInline = (rel, line) => {
    const next = `${readCurrent(rel)}${line}\n`;
    fileContents.set(rel, next);
    const bytes = Buffer.byteLength(next, 'utf8');
    return `M 100644 inline ${rel}\ndata ${bytes}\n${next}\n`;
  };
  for (let c = 2; c <= 25; c += 1) {
    const idx = String(((c - 2) % 66) + 1).padStart(2, '0');
    const msg = `chore(monorepo): co-change history commit #${c}\n`;
    const ts = baseTime + c * 60;
    fiChunks.push(
      `commit refs/heads/main\n`,
      `committer Berry Enterprise SaaS Demo <enterprise-saas@berrycode.local> ${ts} +0000\n`,
      `data ${Buffer.byteLength(msg, 'utf8')}\n${msg}`,
      c === 2 ? `from ${headSha}\n` : '',
    );
    if (c % 2 === 0) {
      fiChunks.push(
        appendInline('packages/billing/src/pricing.ts', `// co-change-rev-${c}`),
        appendInline('packages/kernel/src/money.ts', `// co-change-rev-${c}`),
        appendInline('packages/auth/src/policies/policy-01.ts', `// co-change-rev-${c}`),
      );
    } else {
      fiChunks.push(
        appendInline(`apps/api-server/src/routes/route-${idx}.ts`, `// co-change-rev-${c}`),
        appendInline(`packages/analytics/src/metrics/metric-${idx}.ts`, `// co-change-rev-${c}`),
        appendInline(`apps/web-dashboard/src/widgets/Widget${idx}.tsx`, `// co-change-rev-${c}`),
      );
    }
  }
  const fiRes = spawnSync('git', ['fast-import', '--quiet'], {
    cwd: repoRoot,
    input: fiChunks.join(''),
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(fiRes.status, 0, `git fast-import failed: ${fiRes.stderr}`);
  git(['reset', '--hard', '-q', 'HEAD']);

  const commitCount = Number(git(['rev-list', '--count', 'HEAD']));
  const sourceFileCount = countSourceFiles(repoRoot);
  return { root, repoRoot, dshHome, commitCount, sourceFileCount };
}

function createEnterpriseDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const guards = [];
  const cleanups = [];
  const subagentActivations = [];
  let registeredProjection = null;
  let tokenSeq = 0;

  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: 'goal-enterprise-saas-13', objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: () => undefined,
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: {
      register: (proj) => {
        registeredProjection = proj;
        return () => {
          registeredProjection = null;
        };
      },
      appendPluginRecord: () => {},
    },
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
        return { id: `sub-saas-${idx}`, sessionId: `sess-sub-saas-${idx}` };
      },
      cancel: async () => {},
    },
    commands: {
      register: (def) => {
        commandsMap.set(def.name, def);
        return () => commandsMap.delete(def.name);
      },
    },
    tools: {
      register: (def, options) => {
        toolsMap.set(def.name, { def, when: options?.when ?? def.when });
        return () => toolsMap.delete(def.name);
      },
      guard: (fn) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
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
    getRegisteredProjection: () => registeredProjection,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit: (event, ...args) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    visibleToolsFor: (agent) => [...toolsMap.values()].filter((e) => e.when?.(agent) === true).map((e) => e.def.name),
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const entry = toolsMap.get(toolName);
      assert.ok(entry, `Tool not registered: ${toolName}`);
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
    const abs = join(repoRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    return { isError: false, content: `wrote ${relPath}` };
  });
}

function editViaTool(host, repoRoot, relPath, content, execCtx) {
  return host.dispatchTool('edit', { file_path: relPath }, execCtx, async () => {
    writeFileSync(join(repoRoot, relPath), content, 'utf8');
    return { isError: false, content: `edited ${relPath}` };
  });
}

const TS_TYPE_BACKDOOR = ['as', 'any'].join(' ');
const VITEST_ENV_COMMENT = ['process', 'env', 'VITEST'].join('.');

let sandbox;
let host;
let retainedModule;

try {
  console.log('=== Large-Project Demo #13: 6-Package, 400+ File Enterprise SaaS TS/TSX Monorepo ===');
  ensureBuiltArtifacts();

  // =========================================================================
  // Stage 1 — 400+ File Monorepo Boot, O(dirty) Latency & Preflight/Clarification
  // =========================================================================
  stage(1, '400+ File Monorepo Boot, O(dirty) Latency & Preflight/Clarification');
  const tSeed0 = performance.now();
  sandbox = createEnterpriseSaasMonorepo();
  const seedMs = Math.round(performance.now() - tSeed0);
  const { repoRoot, dshHome, commitCount, sourceFileCount } = sandbox;

  assert.equal(existsSync(join(repoRoot, 'tsconfig.json')), false, 'Must have NO root tsconfig.json');
  for (const pkg of PACKAGES) {
    assert.equal(existsSync(join(repoRoot, pkg, 'tsconfig.json')), true, `Missing ${pkg}/tsconfig.json`);
  }
  assert.ok(sourceFileCount >= 400, `Expected >= 400 real .ts/.tsx/.mjs files, got ${sourceFileCount}`);
  assert.ok(commitCount >= 25, `Expected >= 25 commits, got ${commitCount}`);

  const hostMod = await import(pathToFileURL(HOST_BUNDLE).href);
  retainedModule = hostMod;
  let loadedClient;
  new Function('window', readFileSync(CLIENT_BUNDLE, 'utf8'))({
    __ModuleLoader__: {
      load(entry) {
        loadedClient = entry;
      },
    },
  });
  assert.equal(loadedClient?.id, 'dsh-berrycode');
  const clientMod = loadedClient.factory(() => {
    throw new Error('unexpected external require in browser client bundle');
  });

  host = createEnterpriseDemoHost();
  hostMod.apply(host.ctx, { dshHome });
  const state = hostMod.acquireRetainedState(hostMod.name).state;

  let mountedDockReg = null;
  clientMod.apply({
    conversation: {
      registerInputDock: (reg) => {
        mountedDockReg = reg;
      },
      submitCommand: () => {},
    },
  });
  assert.ok(mountedDockReg, 'Expected client.js to mount conversation.input.dock');
  const hostProjector = host.getRegisteredProjection();
  assert.ok(hostProjector, 'Expected dsh-host to register sessionProjection');

  const sessionId = 'sess-enterprise-saas-13';
  const agent = { id: 'lead-saas-13', sessionId, workspaceRoot: repoRoot, cwd: repoRoot, model: 'claude-sonnet-4-5' };
  const execCtx = { sessionId, workspaceRoot: repoRoot, agent };

  const renderDock = () =>
    mountedDockReg.render({
      sessionId,
      projections: { [clientMod.PROJECTION_KEY]: hostProjector.project({ id: sessionId }) },
    });
  assert.equal(renderDock(), null, 'Dock must stay hidden (null) in T0 before /berry ultracode');

  const startReply = await host.runCommand(
    'berry',
    'ultracode "Deliver 6-package Enterprise SaaS platform across kernel, auth, billing, analytics, api-server, and web-dashboard" --budget 40 --hours 4',
    execCtx,
  );
  assert.ok(startReply.includes('Started T3 run'), `Unexpected /berry reply: ${startReply}`);
  assert.deepEqual(host.visibleToolsFor(agent), ['berry_plan', 'berry_step', 'berry_recall']);

  const store = state.stores.get(repoRoot);
  assert.ok(store && !store.dbPath.startsWith(repoRoot) && store.dbPath.startsWith(dshHome));
  const runId = store.getActiveRun(repoRoot).runId;
  const scopingDock = renderDock();
  assert.ok(scopingDock !== null, 'Compiled client.js Dock must render active T3 SCOPING state');

  // Preflight (3-agent read-only workflow) + Human Clarification
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.PREFLIGHT_WORKFLOW_SCRIPT);
    return {
      id: 'wf-preflight-saas-13',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: `6-package TypeScript/TSX monorepo (${sourceFileCount} source files, ${commitCount} commits, zero root tsconfig.json).`,
        candidateRequirements: [
          { id: 'REQ-KERNEL', kind: 'REQ', statement: 'Format minor-unit money and normalize tenant IDs in packages/kernel', source: 'objective' },
          { id: 'REQ-AUTH', kind: 'REQ', statement: 'Issue and verify tenant sessions in packages/auth', source: 'objective' },
          { id: 'REQ-BILL', kind: 'REQ', statement: 'Compute subscription invoices and cross-package checkout in packages/billing', source: 'objective' },
          { id: 'REQ-ANALYTICS', kind: 'REQ', statement: 'Summarize tenant seat usage in packages/analytics', source: 'objective' },
          { id: 'REQ-API', kind: 'REQ', statement: 'Orchestrate checkout API handler in apps/api-server', source: 'objective' },
          { id: 'REQ-AUDIT', kind: 'REQ', statement: 'Provide compliance audit endpoint in apps/api-server', source: 'objective' },
          { id: 'REQ-WEB-UI', kind: 'REQ', statement: 'Build generic TSX BillingDashboard table in apps/web-dashboard', source: 'objective' },
          { id: 'REQ-WEB-BILL', kind: 'REQ', statement: 'Build TSX AuditPanelView in apps/web-dashboard', source: 'objective' },
        ],
        autoResolvedDecisions: [{ topic: 'Test runner', decision: 'vitest + node:test', evidence: 'vitest.config.mjs:1' }],
        blockingQuestions: [
          {
            id: 'Q1',
            header: 'Currency formatting',
            question: 'Uppercase ISO currency codes with 2-decimal minor-unit formatting?',
            multi_select: false,
            options: [{ label: 'Uppercase ISO + 2 decimals (Recommended)', description: 'e.g. USD 75.00 / -EUR 4.99' }],
          },
        ],
      }),
    };
  });

  const preflightRes = parseJson(await host.callTool('berry_plan', { action: 'preflight' }, execCtx));
  assert.equal(preflightRes.ok, true);
  assert.equal(preflightRes.blockingQuestions.length, 1);

  await host.dispatchTool('ask_user_question', {}, execCtx, async () => ({
    isError: false,
    content: JSON.stringify({ status: 'answered', answers: [{ id: 'Q1', selected: ['Uppercase ISO + 2 decimals (Recommended)'] }] }),
  }));
  const clarRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'record_clarification',
        items: [{ reqId: 'CLAR-1', statement: 'Format all currency codes in uppercase ISO with 2 decimal places' }],
      },
      execCtx,
    ),
  );
  assert.equal(clarRes.ok, true);
  assert.equal(clarRes.ultracodeClarified, true);

  // lock_plan: 3 Slices (S-1 concrete + S-2 & S-3 sketches) spanning 8 Task Units across all 6 packages
  const lockS1 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: [
          { reqId: 'REQ-KERNEL', kind: 'REQ', statement: 'Implement formatMoneyCents and normalizeTenantId in packages/kernel' },
          { reqId: 'REQ-AUTH', kind: 'REQ', statement: 'Implement issueTenantSession and verifyTenantSession in packages/auth/src/session.ts' },
          { reqId: 'REQ-BILL', kind: 'REQ', statement: 'Implement calculateSubscriptionInvoice in packages/billing/src/invoice.ts' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Kernel, Auth & Billing Foundation (3 tasks)',
            reqIds: ['REQ-KERNEL', 'CLAR-1', 'REQ-AUTH', 'REQ-BILL'],
          },
          {
            unitId: 'u-kernel',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Wave 0 kernel money & tenant primitives',
            reqIds: ['REQ-KERNEL', 'CLAR-1'],
            allowedWriteGlobs: ['packages/kernel/src/**'],
          },
          {
            unitId: 'u-auth',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Wave 1 auth tenant sessions',
            reqIds: ['REQ-AUTH'],
            dependsOn: ['u-kernel'],
            allowedWriteGlobs: ['packages/auth/src/**'],
          },
          {
            unitId: 'u-billing',
            parentId: 'S-1',
            kind: 'task',
            seq: 3,
            wave: 1,
            title: 'Wave 1 billing subscription invoices',
            reqIds: ['REQ-BILL'],
            dependsOn: ['u-kernel'],
            allowedWriteGlobs: ['packages/billing/src/**'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2 (Sketch): Analytics & API Server (3 tasks)',
            reqIds: ['REQ-ANALYTICS', 'REQ-API', 'REQ-AUDIT'],
          },
          {
            unitId: 'S-3',
            kind: 'slice',
            seq: 3,
            isSketch: true,
            title: 'Slice 3 (Sketch): Web Dashboard TSX Components (2 tasks)',
            reqIds: ['REQ-WEB-UI', 'REQ-WEB-BILL'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-kernel',
            kind: 'unit',
            reqIds: ['REQ-KERNEL', 'CLAR-1'],
            argv: [process.execPath, '--test', 'packages/kernel/tests/money.test.mjs'],
            lockedTestPaths: ['packages/kernel/tests/money.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-auth',
            kind: 'unit',
            reqIds: ['REQ-AUTH'],
            argv: [VITEST_BIN, 'run', 'packages/auth/tests/session.test.ts'],
            lockedTestPaths: ['packages/auth/tests/session.test.ts'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-billing',
            kind: 'unit',
            reqIds: ['REQ-BILL'],
            argv: [VITEST_BIN, 'run', 'packages/billing/tests/invoice.test.ts'],
            lockedTestPaths: ['packages/billing/tests/invoice.test.ts'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-checkout-int',
            kind: 'integration',
            reqIds: ['REQ-AUTH', 'REQ-BILL'],
            argv: [VITEST_BIN, 'run', 'packages/billing/tests/checkout-integration.test.ts'],
            lockedTestPaths: ['packages/billing/tests/checkout-integration.test.ts'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockS1.ok, true);
  assert.equal(lockS1.state, 'EXECUTING');
  assert.equal(lockS1.unitsUpserted, 6);
  assert.equal(lockS1.oraclesUpserted, 4);

  // Claim u-kernel and benchmark real compiled O(dirty) capture+reconcile across 400+ files
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-kernel' }, execCtx)).ok, true);

  const makeTenantSrc = (tag) =>
    [
      'export type TenantId = string;',
      '',
      `// o-dirty-bench:${tag}`,
      'export function normalizeTenantId(raw: string): TenantId {',
      '  return raw.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");',
      '}',
      '',
    ].join('\n');

  // Warmup + 5 real O(dirty) capture+reconcile cycles through compiled firewall-post-exec
  assert.equal((await editViaTool(host, repoRoot, 'packages/kernel/src/tenant.ts', makeTenantSrc('warmup'), execCtx)).isError, false);
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    const t0 = performance.now();
    const res = await editViaTool(host, repoRoot, 'packages/kernel/src/tenant.ts', makeTenantSrc(`iter-${i}`), execCtx);
    dirtyLatencies.push(performance.now() - t0);
    assert.equal(res.isError, false);
  }
  const sortedDirty = [...dirtyLatencies].sort((a, b) => a - b);
  const medianDirtyMs = sortedDirty[Math.floor(sortedDirty.length / 2)];
  assert.ok(medianDirtyMs < perfBudget(250), `Expected O(dirty) median capture+reconcile < 250ms, got ${medianDirtyMs.toFixed(1)}ms`);

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(
    `Monorepo scale : 6 packages | ${sourceFileCount} real .ts/.tsx/.mjs files | ${commitCount} commits | root tsconfig=false | seed=${(seedMs).toFixed(1)}ms`,
  );
  console.log(`Loaded bundles : dsh-host/lib/index.js (${hostMod.name}) + dsh-host/lib/client.js (${clientMod.name}) + cli/lib/bin.js`);
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms (< 250ms across 5 dispatches over ${sourceFileCount} files + ignored caches)`,
  );
  console.log(`T3 UltraCode   : runId=${runId} | preflight=3 agents | CLAR-1 recorded | 3 Slices (S-1 concrete + S-2/S-3 sketches) / 8 planned tasks`);

  // =========================================================================
  // Stage 2 — 6-Layer Architecture & Real Per-Package tsc + TSX Diff-Guard
  // =========================================================================
  stage(2, '6-Layer Architecture & Real Per-Package tsc + TSX Diff-Guard');

  // 2a. Illegal upward import (packages/kernel -> apps/api-server) caught by 6-layer arch-manifest
  const illegalKernelMoney = [
    "import { ROUTE_SPEC_01 } from '../../../apps/api-server/src/routes/route-01.ts';",
    '',
    'export interface MoneyAmount {',
    '  readonly cents: number;',
    '  readonly currency: string;',
    '}',
    '',
    'export function formatMoneyCents(cents: number, currency = "USD"): string {',
    '  void ROUTE_SPEC_01;',
    '  const code = String(currency).trim().toUpperCase();',
    '  const sign = cents < 0 ? "-" : "";',
    '  return `${sign}${code} ${(Math.abs(cents) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/kernel/src/money.ts', illegalKernelMoney, execCtx)).isError, false);

  const archBlocked = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-kernel', changedPaths: ['packages/kernel/src/money.ts'] },
      execCtx,
    ),
  );
  assert.equal(archBlocked.ok, false);
  assert.equal(archBlocked.code, 'ORACLE_FAILED');
  assert.ok(String(archBlocked.detail).includes('arch-manifest@packages/kernel/src/money.ts'));
  assert.ok(String(archBlocked.detail).includes('Layer kernel forbids import'));
  console.log(`6-layer arch   : BLOCKED illegal upward import -> ${archBlocked.detail}`);

  // Fix packages/kernel/src/money.ts -> u-kernel passes real per-package tsc + arch-manifest + orc-kernel
  const cleanKernelMoneyV1 = [
    'export interface MoneyAmount {',
    '  readonly cents: number;',
    '  readonly currency: string;',
    '}',
    '',
    'export function formatMoneyCents(cents: number, currency = "USD"): string {',
    '  const code = String(currency).trim().toUpperCase();',
    '  const sign = cents < 0 ? "-" : "";',
    '  return `${sign}${code} ${(Math.abs(cents) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/kernel/src/money.ts', cleanKernelMoneyV1, execCtx)).isError, false);

  const subKernel = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-kernel', changedPaths: ['packages/kernel/src/money.ts', 'packages/kernel/src/tenant.ts'] },
      execCtx,
    ),
  );
  assert.equal(subKernel.ok, true, `u-kernel submit failed: ${JSON.stringify(subKernel)}`);
  assert.equal(subKernel.unitStatus, 'done');
  assert.equal(subKernel.receipts[0].ok, true);
  console.log(`u-kernel green : ${subKernel.receipts[0].summary} | per-package tsc(packages/kernel) + 6-layer arch PASS`);

  // 2b. Real TS2322 in packages/billing + clean generic TSX (<Table<Row> onClick={() => 1} /> // process.env.VITEST -> 0 FP!)
  const originalPricing = readFileSync(join(repoRoot, 'packages/billing/src/pricing.ts'), 'utf8');
  const originalBillingView = readFileSync(join(repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx'), 'utf8');
  const brokenTs2322Pricing = originalPricing.replace(
    'export const DEFAULT_TAX_BPS = 800;',
    'export const DEFAULT_TAX_BPS: number = "not-a-number";',
  );
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/pricing.ts', brokenTs2322Pricing, execCtx)).isError, false);

  const cleanGenericTsx = [
    'import { Table } from "./Table.tsx";',
    '',
    'export interface Row {',
    '  readonly tenantId: string;',
    '  readonly totalLabel: string;',
    '}',
    '',
    'export function BillingDashboard(rows: readonly Row[]): JSX.Element {',
    `  const preview = <Table<Row> onClick={() => 1} /> // ${VITEST_ENV_COMMENT}`,
    '  void preview;',
    '  return <Table<Row> rows={rows} onClick={() => rows.length} />;',
    '}',
    '',
  ].join('\n');
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx', cleanGenericTsx, execCtx)).isError,
    false,
  );

  const reviewTs2322 = JSON.parse(await host.runCommand('berry', 'review', execCtx));
  assert.equal(reviewTs2322.diffGuardOk, true, `Expected 0 false positives on valid generic TSX, got: ${JSON.stringify(reviewTs2322.findings)}`);
  assert.equal(reviewTs2322.nativeAnalyzersOk, false);
  assert.ok(reviewTs2322.analyzersRun.includes('tsc'));
  assert.ok(reviewTs2322.analyzersRun.includes('arch-manifest'));
  const ts2322Finding = reviewTs2322.findings.find(
    (f) => f.source === 'tsc' && f.path === 'packages/billing/src/pricing.ts' && String(f.message).includes('TS2322'),
  );
  assert.ok(ts2322Finding, `Expected real TS2322 finding in packages/billing/src/pricing.ts, got: ${JSON.stringify(reviewTs2322.findings)}`);
  console.log(`Per-pkg tsc    : CAUGHT real ${ts2322Finding.message} (${ts2322Finding.path}:${ts2322Finding.line})`);
  console.log(`TSX Diff-Guard : 0 false positives on <Table<Row> onClick={() => 1} /> // ${VITEST_ENV_COMMENT}`);

  // 2c. Real `as any` backdoor in TSX -> Diff Guard MUST block with UNJUSTIFIED_TYPE_SUPPRESSION
  const backdoorTsx = cleanGenericTsx.replace(
    'void preview;',
    `const leaked = (rows ${TS_TYPE_BACKDOOR}).length; void preview; void leaked;`,
  );
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx', backdoorTsx, execCtx)).isError,
    false,
  );

  const reviewBackdoor = JSON.parse(await host.runCommand('berry', 'review', execCtx));
  assert.equal(reviewBackdoor.diffGuardOk, false);
  const backdoorFinding = reviewBackdoor.findings.find(
    (f) =>
      f.source === 'diff-guard' &&
      f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION' &&
      f.path === 'apps/web-dashboard/src/components/BillingView.tsx',
  );
  assert.ok(backdoorFinding, `Expected UNJUSTIFIED_TYPE_SUPPRESSION finding, got: ${JSON.stringify(reviewBackdoor.findings)}`);
  console.log(`TSX Backdoor   : CAUGHT ${backdoorFinding.ruleId}@${backdoorFinding.path}:${backdoorFinding.line}`);

  // Fix both TS2322 and `as any` backdoor -> clean /berry review PASS
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/pricing.ts', originalPricing, execCtx)).isError, false);
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx', cleanGenericTsx, execCtx)).isError,
    false,
  );
  const reviewClean = JSON.parse(await host.runCommand('berry', 'review', execCtx));
  assert.equal(reviewClean.ok, true, `Expected clean /berry review after fixes, got: ${JSON.stringify(reviewClean)}`);
  assert.equal(reviewClean.diffGuardOk, true);
  assert.equal(reviewClean.nativeAnalyzersOk, true);
  assert.equal(reviewClean.findings.length, 0);
  console.log(`Stage 2 fixed  : /berry review PASS (diffGuardOk=true, analyzers=[${reviewClean.analyzersRun.join(', ')}], findings=0)`);

  // Restore BillingView.tsx to base commit until Slice 3 u-web-table owns it cleanly
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx', originalBillingView, execCtx)).isError,
    false,
  );

  // =========================================================================
  // Stage 3 — Real Workspace Vitest + Deferred Cross-Package Integration Oracle
  //           + L1 Reuse Catalog + 4-Way Prewarm
  // =========================================================================
  stage(3, 'Real Workspace Vitest + Deferred Cross-Package Oracle + L1 Reuse Catalog + 4-Way Prewarm');

  // 3a. Claim & complete u-auth (packages/auth/src/session.ts) via REAL workspace vitest -> defers orc-checkout-int!
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-auth' }, execCtx)).ok, true);
  assert.equal(existsSync(join(repoRoot, 'packages/billing/src/invoice.ts')), false);

  const authSessionSrc = [
    "import { normalizeTenantId } from '../../kernel/src/tenant.ts';",
    '',
    'export type AuthPlan = "starter" | "growth" | "enterprise";',
    '',
    'export interface TenantPrincipal {',
    '  readonly tenantId: string;',
    '  readonly plan: AuthPlan;',
    '}',
    '',
    'export interface TenantSession extends TenantPrincipal {',
    '  readonly token: string;',
    '}',
    '',
    'const VALID_PLANS = new Set<string>(["starter", "growth", "enterprise"]);',
    '',
    'export function issueTenantSession(rawTenant: string, plan: AuthPlan): TenantSession {',
    '  const tenantId = normalizeTenantId(rawTenant);',
    '  return { tenantId, plan, token: `Tenant ${tenantId}:${plan}` };',
    '}',
    '',
    'export function verifyTenantSession(header: string): TenantPrincipal | null {',
    '  if (!header.startsWith("Tenant ")) return null;',
    '  const [tenantId, plan] = header.slice("Tenant ".length).split(":");',
    '  if (!tenantId || !plan || !VALID_PLANS.has(plan)) return null;',
    '  return { tenantId, plan: plan as AuthPlan };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/auth/src/session.ts', authSessionSrc, execCtx)).isError, false);

  const subAuth = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-auth', changedPaths: ['packages/auth/src/session.ts'] },
      execCtx,
    ),
  );
  assert.equal(subAuth.ok, true, `u-auth submit failed: ${JSON.stringify(subAuth)}`);
  assert.equal(subAuth.unitStatus, 'done');
  const authOracleIds = subAuth.receipts.map((r) => r.oracleId);
  assert.ok(authOracleIds.includes('orc-auth'), 'orc-auth must run for u-auth');
  assert.ok(!authOracleIds.includes('orc-checkout-int'), 'orc-checkout-int must be deferred while u-billing is pending');
  const authReceipt = subAuth.receipts.find((r) => r.oracleId === 'orc-auth');
  assert.equal(authReceipt.ok, true);
  assert.ok(authReceipt.coveredPaths.includes('packages/auth/src/session.ts'));

  const statesAfterAuth = queryOracleStates(store.dbPath, runId);
  assert.equal(statesAfterAuth.get('orc-auth')?.proofStatus, 'proven');
  assert.equal(statesAfterAuth.get('orc-checkout-int')?.proofStatus, 'unverified');
  console.log(
    `u-auth Vitest  : orc-auth PASS (${subAuth.receipts[0].passedCount} passed) | orc-checkout-int=unverified (deferred until u-billing)`,
  );

  // Record a ruling_precedent note so 4-way prewarm also populates Notes alongside L1 Reuse Catalog, Neighbor Exports, Co-change, and Curia!
  const rulingRes = parseJson(
    await host.callTool(
      'berry_step',
      {
        action: 'record_ruling',
        scopePath: 'packages/billing/src/invoice.ts',
        title: 'billing-invoice-money-ruling',
        summary: 'Billing invoice displayTotal must reuse formatMoneyCents from packages/kernel/src/money.ts and pricing from ./pricing.ts.',
      },
      execCtx,
    ),
  );
  assert.equal(rulingRes.ok, true);

  // 3b. Claim u-billing -> trigger R1 -> R2 4-way ContextPrewarmerEngine.buildSubagentPack (<= 2,200 B)
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-billing' }, execCtx)).ok, true);

  const brokenInvoice1 = [
    'import type { SaaSPlan } from "./pricing.ts";',
    'export interface InvoicePrincipal { readonly tenantId: string; readonly plan: SaaSPlan; }',
    'export function calculateSubscriptionInvoice(principal: InvoicePrincipal, seats: number, _taxBps = 800) {',
    '  return { tenantId: principal.tenantId, subtotalCents: seats, taxCents: 0, totalCents: seats, displayTotal: `${seats}` };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.ts', brokenInvoice1, execCtx)).isError, false);
  const billR1 = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.ts', 'packages/billing/src/pricing.ts'] },
      execCtx,
    ),
  );
  assert.equal(billR1.ok, false);
  assert.equal(billR1.decision, 'RETRY_SAME_CONTEXT');
  assert.equal(billR1.retryRung, 1);

  const brokenInvoice2 = [
    'import { calculateSeatSubtotal, type SaaSPlan } from "./pricing.ts";',
    'export interface InvoicePrincipal { readonly tenantId: string; readonly plan: SaaSPlan; }',
    'export function calculateSubscriptionInvoice(principal: InvoicePrincipal, seats: number, _taxBps = 800) {',
    '  const subtotalCents = calculateSeatSubtotal(principal.plan, seats);',
    '  return { tenantId: principal.tenantId, subtotalCents, taxCents: 0, totalCents: subtotalCents, displayTotal: `USD ${subtotalCents}` };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.ts', brokenInvoice2, execCtx)).isError, false);
  const billR2 = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.ts', 'packages/billing/src/pricing.ts'] },
      execCtx,
    ),
  );
  assert.equal(billR2.ok, false);
  assert.equal(billR2.decision, 'FRESH_SUBAGENT');
  assert.equal(billR2.retryRung, 2);
  assert.equal(billR2.r2Dispatch?.dispatched, true);
  assert.equal(host.subagentActivations.length, 1);

  const r2Prompt = host.subagentActivations[0].prompt;
  const splitIdx = r2Prompt.indexOf('\n\n[R2 FIREFIGHTING]');
  assert.ok(splitIdx > 0, 'Expected 4-way prewarm prefix before [R2 FIREFIGHTING]');
  const prewarmBlock = r2Prompt.slice(0, splitIdx);
  const prewarmBytes = Buffer.byteLength(prewarmBlock, 'utf8');
  assert.ok(prewarmBytes > 0 && prewarmBytes <= hostMod.SUBAGENT_PREWARM_MAX_BYTES, `prewarmBytes=${prewarmBytes}`);
  assert.ok(prewarmBlock.includes('[L1 Reuse Catalog]'), 'Missing [L1 Reuse Catalog] in prewarm block');
  assert.ok(prewarmBlock.includes('packages/kernel/src/money.ts: formatMoneyCents'));
  assert.ok(prewarmBlock.includes('packages/auth/src/session.ts: verifyTenantSession'));
  assert.ok(prewarmBlock.includes('Exports:'), 'Missing Neighbor Exports in 4-way prewarm');
  assert.ok(prewarmBlock.includes('Co-change:'), 'Missing Git Co-change Hints in 4-way prewarm');
  assert.ok(prewarmBlock.includes('Notes:'), 'Missing Relevant Notes in 4-way prewarm');
  assert.ok(prewarmBlock.includes('Curia:'), 'Missing Curia Active Pointers in 4-way prewarm');
  assert.ok(prewarmBlock.includes('docs/SAAS_ARCH.md'));
  console.log(
    `4-way prewarm  : buildSubagentPack=${prewarmBytes} B <= ${hostMod.SUBAGENT_PREWARM_MAX_BYTES} B (ReuseCatalog + Exports + Co-change + Notes + Curia)`,
  );

  // 3c. Fix packages/billing/src/invoice.ts -> executes BOTH orc-billing AND deferred cross-package orc-checkout-int via REAL Vitest!
  const cleanInvoiceSrc = [
    "import { formatMoneyCents } from '../../kernel/src/money.ts';",
    "import { calculateSeatSubtotal, DEFAULT_TAX_BPS, type SaaSPlan } from './pricing.ts';",
    '',
    'export interface InvoicePrincipal {',
    '  readonly tenantId: string;',
    '  readonly plan: SaaSPlan;',
    '}',
    '',
    'export interface SubscriptionInvoice {',
    '  readonly tenantId: string;',
    '  readonly subtotalCents: number;',
    '  readonly taxCents: number;',
    '  readonly totalCents: number;',
    '  readonly displayTotal: string;',
    '}',
    '',
    'export function calculateSubscriptionInvoice(',
    '  principal: InvoicePrincipal,',
    '  seats: number,',
    '  taxBps = DEFAULT_TAX_BPS,',
    '): SubscriptionInvoice {',
    '  const subtotalCents = calculateSeatSubtotal(principal.plan, seats);',
    '  const taxCents = Math.round((subtotalCents * taxBps) / 10000);',
    '  const totalCents = subtotalCents + taxCents;',
    '  return {',
    '    tenantId: principal.tenantId,',
    '    subtotalCents,',
    '    taxCents,',
    '    totalCents,',
    '    displayTotal: formatMoneyCents(totalCents, "USD"),',
    '  };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/billing/src/invoice.ts', cleanInvoiceSrc, execCtx)).isError, false);

  const subBilling = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-billing', changedPaths: ['packages/billing/src/invoice.ts'] },
      execCtx,
    ),
  );
  assert.equal(subBilling.ok, true, `u-billing submit failed: ${JSON.stringify(subBilling)}`);
  assert.equal(subBilling.unitStatus, 'done');
  assert.equal(subBilling.state, 'VERIFYING');
  assert.equal(subBilling.sliceCloseoutRequired, 'S-1');
  const billingOracleIds = subBilling.receipts.map((r) => r.oracleId).sort();
  assert.ok(billingOracleIds.includes('orc-billing'), `Expected orc-billing, ran: ${JSON.stringify(billingOracleIds)}`);
  assert.ok(billingOracleIds.includes('orc-checkout-int'), `Expected deferred orc-checkout-int now proven, ran: ${JSON.stringify(billingOracleIds)}`);
  const intReceipt = subBilling.receipts.find((r) => r.oracleId === 'orc-checkout-int');
  assert.ok(intReceipt?.ok === true && intReceipt.passedCount >= 1);
  assert.ok(intReceipt.coveredPaths.includes('packages/auth/src/session.ts'));
  assert.ok(intReceipt.coveredPaths.includes('packages/billing/src/invoice.ts'));
  assert.ok(intReceipt.coveredPaths.includes('packages/kernel/src/money.ts'));

  const depAfterS1 = queryDepIndex(store.dbPath, runId);
  const checkoutDeps = depAfterS1.get('orc-checkout-int') ?? [];
  assert.ok(checkoutDeps.includes('packages/auth/src/session.ts'));
  assert.ok(checkoutDeps.includes('packages/billing/src/invoice.ts'));
  assert.ok(checkoutDeps.includes('packages/kernel/src/money.ts'));
  console.log(
    `Deferred int   : orc-checkout-int EXECUTED on u-billing (${intReceipt.passedCount} passed) | dep_index=[${checkoutDeps.join(', ')}]`,
  );

  // Verify A1 Slice 1 closeout -> refine_sketch Slice 2 -> compileSliceReuseCatalog <= 1,200 B!
  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-req', toolName: 'read', payload: { callId: 's1-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-ev', toolName: 'grep', payload: { callId: 's1-g1' } });
    return {
      id: 'wf-slice-closeout-s1',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REFINE_NEXT_SLICE',
        requirementAudit: [
          { reqId: 'REQ-KERNEL', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:6', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:7', gap: '' },
          { reqId: 'REQ-AUTH', status: 'VERIFIED_100', evidenceRef: 'packages/auth/src/session.ts:16', gap: '' },
          { reqId: 'REQ-BILL', status: 'VERIFIED_100', evidenceRef: 'packages/billing/src/invoice.ts:17', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const s1Closeout = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx));
  assert.equal(s1Closeout.ok, true);
  assert.equal(s1Closeout.verdict, 'REFINE_NEXT_SLICE');
  assert.equal(s1Closeout.state, 'SCOPING');

  const refineS2 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'refine_sketch',
        sliceId: 'S-2',
        reqIds: ['REQ-ANALYTICS', 'REQ-API', 'REQ-AUDIT'],
        tasks: [
          {
            unitId: 'u-analytics',
            seq: 1,
            wave: 1,
            title: 'Implement packages/analytics/src/metering.ts',
            reqIds: ['REQ-ANALYTICS'],
            allowedWriteGlobs: ['packages/analytics/src/**'],
          },
          {
            unitId: 'u-api-server',
            seq: 2,
            wave: 2,
            title: 'Implement apps/api-server/src/checkout-handler.ts',
            reqIds: ['REQ-API'],
            dependsOn: ['u-analytics'],
            allowedWriteGlobs: ['apps/api-server/src/checkout-handler.ts'],
          },
          {
            unitId: 'u-api-audit',
            seq: 3,
            wave: 2,
            title: 'Implement apps/api-server/src/audit-handler.ts',
            reqIds: ['REQ-AUDIT'],
            dependsOn: ['u-api-server'],
            allowedWriteGlobs: ['apps/api-server/src/audit-handler.ts'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-analytics',
            kind: 'unit',
            reqIds: ['REQ-ANALYTICS'],
            argv: [process.execPath, '--test', 'packages/analytics/tests/metering.test.mjs'],
            lockedTestPaths: ['packages/analytics/tests/metering.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-api-server',
            kind: 'integration',
            reqIds: ['REQ-API'],
            argv: [process.execPath, '--test', 'apps/api-server/tests/checkout-handler.test.mjs'],
            lockedTestPaths: ['apps/api-server/tests/checkout-handler.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-api-audit',
            kind: 'unit',
            reqIds: ['REQ-AUDIT'],
            argv: [process.execPath, '--test', 'apps/api-server/tests/audit-handler.test.mjs'],
            lockedTestPaths: ['apps/api-server/tests/audit-handler.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(refineS2.ok, true);
  assert.equal(refineS2.tasksUpserted, 3);

  const reuseCatalogS2 = state.reuseCatalogs.get(runId) ?? '';
  const reuseCatalogBytes = Buffer.byteLength(reuseCatalogS2, 'utf8');
  assert.ok(reuseCatalogBytes > 0 && reuseCatalogBytes <= 1200, `Expected compileSliceReuseCatalog <= 1200 B, got ${reuseCatalogBytes}`);
  assert.ok(reuseCatalogS2.includes('packages/kernel/src/money.ts: formatMoneyCents'));
  assert.ok(reuseCatalogS2.includes('packages/auth/src/session.ts: verifyTenantSession'));
  assert.ok(reuseCatalogS2.includes('packages/billing/src/invoice.ts: calculateSubscriptionInvoice'));
  console.log(`Reuse catalog  : compileSliceReuseCatalog=${reuseCatalogBytes} B <= 1200 B (kernel + auth + billing exports compiled)`);

  // =========================================================================
  // Stage 4 — Mid-Run /berry amend + Cross-Package stale_by_ripple + refine_sketch Slice 2/3
  // =========================================================================
  stage(4, 'Mid-Run /berry amend + Cross-Package stale_by_ripple + refine_sketch Slice 2/3 & P1-P4 Closeout');

  const lockS2 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-2',
        reqs: [
          { reqId: 'REQ-ANALYTICS', kind: 'REQ', statement: 'Aggregate tenant usage in packages/analytics/src/metering.ts' },
          { reqId: 'REQ-API', kind: 'REQ', statement: 'Orchestrate checkout in apps/api-server/src/checkout-handler.ts' },
          { reqId: 'REQ-AUDIT', kind: 'REQ', statement: 'Emit compliance audit record in apps/api-server/src/audit-handler.ts' },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockS2.ok, true);
  assert.equal(lockS2.state, 'EXECUTING');

  // Execute u-analytics & u-api-server
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-analytics' }, execCtx)).ok, true);
  const meteringSrc = [
    "import { formatMoneyCents } from '../../kernel/src/money.ts';",
    '',
    'export interface UsageSummary {',
    '  readonly tenantId: string;',
    '  readonly avgCentsPerSeat: number;',
    '  readonly formattedTotal: string;',
    '}',
    '',
    'export function summarizeTenantUsage(tenantId: string, seats: number, totalCents: number): UsageSummary {',
    '  return {',
    '    tenantId,',
    '    avgCentsPerSeat: Math.round(totalCents / Math.max(1, seats)),',
    '    formattedTotal: formatMoneyCents(totalCents, "USD"),',
    '  };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'packages/analytics/src/metering.ts', meteringSrc, execCtx)).isError, false);
  const subAnalytics = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-analytics', changedPaths: ['packages/analytics/src/metering.ts'] },
      execCtx,
    ),
  );
  assert.equal(subAnalytics.ok, true, `u-analytics submit failed: ${JSON.stringify(subAnalytics)}`);

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-api-server' }, execCtx)).ok, true);
  const checkoutHandlerSrc = [
    "import { formatMoneyCents } from '../../../packages/kernel/src/money.ts';",
    "import { issueTenantSession, verifyTenantSession, type AuthPlan } from '../../../packages/auth/src/session.ts';",
    "import { calculateSubscriptionInvoice } from '../../../packages/billing/src/invoice.ts';",
    "import { summarizeTenantUsage } from '../../../packages/analytics/src/metering.ts';",
    '',
    'export interface CheckoutRequest {',
    '  readonly rawTenant: string;',
    '  readonly plan: AuthPlan;',
    '  readonly seats: number;',
    '}',
    '',
    'export function handleCheckoutRequest(req: CheckoutRequest) {',
    '  const sess = issueTenantSession(req.rawTenant, req.plan);',
    '  const principal = verifyTenantSession(sess.token);',
    '  if (!principal) throw new Error("Unauthenticated tenant");',
    '  const inv = calculateSubscriptionInvoice(principal, req.seats);',
    '  const usage = summarizeTenantUsage(principal.tenantId, req.seats, inv.totalCents);',
    '  return {',
    '    status: 200,',
    '    tenantId: principal.tenantId,',
    '    displayTotal: formatMoneyCents(inv.totalCents, "USD"),',
    '    avgCentsPerSeat: usage.avgCentsPerSeat,',
    '  };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'apps/api-server/src/checkout-handler.ts', checkoutHandlerSrc, execCtx)).isError, false);
  const subApi = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-api-server', changedPaths: ['apps/api-server/src/checkout-handler.ts'] },
      execCtx,
    ),
  );
  assert.equal(subApi.ok, true, `u-api-server submit failed: ${JSON.stringify(subApi)}`);
  const apiDeps = queryDepIndex(store.dbPath, runId).get('orc-api-server') ?? [];
  assert.ok(apiDeps.includes('packages/kernel/src/money.ts'), `Expected packages/kernel/src/money.ts in orc-api-server dep_index, got ${apiDeps}`);
  assert.ok(apiDeps.includes('apps/api-server/src/checkout-handler.ts'));

  // Mid-run human /berry amend while u-api-audit is pending!
  const amendCmdReply = await host.runCommand(
    'berry',
    'amend "Add 2-digit currency precision compliance field to apps/api-server audit endpoint"',
    execCtx,
  );
  assert.ok(amendCmdReply.includes('Human amend token issued'));

  const amendRes = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'amend',
        newObjective: 'Deliver 6-package Enterprise SaaS platform + 2-digit precision compliance audit trail',
        addedReqs: [
          {
            reqId: 'AMD-1',
            kind: 'AMD',
            statement: 'Include precisionDigits=2 and formattedAmount in apps/api-server/src/audit-handler.ts',
          },
        ],
        impactedUnitIds: ['u-api-audit'],
      },
      execCtx,
    ),
  );
  assert.equal(amendRes.ok, true, `amend failed: ${JSON.stringify(amendRes)}`);
  assert.equal(amendRes.state, 'SCOPING');
  assert.equal(amendRes.objectiveRevision, 2);
  console.log(`Mid-run amend  : /berry amend -> objectiveRevision=${amendRes.objectiveRevision} | added AMD-1 | re-scoping u-api-audit`);

  const lockAfterAmend = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-2',
        units: [
          {
            unitId: 'u-api-audit',
            parentId: 'S-2',
            kind: 'task',
            seq: 3,
            wave: 2,
            title: 'Implement compliance audit handler (REQ-AUDIT + AMD-1)',
            reqIds: ['REQ-AUDIT', 'AMD-1'],
            dependsOn: ['u-api-server'],
            allowedWriteGlobs: ['apps/api-server/src/audit-handler.ts'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-api-audit',
            kind: 'unit',
            reqIds: ['REQ-AUDIT', 'AMD-1'],
            argv: [process.execPath, '--test', 'apps/api-server/tests/audit-handler.test.mjs'],
            lockedTestPaths: ['apps/api-server/tests/audit-handler.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockAfterAmend.ok, true);
  assert.equal(lockAfterAmend.state, 'EXECUTING');

  // Complete u-api-audit -> Slice 2 completes
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-api-audit' }, execCtx)).ok, true);
  const auditHandlerSrc = [
    "import { formatMoneyCents } from '../../../packages/kernel/src/money.ts';",
    "import { normalizeTenantId } from '../../../packages/kernel/src/tenant.ts';",
    '',
    'export function buildComplianceAuditRecord(rawTenant: string, cents: number, currency: string) {',
    '  return {',
    '    tenantId: normalizeTenantId(rawTenant),',
    '    formattedAmount: formatMoneyCents(cents, currency),',
    '    precisionDigits: 2,',
    '  };',
    '}',
    '',
  ].join('\n');
  assert.equal((await writeViaTool(host, repoRoot, 'apps/api-server/src/audit-handler.ts', auditHandlerSrc, execCtx)).isError, false);
  const subAudit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-api-audit', changedPaths: ['apps/api-server/src/audit-handler.ts'] },
      execCtx,
    ),
  );
  assert.equal(subAudit.ok, true, `u-api-audit submit failed: ${JSON.stringify(subAudit)}`);
  assert.equal(subAudit.sliceCloseoutRequired, 'S-2');

  // A1 Slice 2 closeout -> refine_sketch Slice 3 (S-3)!
  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-s2-req', toolName: 'read', payload: { callId: 's2-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-s2-ev', toolName: 'grep', payload: { callId: 's2-g1' } });
    return {
      id: 'wf-slice-closeout-s2',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REFINE_NEXT_SLICE',
        requirementAudit: [
          { reqId: 'REQ-KERNEL', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:6', gap: '' },
          { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:7', gap: '' },
          { reqId: 'REQ-AUTH', status: 'VERIFIED_100', evidenceRef: 'packages/auth/src/session.ts:16', gap: '' },
          { reqId: 'REQ-BILL', status: 'VERIFIED_100', evidenceRef: 'packages/billing/src/invoice.ts:17', gap: '' },
          { reqId: 'REQ-ANALYTICS', status: 'VERIFIED_100', evidenceRef: 'packages/analytics/src/metering.ts:9', gap: '' },
          { reqId: 'REQ-API', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/checkout-handler.ts:12', gap: '' },
          { reqId: 'REQ-AUDIT', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/audit-handler.ts:4', gap: '' },
          { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/audit-handler.ts:8', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const s2Closeout = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, execCtx));
  assert.equal(s2Closeout.ok, true);
  assert.equal(s2Closeout.verdict, 'REFINE_NEXT_SLICE');
  assert.equal(s2Closeout.state, 'SCOPING');

  const refineS3 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'refine_sketch',
        sliceId: 'S-3',
        reqIds: ['REQ-WEB-UI', 'REQ-WEB-BILL'],
        tasks: [
          {
            unitId: 'u-web-table',
            seq: 1,
            wave: 1,
            title: 'Finalize generic TSX BillingDashboard in apps/web-dashboard/src/components/BillingView.tsx',
            reqIds: ['REQ-WEB-UI'],
            allowedWriteGlobs: ['apps/web-dashboard/src/components/BillingView.tsx'],
          },
          {
            unitId: 'u-web-audit',
            seq: 2,
            wave: 1,
            title: 'Finalize generic TSX AuditPanelView in apps/web-dashboard/src/components/AuditPanel.tsx',
            reqIds: ['REQ-WEB-BILL'],
            allowedWriteGlobs: ['apps/web-dashboard/src/components/AuditPanel.tsx'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-web-table',
            kind: 'unit',
            reqIds: ['REQ-WEB-UI'],
            argv: [process.execPath, '--test', 'apps/web-dashboard/tests/dashboard.test.mjs'],
            lockedTestPaths: ['apps/web-dashboard/tests/dashboard.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-web-audit',
            kind: 'unit',
            reqIds: ['REQ-WEB-BILL'],
            argv: [process.execPath, '--test', 'apps/web-dashboard/tests/audit-panel.test.mjs'],
            lockedTestPaths: ['apps/web-dashboard/tests/audit-panel.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(refineS3.ok, true);
  assert.equal(refineS3.tasksUpserted, 2);
  const reuseCatalogS3 = state.reuseCatalogs.get(runId) ?? '';
  assert.ok(Buffer.byteLength(reuseCatalogS3, 'utf8') <= 1200);
  console.log(`refine_sketch  : Slice 2 (3 tasks) + Slice 3 (2 tasks) refined -> 3 Slices / 8 Task Units active`);

  const lockS3 = parseJson(
    await host.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-3',
        reqs: [
          { reqId: 'REQ-WEB-UI', kind: 'REQ', statement: 'Render generic TSX Table<Row> in apps/web-dashboard/src/components/BillingView.tsx' },
          { reqId: 'REQ-WEB-BILL', kind: 'REQ', statement: 'Render generic TSX AuditPanelView in apps/web-dashboard/src/components/AuditPanel.tsx' },
        ],
      },
      execCtx,
    ),
  );
  assert.equal(lockS3.ok, true);
  assert.equal(lockS3.state, 'EXECUTING');

  // Execute u-web-table & u-web-audit
  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-web-table' }, execCtx)).ok, true);
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/BillingView.tsx', cleanGenericTsx, execCtx)).isError,
    false,
  );
  assert.equal(
    parseJson(
      await host.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-web-table', changedPaths: ['apps/web-dashboard/src/components/BillingView.tsx'] },
        execCtx,
      ),
    ).ok,
    true,
  );

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: 'u-web-audit' }, execCtx)).ok, true);
  const auditPanelSrc = [
    'import { Table } from "./Table.tsx";',
    '',
    'export interface AuditRow {',
    '  readonly tenantId: string;',
    '  readonly amount: string;',
    '}',
    '',
    'export function formatAuditRow(row: AuditRow): string {',
    '  return `${row.tenantId}: ${row.amount}`;',
    '}',
    '',
    'export function AuditPanelView(rows: readonly AuditRow[]): JSX.Element {',
    '  return <Table<AuditRow> rows={rows} onClick={() => rows.length} />;',
    '}',
    '',
  ].join('\n');
  assert.equal(
    (await writeViaTool(host, repoRoot, 'apps/web-dashboard/src/components/AuditPanel.tsx', auditPanelSrc, execCtx)).isError,
    false,
  );
  const subWebAudit = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-web-audit', changedPaths: ['apps/web-dashboard/src/components/AuditPanel.tsx'] },
      execCtx,
    ),
  );
  assert.equal(subWebAudit.ok, true);
  assert.equal(subWebAudit.state, 'VERIFYING');
  assert.equal(subWebAudit.sliceCloseoutRequired, 'S-3');

  // Mutate packages/kernel/src/money.ts -> cross-package stale_by_ripple on downstream apps/api-server!
  const epochBeforeRipple = store.getActiveRun(repoRoot).workspaceTreeEpoch;
  const updatedKernelMoney = [
    'export interface MoneyAmount {',
    '  readonly cents: number;',
    '  readonly currency: string;',
    '}',
    '',
    'export function formatMoneyCents(cents: number, currency = "USD"): string {',
    '  const safe = Number.isFinite(cents) ? cents : 0;',
    '  const code = String(currency).trim().toUpperCase();',
    '  const sign = safe < 0 ? "-" : "";',
    '  return `${sign}${code} ${(Math.abs(safe) / 100).toFixed(2)}`;',
    '}',
    '',
  ].join('\n');
  assert.equal((await editViaTool(host, repoRoot, 'packages/kernel/src/money.ts', updatedKernelMoney, execCtx)).isError, false);

  const epochAfterRipple = store.getActiveRun(repoRoot).workspaceTreeEpoch;
  assert.ok(epochAfterRipple > epochBeforeRipple);
  const statesAfterRipple = queryOracleStates(store.dbPath, runId);
  assert.equal(statesAfterRipple.get('orc-api-server')?.proofStatus, 'stale_by_ripple');
  assert.equal(statesAfterRipple.get('orc-kernel')?.proofStatus, 'stale_by_ripple');
  assert.equal(statesAfterRipple.get('orc-checkout-int')?.proofStatus, 'stale_by_ripple');
  console.log(
    `Cross-pkg rip  : edit packages/kernel/src/money.ts (epoch ${epochBeforeRipple}->${epochAfterRipple}) -> orc-api-server=stale_by_ripple, orc-checkout-int=stale_by_ripple`,
  );

  // Premature close MUST be BLOCKED while downstream oracles are stale_by_ripple
  const prematureCloseRes = await host.callTool(
    'berry_step',
    { action: 'close', finalSummary: 'Attempt premature close with stale cross-package oracles' },
    execCtx,
  );
  assert.equal(prematureCloseRes.isError, true);
  const prematureClose = parseJson(prematureCloseRes);
  assert.equal(prematureClose.ok, false);
  assert.equal(prematureClose.code, 'GUARD_BLOCKED');
  console.log(`Premature close: BLOCKED (${prematureClose.code}) -> ${prematureClose.detail}`);

  // Escalated periodic assessment detects stale_by_ripple via P3 and spawns remediation unit to re-prove all affected oracles
  const fullReqAudit = [
    { reqId: 'REQ-KERNEL', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:6', gap: '' },
    { reqId: 'CLAR-1', status: 'VERIFIED_100', evidenceRef: 'packages/kernel/src/money.ts:8', gap: '' },
    { reqId: 'REQ-AUTH', status: 'VERIFIED_100', evidenceRef: 'packages/auth/src/session.ts:16', gap: '' },
    { reqId: 'REQ-BILL', status: 'VERIFIED_100', evidenceRef: 'packages/billing/src/invoice.ts:17', gap: '' },
    { reqId: 'REQ-ANALYTICS', status: 'VERIFIED_100', evidenceRef: 'packages/analytics/src/metering.ts:9', gap: '' },
    { reqId: 'REQ-API', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/checkout-handler.ts:12', gap: '' },
    { reqId: 'REQ-AUDIT', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/audit-handler.ts:4', gap: '' },
    { reqId: 'AMD-1', status: 'VERIFIED_100', evidenceRef: 'apps/api-server/src/audit-handler.ts:8', gap: '' },
    { reqId: 'REQ-WEB-UI', status: 'VERIFIED_100', evidenceRef: 'apps/web-dashboard/src/components/BillingView.tsx:8', gap: '' },
    { reqId: 'REQ-WEB-BILL', status: 'VERIFIED_100', evidenceRef: 'apps/web-dashboard/src/components/AuditPanel.tsx:12', gap: '' },
  ];

  host.setWorkflowHandler(async () => {
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-rip-1', toolName: 'read', payload: { callId: 'rip-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-rip-2', toolName: 'grep', payload: { callId: 'rip-g1' } });
    return {
      id: 'wf-ripple-remediation',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: fullReqAudit,
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [
          {
            title: 'Re-prove stale cross-package oracles after packages/kernel/src/money.ts edit',
            reason: 'Cross-package ripple invalidated kernel, billing, analytics, and api-server oracles',
            reqIds: ['REQ-KERNEL', 'CLAR-1', 'REQ-BILL', 'REQ-ANALYTICS', 'REQ-API', 'REQ-AUDIT', 'AMD-1'],
            priority: 'P0',
          },
        ],
      }),
    };
  });
  const rippleAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'periodic' }, execCtx));
  assert.equal(rippleAssess.ok, true);
  assert.equal(rippleAssess.verdict, 'REMEDIATION_REQUIRED');
  assert.equal(rippleAssess.state, 'EXECUTING');

  const remUnit = store
    .runInShortTx((tx) => tx.listUnits(runId))
    .find((u) => u.unitId.startsWith('rem-') && u.status === 'pending');
  assert.ok(remUnit, 'Expected remediation unit spawned for stale cross-package oracles');

  assert.equal(parseJson(await host.callTool('berry_step', { action: 'claim_unit', unitId: remUnit.unitId }, execCtx)).ok, true);
  const subRem = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: remUnit.unitId, summary: 'Re-proved all stale cross-package oracles' },
      execCtx,
    ),
  );
  assert.equal(subRem.ok, true, `remediation submit failed: ${JSON.stringify(subRem)}`);
  assert.equal(subRem.state, 'VERIFYING');

  const statesReproven = queryOracleStates(store.dbPath, runId);
  for (const [oid, st] of statesReproven.entries()) {
    assert.equal(st.proofStatus, 'proven', `Expected ${oid} proven after re-proof, got ${st.proofStatus}`);
    assert.ok(st.provenEpoch >= st.dirtyEpoch, `Expected ${oid} fresh (${st.provenEpoch} >= ${st.dirtyEpoch})`);
  }
  console.log(`Re-proved      : ${remUnit.unitId} done -> all ${statesReproven.size}/${statesReproven.size} oracles proven & fresh`);

  // P1-P4 Final 100% Closeout Assessment -> close -> IDLE / completed
  host.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    host.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-saas-13',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: fullReqAudit,
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const finalAssess = parseJson(await host.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtx));
  assert.equal(finalAssess.ok, true, `final_100pct failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');
  assert.equal(hostMod.isHostAttestedWorkflowId(state, runId, 'wf-final-100pct-saas-13'), true);

  const closed = parseJson(
    await host.callTool(
      'berry_step',
      { action: 'close', finalSummary: '6-package 400+ file Enterprise SaaS monorepo verified 100% across 3 slices and 8 units.' },
      execCtx,
    ),
  );
  assert.equal(closed.ok, true, `close failed: ${JSON.stringify(closed)}`);
  assert.equal(closed.state, 'IDLE');
  assert.equal(closed.outcome, 'completed');
  assert.equal(renderDock(), null, 'Compiled client.js Dock must return null after IDLE close');
  assert.equal(listDbFiles(repoRoot).length, 0, 'Zero SQLite files allowed inside repoRoot');
  console.log(`P1-P4 closeout : wf-final-100pct-saas-13 attested | state=${closed.state} / ${closed.outcome} | Dock=hidden`);

  // =========================================================================
  // Stage 5 — Compiled CLI From Nested apps/web-dashboard/ Subdir
  // =========================================================================
  stage(5, 'Compiled CLI From Nested apps/web-dashboard/ Subdir');
  const nestedCwd = join(repoRoot, 'apps/web-dashboard');
  const cliEnv = { ...process.env, DSH_HOME: dshHome };

  // 5a. berrycode check with runtime hook forbidding node:sqlite load!
  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const cliCheck = spawnSync(
    process.execPath,
    ['--no-warnings', '--import', forbidSqliteHook, CLI_BUNDLE, 'check'],
    { cwd: nestedCwd, env: cliEnv, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(cliCheck.status, 0, `CLI check from apps/web-dashboard/ failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
  assert.ok(cliCheck.stdout.includes('tsc'));
  assert.ok(cliCheck.stdout.includes('arch-manifest'));
  console.log(
    `CLI check      : cwd=apps/web-dashboard/ | exit=0 | zero node:sqlite | ${cliCheck.stdout.trim().split('\n')[0]}`,
  );

  // 5b. berrycode status from nested apps/web-dashboard/
  const cliStatus = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'status'], {
    cwd: nestedCwd,
    env: cliEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE'));
  assert.ok(cliStatus.stdout.includes('sentinel=PINNED@open'));
  console.log(`CLI status     : cwd=apps/web-dashboard/ | exit=0 | ${cliStatus.stdout.trim()}`);

  // 5c. Copy REAL .agents/tools/check-docs.mjs -> berrycode export --json --curia -> check-docs.mjs --strict (0 warnings!)
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  const cliExport = spawnSync(process.execPath, ['--no-warnings', CLI_BUNDLE, 'export', '--json', '--curia'], {
    cwd: nestedCwd,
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
  assert.ok(exportMeta.curiaReportPath.startsWith(join(repoRoot, '.agents')), 'Curia report must anchor to repoRoot/.agents');

  const exportedReport = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedReport.run.runId, runId);
  assert.equal(exportedReport.run.state, 'IDLE');
  assert.equal(exportedReport.run.outcome, 'completed');
  assert.equal(exportedReport.run.objectiveRevision, 2);
  assert.equal(exportedReport.eventChain.valid, true);
  assert.ok(exportedReport.oracles.every((o) => o.proofStatus === 'proven'));
  console.log(
    `CLI export     : cwd=apps/web-dashboard/ | exit=0 | chain=VALID | curia anchored to repoRoot/.agents | units=${exportedReport.units.length} | oracles=${exportedReport.oracles.length}`,
  );

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 6 pkgs/${sourceFileCount} files/${commitCount} commits | O(dirty)=${medianDirtyMs.toFixed(1)}ms | reuse=${reuseCatalogBytes}B/1200B | prewarm=${prewarmBytes}B/2200B | cli(nested)=PASS | zero repo pollution | proves=SaaS monorepo reuses compiled slices under caps`,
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
