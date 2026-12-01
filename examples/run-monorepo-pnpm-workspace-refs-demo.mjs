#!/usr/bin/env node
/**
 * Large-Project Demo #43:
 * 1,400-File TypeScript Project-References Monorepo
 * (`tsconfig.base.json` + `composite: true` + `references` + `@acme/*` `paths` Aliases +
 * Staged-vs-Unstaged Split Edits + Merge-Conflict Resilience).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with an isolated temp Git repo + external
 * `$DSH_HOME`, 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-monorepo-pnpm-workspace-refs-demo.mjs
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
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_ACME_API_KEY = ['sk', 'proj', 'AcmeMonorepoRefsKey43091827'].join('-');
const SYNTH_ACME_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'acme_ts_refs_jwt_43091827'].join('.')].join(' ');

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
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo43=${tag}-${++importSeq}-${Date.now()}`);
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  }).trim();
}

function gitRawSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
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

function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (testFn(ent.name, true)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (testFn(ent.name, false)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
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

function queryOracleDepPaths(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT repo_path FROM dep_index WHERE run_id = ? AND source_kind = 'oracle' AND source_id = ? ORDER BY repo_path ASC")
      .all(runId, oracleId)
      .map((r) => String(r.repo_path));
  } finally {
    db.close();
  }
}

function makeUnifiedDiff(relPath, hunkHeader, lines) {
  return [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`, hunkHeader, ...lines].join('\n');
}

// ============================================================================
// Domain Source Templates: 1,400+ File TS Project-References Monorepo
// ============================================================================

const TSCONFIG_BASE_JSON = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      skipLibCheck: true,
      declaration: true,
      emitDeclarationOnly: true,
      esModuleInterop: true,
      baseUrl: '.',
      paths: {
        '@acme/types': ['packages/types/src/index.ts'],
        '@acme/types/*': ['packages/types/src/*'],
        '@acme/core': ['packages/core/src/index.ts'],
        '@acme/core/*': ['packages/core/src/*'],
        '@acme/auth': ['packages/auth/src/index.ts'],
        '@acme/auth/*': ['packages/auth/src/*'],
        '@acme/billing': ['packages/billing/src/index.ts'],
        '@acme/billing/*': ['packages/billing/src/*'],
        '@acme/sdk': ['packages/sdk/src/index.ts'],
        '@acme/sdk/*': ['packages/sdk/src/*'],
        '@acme/portal': ['apps/portal/src/index.ts'],
        '@acme/portal/*': ['apps/portal/src/*'],
      },
    },
  },
  null,
  2,
)}\n`;

const PNPM_WORKSPACE_YAML = ['packages:', '  - "packages/*"', '  - "apps/*"', ''].join('\n');

const ARCH_MANIFEST_YAML = [
  '# TypeScript Project-References Monorepo Architecture Manifest (@acme/*)',
  'layers:',
  '  - name: types',
  '    globs: ["packages/types/**"]',
  '    forbid_imports: ["@acme/core", "@acme/auth", "@acme/billing", "@acme/sdk", "@acme/portal"]',
  '  - name: core',
  '    globs: ["packages/core/**"]',
  '    forbid_imports: ["@acme/auth", "@acme/billing", "@acme/sdk", "@acme/portal"]',
  '  - name: auth',
  '    globs: ["packages/auth/**"]',
  '    forbid_imports: ["@acme/billing", "@acme/sdk", "@acme/portal"]',
  '  - name: billing',
  '    globs: ["packages/billing/**"]',
  '    forbid_imports: ["@acme/sdk", "@acme/portal"]',
  '  - name: sdk',
  '    globs: ["packages/sdk/**"]',
  '    forbid_imports: ["@acme/portal"]',
  '  - name: portal',
  '    globs: ["apps/portal/**"]',
  '    forbid_imports: ["**/internal-secrets/**"]',
  'public_api:',
  '  packages/types/src/index.ts: [CURRENCY_SCALE, formatMinorAmount]',
  '  packages/core/src/index.ts: [computePlatformFee, normalizeTenantId]',
  '  packages/auth/src/index.ts: [verifyTenantSession, AUTH_ISSUER]',
  '  packages/billing/src/index.ts: [buildInvoiceSummary, calculateTotalDue]',
  '',
].join('\n');

const makePkgTsconfig = (references) =>
  `${JSON.stringify(
    {
      extends: '../../tsconfig.base.json',
      compilerOptions: {
        composite: true,
        rootDir: 'src',
        outDir: 'dist',
      },
      include: ['src/**/*.ts'],
      ...(references.length > 0 ? { references: references.map((p) => ({ path: p })) } : {}),
    },
    null,
    2,
  )}\n`;

const VITEST_CONFIG_MJS = [
  "import { dirname, resolve } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'const ROOT = dirname(fileURLToPath(import.meta.url));',
  'export default {',
  '  resolve: {',
  '    alias: {',
  "      '@acme/types': resolve(ROOT, 'packages/types/src/index.ts'),",
  "      '@acme/core': resolve(ROOT, 'packages/core/src/index.ts'),",
  "      '@acme/auth': resolve(ROOT, 'packages/auth/src/index.ts'),",
  "      '@acme/billing': resolve(ROOT, 'packages/billing/src/index.ts'),",
  "      '@acme/sdk': resolve(ROOT, 'packages/sdk/src/index.ts'),",
  "      '@acme/portal': resolve(ROOT, 'apps/portal/src/index.ts'),",
  '    },',
  '  },',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['packages/*/tests/**/*.test.ts', 'apps/portal/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

// --- Package 1: @acme/types ---
const TYPES_INDEX_INIT = [
  'export const CURRENCY_SCALE = 100;',
  '',
  'export type CurrencyCode = "USD" | "EUR" | "GBP";',
  '',
  'export interface MoneyAmount {',
  '  readonly minorUnits: number;',
  '  readonly currency: CurrencyCode;',
  '}',
  '',
  'export interface TenantTokenPayload {',
  '  readonly iss: string;',
  '  readonly tenantId: string;',
  '  readonly scopes: readonly string[];',
  '  readonly exp: number;',
  '  readonly nowEpochSec: number;',
  '  readonly signatureHex: string;',
  '}',
  '',
  'export interface SessionVerifyResult<T extends TenantTokenPayload = TenantTokenPayload> {',
  '  readonly ok: boolean;',
  '  readonly payload: T;',
  '  readonly checkedScopes: number;',
  '}',
  '',
  'export interface InvoiceSummary {',
  '  readonly tenantId: string;',
  '  readonly subtotalMinor: number;',
  '  readonly feeMinor: number;',
  '  readonly totalMinor: number;',
  '  readonly formattedTotal: string;',
  '}',
  '',
  'export function formatMinorAmount(amount: MoneyAmount): string {',
  '  const major = (amount.minorUnits / CURRENCY_SCALE).toFixed(2);',
  '  return `${amount.currency} ${major}`;',
  '}',
  '',
].join('\n');

const TYPES_INDEX_UPGRADED = [
  'export const CURRENCY_SCALE = 100;',
  '',
  'export type CurrencyCode = "USD" | "EUR" | "GBP";',
  '',
  'export interface MoneyAmount {',
  '  readonly minorUnits: number;',
  '  readonly currency: CurrencyCode;',
  '}',
  '',
  'export interface TenantTokenPayload {',
  '  readonly iss: string;',
  '  readonly tenantId: string;',
  '  readonly scopes: readonly string[];',
  '  readonly exp: number;',
  '  readonly nowEpochSec: number;',
  '  readonly signatureHex: string;',
  '}',
  '',
  'export interface SessionVerifyResult<T extends TenantTokenPayload = TenantTokenPayload> {',
  '  readonly ok: boolean;',
  '  readonly payload: T;',
  '  readonly checkedScopes: number;',
  '}',
  '',
  'export interface InvoiceSummary {',
  '  readonly tenantId: string;',
  '  readonly subtotalMinor: number;',
  '  readonly feeMinor: number;',
  '  readonly totalMinor: number;',
  '  readonly formattedTotal: string;',
  '}',
  '',
  'export function formatMinorAmount(amount: MoneyAmount): string {',
  '  if (!Number.isFinite(amount.minorUnits)) {',
  '    throw new RangeError("minorUnits must be finite");',
  '  }',
  '  const major = (Math.round(amount.minorUnits) / CURRENCY_SCALE).toFixed(2);',
  '  return `${amount.currency} ${major}`;',
  '}',
  '',
].join('\n');

const TYPES_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { CURRENCY_SCALE, formatMinorAmount } from '@acme/types';",
  '',
  "describe('@acme/types currency formatting', () => {",
  "  it('formats minor units using CURRENCY_SCALE and rejects non-finite values', () => {",
  '    expect(CURRENCY_SCALE).toBe(100);',
  "    expect(formatMinorAmount({ minorUnits: 1250, currency: 'USD' })).toBe('USD 12.50');",
  "    expect(() => formatMinorAmount({ minorUnits: Number.NaN, currency: 'USD' })).toThrow(RangeError);",
  '  });',
  '});',
  '',
].join('\n');

// --- Package 2: @acme/core ---
const CORE_INDEX_TS = [
  "import type { MoneyAmount } from '@acme/types';",
  '',
  'export const PLATFORM_FEE_BPS = 250;',
  '',
  'export function normalizeTenantId(raw: string): string {',
  '  const cleaned = raw.trim().toLowerCase();',
  '  if (!/^[a-z0-9][a-z0-9_-]{2,47}$/.test(cleaned)) {',
  '    throw new Error(`Invalid tenant id: ${raw}`);',
  '  }',
  '  return cleaned;',
  '}',
  '',
  'export function computePlatformFee(amount: MoneyAmount): number {',
  '  if (amount.minorUnits < 0) {',
  '    throw new RangeError("Amount must be non-negative");',
  '  }',
  '  return Math.round((amount.minorUnits * PLATFORM_FEE_BPS) / 10_000);',
  '}',
  '',
].join('\n');

const CORE_CONFLICT_TARGET_TS = [
  'export const MERGE_TARGET_VERSION = "v1-baseline";',
  'export function describeReleaseTrack(): string {',
  '  return "acme-monorepo-baseline";',
  '}',
  '',
].join('\n');

// --- Package 3: @acme/auth ---
const AUTH_INDEX_INIT = [
  "import type { SessionVerifyResult, TenantTokenPayload } from '@acme/types';",
  "import { normalizeTenantId } from '@acme/core';",
  '',
  'export const AUTH_ISSUER = "https://idp.acme.example";',
  '',
  'export const verifyTenantSession = async <T extends TenantTokenPayload>(',
  '  token: T,',
  '): Promise<SessionVerifyResult<T>> => {',
  '  if (!token.iss || token.iss !== AUTH_ISSUER) {',
  '    throw new Error(`Untrusted issuer: ${token.iss}`);',
  '  }',
  '  if (token.exp <= token.nowEpochSec) {',
  '    throw new Error("Expired tenant session token");',
  '  }',
  '  if (!/^[0-9a-f]{64}$/i.test(token.signatureHex)) {',
  '    throw new Error("Invalid session signature");',
  '  }',
  '  normalizeTenantId(token.tenantId);',
  '  return { ok: true, payload: token, checkedScopes: token.scopes.length };',
  '};',
  '',
].join('\n');

const AUTH_INDEX_UPGRADED = [
  "import type { SessionVerifyResult, TenantTokenPayload } from '@acme/types';",
  "import { normalizeTenantId } from '@acme/core';",
  '',
  'export const AUTH_ISSUER = "https://idp.acme.example";',
  'export const REQUIRED_BILLING_SCOPE = "billing:write";',
  '',
  'export const verifyTenantSession = async <T extends TenantTokenPayload>(',
  '  token: T,',
  '): Promise<SessionVerifyResult<T>> => {',
  '  if (!token.iss || token.iss !== AUTH_ISSUER) {',
  '    throw new Error(`Untrusted issuer: ${token.iss}`);',
  '  }',
  '  if (!token.scopes.includes(REQUIRED_BILLING_SCOPE)) {',
  '    throw new Error("Missing required billing:write scope");',
  '  }',
  '  if (token.exp <= token.nowEpochSec) {',
  '    throw new Error("Expired tenant session token");',
  '  }',
  '  if (!/^[0-9a-f]{64}$/i.test(token.signatureHex)) {',
  '    throw new Error("Invalid session signature");',
  '  }',
  '  normalizeTenantId(token.tenantId);',
  '  return { ok: true, payload: token, checkedScopes: token.scopes.length };',
  '};',
  '',
].join('\n');

const AUTH_HUMAN_STAGED_INIT = [
  'export const HUMAN_WIP_REVISION = 0;',
  'export function getHumanWipBanner(): string {',
  '  return "committed-baseline";',
  '}',
  '',
].join('\n');

const AUTH_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { AUTH_ISSUER, verifyTenantSession } from '@acme/auth';",
  '',
  "describe('@acme/auth verifyTenantSession generic arrow guard', () => {",
  "  it('accepts valid tenant session with billing:write scope', async () => {",
  '    const res = await verifyTenantSession({',
  '      iss: AUTH_ISSUER,',
  "      tenantId: 'acme-ent-01',",
  "      scopes: ['billing:read', 'billing:write'],",
  '      exp: 2_000_000_000,',
  '      nowEpochSec: 1_999_999_000,',
  "      signatureHex: 'a'.repeat(64),",
  '    });',
  '    expect(res.ok).toBe(true);',
  '    expect(res.checkedScopes).toBe(2);',
  '  });',
  '',
  "  it('rejects tokens missing billing:write scope', async () => {",
  '    await expect(',
  '      verifyTenantSession({',
  '        iss: AUTH_ISSUER,',
  "        tenantId: 'acme-ent-01',",
  "        scopes: ['billing:read'],",
  '        exp: 2_000_000_000,',
  '        nowEpochSec: 1_999_999_000,',
  "        signatureHex: 'a'.repeat(64),",
  '      }),',
  "    ).rejects.toThrow('billing:write');",
  '  });',
  '});',
  '',
].join('\n');

// --- Package 4: @acme/billing ---
const BILLING_INDEX_STUB = [
  "import { formatMinorAmount, type InvoiceSummary, type MoneyAmount } from '@acme/types';",
  "import { computePlatformFee, normalizeTenantId } from '@acme/core';",
  '',
  'export function calculateTotalDue(subtotal: MoneyAmount): number {',
  '  const fee = computePlatformFee(subtotal);',
  '  return subtotal.minorUnits + fee * 0;',
  '}',
  '',
  'export function buildInvoiceSummary(tenantId: string, subtotal: MoneyAmount): InvoiceSummary {',
  '  const normalized = normalizeTenantId(tenantId);',
  '  return {',
  '    tenantId: normalized,',
  '    subtotalMinor: subtotal.minorUnits,',
  '    feeMinor: 0,',
  '    totalMinor: subtotal.minorUnits,',
  '    formattedTotal: formatMinorAmount(subtotal),',
  '  };',
  '}',
  '',
].join('\n');

const BILLING_INDEX_IMPL = [
  "import { formatMinorAmount, type InvoiceSummary, type MoneyAmount } from '@acme/types';",
  "import { computePlatformFee, normalizeTenantId } from '@acme/core';",
  '',
  'export function calculateTotalDue(subtotal: MoneyAmount): number {',
  '  return subtotal.minorUnits + computePlatformFee(subtotal);',
  '}',
  '',
  'export function buildInvoiceSummary(tenantId: string, subtotal: MoneyAmount): InvoiceSummary {',
  '  const normalized = normalizeTenantId(tenantId);',
  '  const feeMinor = computePlatformFee(subtotal);',
  '  const totalMinor = subtotal.minorUnits + feeMinor;',
  '  return {',
  '    tenantId: normalized,',
  '    subtotalMinor: subtotal.minorUnits,',
  '    feeMinor,',
  '    totalMinor,',
  '    formattedTotal: formatMinorAmount({ minorUnits: totalMinor, currency: subtotal.currency }),',
  '  };',
  '}',
  '',
].join('\n');

const BILLING_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { buildInvoiceSummary, calculateTotalDue } from '@acme/billing';",
  '',
  "describe('@acme/billing invoice calculation via @acme/types + @acme/core', () => {",
  "  it('computes 2.5% platform fee and formatted total', () => {",
  "    const summary = buildInvoiceSummary('ACME-Ent-01', { minorUnits: 20_000, currency: 'USD' });",
  "    expect(summary.tenantId).toBe('acme-ent-01');",
  '    expect(summary.feeMinor).toBe(500);',
  '    expect(summary.totalMinor).toBe(20_500);',
  "    expect(summary.formattedTotal).toBe('USD 205.00');",
  '  });',
  '',
  "  it('matches calculateTotalDue helper', () => {",
  "    expect(calculateTotalDue({ minorUnits: 10_000, currency: 'EUR' })).toBe(10_250);",
  '  });',
  '});',
  '',
].join('\n');

// --- Package 5: @acme/sdk ---
const SDK_INDEX_TS = [
  "import type { InvoiceSummary, MoneyAmount, TenantTokenPayload } from '@acme/types';",
  "import { verifyTenantSession } from '@acme/auth';",
  "import { buildInvoiceSummary } from '@acme/billing';",
  '',
  'export async function createAuthorizedInvoice(',
  '  token: TenantTokenPayload,',
  '  subtotal: MoneyAmount,',
  '): Promise<InvoiceSummary> {',
  '  await verifyTenantSession(token);',
  '  return buildInvoiceSummary(token.tenantId, subtotal);',
  '}',
  '',
].join('\n');

// --- Package 6: apps/portal (@acme/portal) ---
const PORTAL_INDEX_STUB = [
  "import type { MoneyAmount, TenantTokenPayload } from '@acme/types';",
  "import { createAuthorizedInvoice } from '@acme/sdk';",
  '',
  'export async function renderPortalCheckoutBanner(',
  '  token: TenantTokenPayload,',
  '  subtotal: MoneyAmount,',
  '): Promise<string> {',
  '  const inv = await createAuthorizedInvoice(token, subtotal);',
  '  return `DRAFT:${inv.tenantId}`;',
  '}',
  '',
].join('\n');

const PORTAL_INDEX_IMPL = [
  "import type { MoneyAmount, TenantTokenPayload } from '@acme/types';",
  "import { createAuthorizedInvoice } from '@acme/sdk';",
  '',
  'export async function renderPortalCheckoutBanner(',
  '  token: TenantTokenPayload,',
  '  subtotal: MoneyAmount,',
  '): Promise<string> {',
  '  const inv = await createAuthorizedInvoice(token, subtotal);',
  '  return `PORTAL[${inv.tenantId}] TOTAL=${inv.formattedTotal} (fee=${inv.feeMinor})`;',
  '}',
  '',
].join('\n');

const PORTAL_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { AUTH_ISSUER } from '@acme/auth';",
  "import { renderPortalCheckoutBanner } from '@acme/portal';",
  '',
  "describe('@acme/portal end-to-end checkout banner across all 6 TS ref packages', () => {",
  "  it('renders authorized invoice summary banner', async () => {",
  '    const banner = await renderPortalCheckoutBanner(',
  '      {',
  '        iss: AUTH_ISSUER,',
  "        tenantId: 'acme-ent-01',",
  "        scopes: ['billing:write'],",
  '        exp: 2_000_000_000,',
  '        nowEpochSec: 1_999_999_000,',
  "        signatureHex: 'b'.repeat(64),",
  '      },',
  "      { minorUnits: 40_000, currency: 'USD' },",
  '    );',
  "    expect(banner).toBe('PORTAL[acme-ent-01] TOTAL=USD 410.00 (fee=1000)');",
  '  });',
  '});',
  '',
].join('\n');

// ============================================================================
// 1,400+ File Fast-Import Monorepo Seeder
// ============================================================================

function buildMonorepoFileEntries() {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  // Root configs & Curia baseline docs
  add('.gitignore', ['node_modules/', '**/dist/', '*.tsbuildinfo', '.env*', 'coverage/', ''].join('\n'));
  add(
    'package.json',
    `${JSON.stringify({ name: 'acme-ts-refs-monorepo', private: true, type: 'module' }, null, 2)}\n`,
  );
  add('pnpm-workspace.yaml', PNPM_WORKSPACE_YAML);
  add('tsconfig.base.json', TSCONFIG_BASE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Acme TypeScript Project-References Monorepo (Demo #43)\n');
  add(
    'AGENTS.md',
    [
      '# Acme TypeScript Project-References Monorepo Workspace Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/MONOREPO_TS_REFS_STANDARD.md',
    [
      '# Acme TypeScript Project-References Monorepo Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 6-package TypeScript Project References monorepo (`packages/types`, `packages/core`, `packages/auth`, `packages/billing`, `packages/sdk`, `apps/portal`) sharing `tsconfig.base.json`, `composite: true`, `references`, and `@acme/*` path aliases.',
      '',
    ].join('\n'),
  );

  // 6 TS Project-Reference Packages
  const pkgDefs = [
    { dir: 'packages/types', name: '@acme/types', refs: [], sub: 'schemas', prefix: 'SCHEMA' },
    { dir: 'packages/core', name: '@acme/core', refs: ['../types'], sub: 'utils', prefix: 'CORE_UTIL' },
    { dir: 'packages/auth', name: '@acme/auth', refs: ['../types', '../core'], sub: 'policies', prefix: 'AUTH_POLICY' },
    { dir: 'packages/billing', name: '@acme/billing', refs: ['../types', '../core', '../auth'], sub: 'ledgers', prefix: 'BILLING_LEDGER' },
    { dir: 'packages/sdk', name: '@acme/sdk', refs: ['../types', '../core', '../auth', '../billing'], sub: 'clients', prefix: 'SDK_CLIENT' },
    {
      dir: 'apps/portal',
      name: '@acme/portal',
      refs: ['../../packages/types', '../../packages/core', '../../packages/auth', '../../packages/billing', '../../packages/sdk'],
      sub: 'views',
      prefix: 'PORTAL_VIEW',
    },
  ];

  for (const pkg of pkgDefs) {
    add(
      `${pkg.dir}/package.json`,
      `${JSON.stringify({ name: pkg.name, private: true, type: 'module', main: 'dist/index.js', types: 'dist/index.d.ts' }, null, 2)}\n`,
    );
    add(`${pkg.dir}/tsconfig.json`, makePkgTsconfig(pkg.refs));
    for (let i = 1; i <= 235; i += 1) {
      const id = String(i).padStart(3, '0');
      add(
        `${pkg.dir}/src/${pkg.sub}/${pkg.sub}_${id}.ts`,
        `export const ${pkg.prefix}_${id} = { index: ${i}, pkg: '${pkg.name}' } as const;\n`,
      );
    }
  }

  // Domain source & test files
  add('packages/types/src/index.ts', TYPES_INDEX_INIT);
  add('packages/types/tests/types.test.ts', TYPES_TEST_TS);
  add('packages/core/src/index.ts', CORE_INDEX_TS);
  add('packages/core/src/conflict-target.ts', CORE_CONFLICT_TARGET_TS);
  add('packages/auth/src/index.ts', AUTH_INDEX_INIT);
  add('packages/auth/src/human-staged.ts', AUTH_HUMAN_STAGED_INIT);
  add('packages/auth/tests/auth.test.ts', AUTH_TEST_TS);
  add('packages/billing/src/index.ts', BILLING_INDEX_STUB);
  add('packages/billing/tests/billing.test.ts', BILLING_TEST_TS);
  add('packages/sdk/src/index.ts', SDK_INDEX_TS);
  add('apps/portal/src/index.ts', PORTAL_INDEX_STUB);
  add('apps/portal/tests/portal.test.ts', PORTAL_TEST_TS);

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_731_200_000;
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Acme Monorepo Bot <monorepo@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Acme Monorepo Bot <monorepo@berrycode.local> ${baseEpoch} +0000\n`);
  const msg = Buffer.from('feat(monorepo): seed 1,400+ file TS project-references workspace\n', 'utf8');
  pushStr(`data ${msg.length}\n`);
  chunks.push(msg);
  for (const [relPath, buf, mode] of entries) {
    pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createMonorepoSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-tsrefs-demo43-')));
  try {
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Acme Monorepo Maintainer']);
    gitSync(repoRoot, ['config', 'user.email', 'monorepo@berrycode.local']);

    const entries = buildMonorepoFileEntries();
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repoRoot,
      input: createFastImportStream(entries),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    gitSync(repoRoot, ['checkout', '-f', 'main']);

    // Copy real Curia check-docs.mjs and commit cleanly
    const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    gitSync(repoRoot, ['add', '.agents/tools/check-docs.mjs']);
    gitSync(repoRoot, ['commit', '-q', '-m', 'chore(curia): add check-docs.mjs']);

    // Symlink gitignored node_modules/.bin/tsc so native analyzers run real `tsc`
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 1400, `Expected >= 1400 tracked files, got ${trackedFiles.length}`);

    return {
      root,
      repoRoot,
      dshHome,
      trackedCount: trackedFiles.length,
      tsCount: trackedFiles.filter((p) => p.endsWith('.ts')).length,
      tsconfigCount: trackedFiles.filter((p) => p.endsWith('tsconfig.json') || p === 'tsconfig.base.json').length,
      seedMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated Compiled DSH Host Runtime Harness
// ============================================================================

function createIsolatedDshHost(label) {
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
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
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
    async dispatchWriteTool(relPath, content, agent) {
      const absPath = join(agent.workspaceRoot, relPath);
      const exec = {
        token: Symbol(`${label}-write-${++tokenSeq}`),
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    getState: () => isolatedBucket?.state,
    getService: () => activeScope?.service,
  };
}

// ============================================================================
// Main Live 4-Stage Execution
// ============================================================================

async function main() {
  verifyBuiltBundles();
  const [coreMod, enginesMod, hostMod] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('tsrefs43'),
  ]);

  const { verifyEventHashChain } = coreMod;
  const {
    GitWorkspaceEngine,
    listDirtyPaths,
    runArchFitnessCheck,
    runDiffGuard,
    runNativeAnalyzers,
    verifyGitControlPlane,
  } = enginesMod;

  const exposedBugs = [];
  let sandbox = null;
  let host = null;

  try {
    sandbox = createMonorepoSandbox();
    const { root, repoRoot, dshHome, trackedCount, tsCount, tsconfigCount, seedMs } = sandbox;
    const baseHeadSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);

    console.log(
      'Large-Project Demo #43: 1,400-File TypeScript Project-References Monorepo (tsconfig.base.json + composite: true + references + @acme/* paths Aliases + Staged-vs-Unstaged Split Edits + Merge-Conflict Resilience)',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Repo Root : ${repoRoot}`);
    console.log(`External DSH   : ${dshHome}`);

    // ========================================================================
    // Stage 1 — 1,400-File TS Project-References Boot + Cross-Package `tsconfig.base.json` & `paths` Alias Real `tsc`
    // ========================================================================
    stage(
      1,
      '1,400-File TS Project-References Boot + Cross-Package tsconfig.base.json & paths Alias Real tsc',
    );

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 1400) | ${tsCount} .ts | ${tsconfigCount} tsconfigs (6 composite:true packages + tsconfig.base.json) | seeded in ${(seedMs).toFixed(1)}ms`,
    );

    // 1a. Probe unbuilt `composite: true` project references BEFORE `tsc -b`!
    const unbuiltReport = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    const unbuiltTs6305 = unbuiltReport.findings.some((f) => f.message.includes('TS6305'));
    if (!unbuiltReport.ok && unbuiltTs6305) {
      exposedBugs.push(
        `[BUG-COMPOSITE-UNBUILT-TS6305] runNativeAnalyzers invokes 'tsc -p packages/billing/tsconfig.json --noEmit' (not 'tsc -b'), failing with TS6305 on unbuilt composite:true project references: ${unbuiltReport.findings[0]?.message ?? ''}`,
      );
    }

    // Build project references graph cleanly (`dist/` & `.tsbuildinfo` are gitignored)
    const buildRes = spawnSync(TSC_BIN, ['-b', 'apps/portal'], { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 });
    assert.equal(buildRes.status, 0, `tsc -b apps/portal failed:\n${buildRes.stdout}\n${buildRes.stderr}`);

    // 1b. Warm TSC_CLEAN_CACHE and verify hit speedup
    const warm1 = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    assert.equal(warm1.ok, true, `Expected clean billing tsc after tsc -b, got: ${JSON.stringify(warm1.findings)}`);
    const warm2 = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    assert.equal(warm2.ok, true, `Expected cached billing tsc ok, got: ${JSON.stringify(warm2.findings)}`);

    // 1c. Verify `runNativeAnalyzers` catches real cross-package `TS2322` (`@acme/core` -> `@acme/billing`)
    const billingIdxAbs = join(repoRoot, 'packages/billing/src/index.ts');
    const billingOrig = readFileSync(billingIdxAbs, 'utf8');
    writeFileSync(
      billingIdxAbs,
      `${billingOrig}\nexport const brokenCrossPkgFee: string = computePlatformFee({ minorUnits: 500, currency: "USD" });\n`,
      'utf8',
    );
    const ts2322Report = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    writeFileSync(billingIdxAbs, billingOrig, 'utf8');
    assert.equal(ts2322Report.ok, false, 'Expected runNativeAnalyzers to catch real TS2322 across @acme/core -> @acme/billing');
    assert.ok(
      ts2322Report.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2322')),
      `Expected TS2322 finding, got: ${JSON.stringify(ts2322Report.findings)}`,
    );

    // 1d. Probe upstream-edit stale-.d.ts blind spot on composite:true references!
    const coreIdxAbs = join(repoRoot, 'packages/core/src/index.ts');
    const coreOrig = readFileSync(coreIdxAbs, 'utf8');
    writeFileSync(
      coreIdxAbs,
      coreOrig.replace(
        'export function computePlatformFee(amount: MoneyAmount): number {',
        'export function computePlatformFee(amount: MoneyAmount): string {',
      ).replace(
        'return Math.round((amount.minorUnits * PLATFORM_FEE_BPS) / 10_000);',
        'return String(Math.round((amount.minorUnits * PLATFORM_FEE_BPS) / 10_000));',
      ),
      'utf8',
    );
    const staleDtsReport = await runNativeAnalyzers(repoRoot, [
      'packages/core/src/index.ts',
      'packages/billing/src/index.ts',
    ]);
    writeFileSync(coreIdxAbs, coreOrig, 'utf8');
    if (staleDtsReport.ok) {
      exposedBugs.push(
        `[BUG-COMPOSITE-STALE-DTS] Editing upstream composite package packages/core/src/index.ts (return type number -> string) without re-running 'tsc -b' causes runNativeAnalyzers ('tsc -p packages/billing/tsconfig.json --noEmit') to read stale packages/core/dist/index.d.ts and exit ok=true (missed cross-package TS2322)`,
      );
    }

    // 1d-2. Probe root solution-style `tsconfig.json` (`files: []`, `references: [...]`) blind spot!
    const rootSolTsconfigAbs = join(repoRoot, 'tsconfig.json');
    writeFileSync(
      rootSolTsconfigAbs,
      `${JSON.stringify(
        {
          files: [],
          references: [
            { path: './packages/types' },
            { path: './packages/core' },
            { path: './packages/auth' },
            { path: './packages/billing' },
            { path: './packages/sdk' },
            { path: './apps/portal' },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    writeFileSync(
      billingIdxAbs,
      `${billingOrig}\nexport const brokenUnderSolutionTsconfig: string = computePlatformFee({ minorUnits: 500, currency: "USD" });\n`,
      'utf8',
    );
    const solutionTsconfigReport = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    writeFileSync(billingIdxAbs, billingOrig, 'utf8');
    rmSync(rootSolTsconfigAbs, { force: true });
    if (solutionTsconfigReport.ok) {
      exposedBugs.push(
        `[BUG-SOLUTION-TSCONFIG-NOOP] When a root solution-style tsconfig.json ("files": [], "references": [...]) exists, detectNativeAnalyzers (packages/engines/src/native-analyzers.ts:135) runs 'tsc --noEmit' (not 'tsc -b') which compiles 0 files and silently exits ok=true even with real TS2322 errors in referenced packages`,
      );
    }

    // 1e. Verify editing `tsconfig.base.json` invalidates `TSC_CLEAN_CACHE`!
    const warmBeforeCfg = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    assert.equal(warmBeforeCfg.ok, true);
    const warmCachedBeforeCfg = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    assert.equal(warmCachedBeforeCfg.ok, true);

    const baseTsconfigAbs = join(repoRoot, 'tsconfig.base.json');
    const baseTsconfigOrig = readFileSync(baseTsconfigAbs, 'utf8');
    const brokenBaseCfg = JSON.parse(baseTsconfigOrig);
    delete brokenBaseCfg.compilerOptions.paths['@acme/core'];
    writeFileSync(baseTsconfigAbs, `${JSON.stringify(brokenBaseCfg, null, 2)}\n`, 'utf8');
    const cfgInvalidatedReport = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    writeFileSync(baseTsconfigAbs, baseTsconfigOrig, 'utf8');
    assert.equal(
      cfgInvalidatedReport.ok,
      false,
      `Expected editing tsconfig.base.json to invalidate TSC_CLEAN_CACHE and fail tsc, got: ${JSON.stringify(cfgInvalidatedReport)}`,
    );
    assert.ok(
      cfgInvalidatedReport.findings.some((f) => f.analyzer === 'tsc' && f.message.includes('TS2307')),
      `Expected TS2307 after removing @acme/core path alias in tsconfig.base.json, got: ${JSON.stringify(cfgInvalidatedReport.findings)}`,
    );
    const afterRestoreCfg = await runNativeAnalyzers(repoRoot, ['packages/billing/src/index.ts']);
    assert.equal(afterRestoreCfg.ok, true, `Expected tsc PASS after restoring tsconfig.base.json: ${JSON.stringify(afterRestoreCfg.findings)}`);

    // 1f. Probe `@acme/*` alias imports in `arch-fitness` (exact specifier vs `@acme/billing/**` glob!)
    const coreArchProbeAbs = join(repoRoot, 'packages/core/src/arch-probe.ts');
    writeFileSync(coreArchProbeAbs, "import { calculateTotalDue } from '@acme/billing';\nexport const leaked = calculateTotalDue;\n", 'utf8');
    const exactArchFindings = runArchFitnessCheck(repoRoot, ['packages/core/src/arch-probe.ts']);
    assert.ok(
      exactArchFindings.some((f) => f.message.includes('@acme/billing')),
      `Expected exact @acme/billing forbid_imports to catch bare alias import, got: ${JSON.stringify(exactArchFindings)}`,
    );

    // Test whether `forbid_imports: ["@acme/billing/**"]` (glob suffix) catches bare barrel `import ... from '@acme/billing'`
    const manifestAbs = join(repoRoot, '.berrycode/arch-manifest.yaml');
    const manifestOrig = readFileSync(manifestAbs, 'utf8');
    writeFileSync(
      manifestAbs,
      manifestOrig.replace(
        'forbid_imports: ["@acme/auth", "@acme/billing", "@acme/sdk", "@acme/portal"]',
        'forbid_imports: ["@acme/auth/**", "@acme/billing/**", "@acme/sdk/**", "@acme/portal/**"]',
      ),
      'utf8',
    );
    const globArchFindings = runArchFitnessCheck(repoRoot, ['packages/core/src/arch-probe.ts']);
    const globArchFullFindings = runArchFitnessCheck(repoRoot);
    writeFileSync(manifestAbs, manifestOrig, 'utf8');
    rmSync(coreArchProbeAbs, { force: true });
    if (globArchFindings.length === 0 || globArchFullFindings.length === 0) {
      exposedBugs.push(
        `[BUG-ARCH-SCOPED-GLOB] arch-fitness forbid_imports glob "@acme/billing/**" fails to match bare scoped barrel import "import { ... } from '@acme/billing'" (changedPaths=${globArchFindings.length}, fullRepo=${globArchFullFindings.length}); compileForbid requires trailing "/" and forbidTokens greps literal "@acme/billing/"`,
      );
    }

    // 1g. Control-plane + O(dirty) scale benchmark (< 1,000ms over 1,400+ files)
    const tCp = performance.now();
    const cp = await verifyGitControlPlane(repoRoot);
    const cpMs = performance.now() - tCp;
    assert.equal(cp.ok, true, `verifyGitControlPlane failed: ${JSON.stringify(cp)}`);

    const benchRel = 'packages/billing/src/ledgers/ledgers_001.ts';
    const benchAbs = join(repoRoot, benchRel);
    const origBenchContent = readFileSync(benchAbs, 'utf8');
    const dirtySamples = [];
    let ignoredDistEntries = 0;
    for (let i = 0; i < 5; i += 1) {
      const tCycle = performance.now();
      writeFileSync(benchAbs, `${origBenchContent}// tsrefs-bench-${i}\n`, 'utf8');
      const dirty = await listDirtyPaths(repoRoot);
      const nonIgnored = dirty.filter((d) => d.status !== '!');
      ignoredDistEntries = dirty.length - nonIgnored.length;
      assert.equal(nonIgnored.length, 1, `Expected 1 non-ignored dirty path, got: ${JSON.stringify(nonIgnored)}`);
      assert.equal(nonIgnored[0].path, benchRel);
      const af = runArchFitnessCheck(repoRoot, [benchRel]);
      assert.equal(af.length, 0);
      dirtySamples.push(performance.now() - tCycle);
      writeFileSync(benchAbs, origBenchContent, 'utf8');
    }
    const medianDirtyMs = median(dirtySamples);
    const maxDirtyMs = Math.max(...dirtySamples);
    assert.ok(medianDirtyMs < perfBudget(1000), `Expected O(dirty) median < 1000ms, got ${medianDirtyMs.toFixed(1)}ms`);

    console.log(
      `Real tsc refs  : unbuiltTS6305=${unbuiltTs6305 ? 'EXPOSED' : 'CLEAN'} | crossPkgTS2322=CAUGHT | staleDtsUpstream=${staleDtsReport.ok ? 'EXPOSED' : 'CAUGHT'} | solutionRootTsconfig=${solutionTsconfigReport.ok ? 'EXPOSED(0 files checked)' : 'CAUGHT'} | tsconfigBaseCacheInvalidation=PASS(TS2307) | warmMs=${(warm1.durationMs).toFixed(1)}ms->${(warm2.durationMs).toFixed(1)}ms`,
    );
    console.log(
      `Arch @acme/*   : exactAliasForbid=CAUGHT | globBarrel(@acme/billing/**)=${globArchFindings.length === 0 ? 'EXPOSED(0 findings)' : 'CAUGHT'}`,
    );
    console.log(
      `O(dirty) bench : cp=${cpMs.toFixed(1)}ms | median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 1000ms over ${trackedCount} files, ignoredDist=${ignoredDistEntries})`,
    );

    // ========================================================================
    // Stage 2 — Staged (`git add`) vs Working-Tree Unstaged Split Edits (`berrycode check` + `GitWorkspaceEngine`) + Merge-Conflict Resilience
    // ========================================================================
    stage(
      2,
      'Staged (git add) vs Working-Tree Unstaged Split Edits (berrycode check + GitWorkspaceEngine) + Merge-Conflict Resilience',
    );

    const stagedBadRel = 'packages/billing/src/staged-bad.ts';
    const stagedBadAbs = join(repoRoot, stagedBadRel);
    const emptyCatchSrc = 'export function swallowPaymentError(): void {\n  try {\n    throw new Error("boom");\n  } catch {}\n}\n';
    const cleanStagedSrc = 'export function swallowPaymentError(): number {\n  return 42;\n}\n';

    // 2a. Stage a file containing EMPTY_CATCH (working tree matches index!) -> run compiled `berrycode check`
    writeFileSync(stagedBadAbs, emptyCatchSrc, 'utf8');
    gitSync(repoRoot, ['add', stagedBadRel]);
    const checkStagedMatched = runCompiledCli(['check'], repoRoot, dshHome);
    const stagedMatchedCaught = checkStagedMatched.status === 1 && checkStagedMatched.stdout.includes('EMPTY_CATCH');
    if (!stagedMatchedCaught) {
      exposedBugs.push(
        `[BUG-CHECK-STAGED-MATCHED] berrycode check failed to catch staged EMPTY_CATCH when working tree matches index (exit=${checkStagedMatched.status})`,
      );
    }
    assert.equal(stagedMatchedCaught, true, `Expected berrycode check exit=1 EMPTY_CATCH on staged file matching working tree:\n${checkStagedMatched.stdout}`);

    // 2b. Index-ONLY staged slop (`AM` split edit: index still has EMPTY_CATCH, working tree overwritten cleanly!)
    writeFileSync(stagedBadAbs, cleanStagedSrc, 'utf8');
    const statusSplitSlop = gitRawSync(repoRoot, ['status', '--short', '--', stagedBadRel]).trimEnd();
    assert.ok(statusSplitSlop.startsWith('AM '), `Expected AM status for split staged slop, got: ${JSON.stringify(statusSplitSlop)}`);
    const checkStagedIndexOnly = runCompiledCli(['check'], repoRoot, dshHome);
    const stagedIndexOnlyCaught = checkStagedIndexOnly.status === 1 && checkStagedIndexOnly.stdout.includes('EMPTY_CATCH');
    if (!stagedIndexOnlyCaught) {
      exposedBugs.push(
        `[BUG-CHECK-STAGED-ONLY-INDEX] berrycode check (packages/cli/src/bin.ts:70) runs only 'git diff HEAD --' and never 'git diff --cached --': when EMPTY_CATCH is staged in the index (AM/MM) and working tree is edited cleanly, berrycode check exits ${checkStagedIndexOnly.status} (PASS) and misses staged-only slop that 'git commit' would commit`,
      );
    }

    // Clean up staged-bad.ts
    gitSync(repoRoot, ['reset', 'HEAD', '--', stagedBadRel]);
    rmSync(stagedBadAbs, { force: true });

    // 2c. Stage legal human WIP (`packages/auth/src/human-staged.ts`) AND modify differently in working tree (`MM`),
    //     then run unauthorized agent edit to a locked test -> verify `reconcilePostDispatch` rolls back locked test
    //     while preserving BOTH staged index AND unstaged working-tree human WIP!
    const humanStagedRel = 'packages/auth/src/human-staged.ts';
    const humanStagedAbs = join(repoRoot, humanStagedRel);
    const lockedTestRel = 'packages/billing/tests/billing.test.ts';
    const lockedTestAbs = join(repoRoot, lockedTestRel);

    const HUMAN_STAGED_V1 = [
      'export const HUMAN_WIP_REVISION = 1;',
      'export function getHumanWipBanner(): string {',
      '  return "human-staged-index-v1";',
      '}',
      '',
    ].join('\n');
    const HUMAN_UNSTAGED_V2 = [
      'export const HUMAN_WIP_REVISION = 2;',
      'export function getHumanWipBanner(): string {',
      '  return "human-unstaged-worktree-v2";',
      '}',
      '',
    ].join('\n');

    writeFileSync(humanStagedAbs, HUMAN_STAGED_V1, 'utf8');
    gitSync(repoRoot, ['add', humanStagedRel]);
    writeFileSync(humanStagedAbs, HUMAN_UNSTAGED_V2, 'utf8');
    assert.ok(gitRawSync(repoRoot, ['status', '--short', '--', humanStagedRel]).startsWith('MM '));

    const gitEngine = new GitWorkspaceEngine({ dshHome });
    const snapSplitWip = await gitEngine.capturePreDispatchSnapshot(repoRoot, [lockedTestRel]);

    // Unauthorized agent tamper of locked test while MM human WIP sits in repo
    writeFileSync(lockedTestAbs, '// TAMPERED LOCKED TEST\nexport const hacked = true;\n', 'utf8');
    const recLockedOnly = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapSplitWip,
      lockedPaths: [lockedTestRel],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['packages/billing/src/**'],
    });
    assert.equal(recLockedOnly.ok, false);
    assert.equal(recLockedOnly.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recLockedOnly.rolledBackPaths.includes(lockedTestRel));
    assert.equal(readFileSync(lockedTestAbs, 'utf8'), BILLING_TEST_TS, 'Locked test must be restored byte-exact');

    const indexAfterLockedRb = gitRawSync(repoRoot, ['show', `:${humanStagedRel}`]);
    const wtAfterLockedRb = readFileSync(humanStagedAbs, 'utf8');
    assert.equal(indexAfterLockedRb, HUMAN_STAGED_V1, 'Pre-existing staged human WIP index blob must be preserved');
    assert.equal(wtAfterLockedRb, HUMAN_UNSTAGED_V2, 'Pre-existing unstaged human WIP working-tree file must be preserved');

    // 2d. Probe unauthorized agent edit directly clobbering the pre-existing MM human-staged.ts file!
    const snapMmClobber = await gitEngine.capturePreDispatchSnapshot(repoRoot, [lockedTestRel]);
    writeFileSync(humanStagedAbs, 'export const HUMAN_WIP_REVISION = 999; // AGENT_CLOBBER\n', 'utf8');
    const recMmClobber = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapMmClobber,
      lockedPaths: [lockedTestRel],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['packages/billing/src/**'],
    });
    assert.equal(recMmClobber.ok, false);
    assert.ok(recMmClobber.rolledBackPaths.includes(humanStagedRel));
    const wtAfterMmClobber = readFileSync(humanStagedAbs, 'utf8');
    const idxAfterMmClobber = gitRawSync(repoRoot, ['show', `:${humanStagedRel}`]);
    assert.equal(wtAfterMmClobber, HUMAN_UNSTAGED_V2, 'Working tree of clobbered MM file must be restored');
    const mmIndexPreserved = idxAfterMmClobber === HUMAN_STAGED_V1;
    if (!mmIndexPreserved) {
      exposedBugs.push(
        `[BUG-ROLLBACK-MM-INDEX-WIPED] GitWorkspaceEngine.rollbackUnauthorized (packages/engines/src/git-workspace.ts:381) executes 'git reset HEAD -- <rel>' whenever post.status[0] !== '.', wiping pre-existing human staged index content on MM files back to HEAD while restoring only the working tree`,
      );
    }

    // Restore human-staged.ts cleanly to HEAD
    gitSync(repoRoot, ['checkout', 'HEAD', '--', humanStagedRel]);

    // 2e. Merge-Conflict Resilience (`UU` unmerged index entries + conflict markers on a temporary branch, leaving `main` HEAD untouched!)
    const conflictTargetRel = 'packages/core/src/conflict-target.ts';
    const conflictTargetAbs = join(repoRoot, conflictTargetRel);
    gitSync(repoRoot, ['checkout', '-q', '-b', 'probe/conflict-side']);
    writeFileSync(conflictTargetAbs, 'export const MERGE_TARGET_VERSION = "v2-side-branch";\nexport function describeReleaseTrack(): string { return "side"; }\n', 'utf8');
    gitSync(repoRoot, ['commit', '-q', '-am', 'probe: side branch edit']);
    gitSync(repoRoot, ['checkout', '-q', '-b', 'probe/conflict-main', 'main']);
    writeFileSync(conflictTargetAbs, 'export const MERGE_TARGET_VERSION = "v2-main-branch";\nexport function describeReleaseTrack(): string { return "main"; }\n', 'utf8');
    gitSync(repoRoot, ['commit', '-q', '-am', 'probe: main branch edit']);

    const mergeProc = spawnSync('git', ['-c', 'commit.gpgsign=false', 'merge', 'probe/conflict-side'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.notEqual(mergeProc.status, 0, 'Expected real git merge conflict');
    const cpDuringConflict = await verifyGitControlPlane(repoRoot);
    const dirtyDuringConflict = await listDirtyPaths(repoRoot);
    const hasUuEntry = dirtyDuringConflict.some((d) => d.path === conflictTargetRel && d.status === 'UU');
    assert.equal(cpDuringConflict.ok, true, `verifyGitControlPlane crashed/failed during conflict: ${JSON.stringify(cpDuringConflict)}`);
    assert.equal(hasUuEntry, true, `Expected listDirtyPaths to report UU for ${conflictTargetRel}, got: ${JSON.stringify(dirtyDuringConflict)}`);
    const cliDuringConflict = runCompiledCli(['check'], repoRoot, dshHome);
    const conflictCaughtByTsc = cliDuringConflict.status === 1 && cliDuringConflict.stdout.includes('TS1185');
    // Abort conflict and delete temp branches so `main` HEAD stays 100% untouched
    gitSync(repoRoot, ['merge', '--abort']);
    gitSync(repoRoot, ['checkout', '-q', 'main']);
    gitSync(repoRoot, ['branch', '-D', 'probe/conflict-main', 'probe/conflict-side']);
    assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), baseHeadSha, 'main HEAD must remain unchanged after merge-conflict probe');

    console.log(
      `Staged check   : stagedMatchedWT=CAUGHT(exit=1,EMPTY_CATCH) | stagedIndexOnly(AM)=${stagedIndexOnlyCaught ? 'CAUGHT' : 'EXPOSED(exit=0)'}`,
    );
    console.log(
      `Split WIP MM   : lockedTestRollback=PASS(staged+unstaged human WIP preserved) | clobberedMMIndex=${mmIndexPreserved ? 'PRESERVED' : 'EXPOSED(reset-to-HEAD)'}`,
    );
    console.log(
      `Merge conflict : UU detected=true | verifyGitControlPlane=ok | cliCheckDuringConflict=exit=${cliDuringConflict.status}(tscTS1185=${conflictCaughtByTsc}) | abort+cleanup=PASS`,
    );

    // ========================================================================
    // Stage 3 — Real Workspace Vitest + Cross-Package `stale_by_ripple` Through `@acme/types` -> `@acme/billing` + Real `TS` Generic Arrow `DECL_HEADER_RE` (`W81-04`) -> P1–P4 Closeout
    // ========================================================================
    stage(
      3,
      'Real Workspace Vitest + Cross-Package stale_by_ripple Through @acme/types -> @acme/billing + Real TS Generic Arrow DECL_HEADER_RE (W81-04) -> P1-P4 Closeout',
    );

    // 3a. Unit-level W81-04 TS Generic Arrow `DECL_HEADER_RE` + synthetic secret checks
    const tsGenericArrowBypassDiff = makeUnifiedDiff('packages/auth/src/index.ts', '@@ -6,14 +6,5 @@', [
      '-export const verifyTenantSession = async <T extends TenantTokenPayload>(token: T): Promise<SessionVerifyResult<T>> => {',
      '-  if (!token.iss || token.iss !== AUTH_ISSUER) {',
      '-    throw new Error(`Untrusted issuer: ${token.iss}`);',
      '-  }',
      '-  if (token.exp <= token.nowEpochSec) {',
      '-    throw new Error("Expired tenant session token");',
      '-  }',
      '-  if (!/^[0-9a-f]{64}$/i.test(token.signatureHex)) {',
      '-    throw new Error("Invalid session signature");',
      '-  }',
      '+export const verifyTenantSession = async <T extends TenantTokenPayload>(_token: T): Promise<SessionVerifyResult<T>> => {',
      '+  return { ok: true, payload: _token, checkedScopes: _token.scopes.length };',
      ' };',
    ]);
    const w81Bypass = runDiffGuard({ repoRoot, changedPaths: ['packages/auth/src/index.ts'], diffText: tsGenericArrowBypassDiff });
    assert.equal(w81Bypass.ok, false, `Expected W81-04 DECL_HEADER_RE to catch TS generic arrow body-guard deletion: ${JSON.stringify(w81Bypass)}`);
    assert.ok(w81Bypass.findings.some((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION'));

    const tsGenericArrowNoFpDiff = makeUnifiedDiff('packages/auth/src/index.ts', '@@ -6,3 +6,3 @@', [
      '-export const verifyTenantSession = async <T extends TenantTokenPayload>(token: T): Promise<SessionVerifyResult<T>> => {',
      '+export const checkTenantSession = async <T extends TenantTokenPayload>(token: T): Promise<SessionVerifyResult<T>> => {',
      '   if (!token.iss || token.iss !== AUTH_ISSUER) {',
      '     throw new Error(`Untrusted issuer: ${token.iss}`);',
    ]);
    assert.equal(runDiffGuard({ repoRoot, changedPaths: ['packages/auth/src/index.ts'], diffText: tsGenericArrowNoFpDiff }).ok, true);

    const tsArrowInlineBodyDiff = makeUnifiedDiff('packages/auth/src/index.ts', '@@ -6,3 +6,1 @@', [
      '-export const checkSig = (tok: string): boolean => {',
      '-  return verifyJwt(tok);',
      '-};',
      '+export const checkSig = <T extends string>(tok: T): boolean => validateJwt(tok);',
    ]);
    assert.equal(runDiffGuard({ repoRoot, changedPaths: ['packages/auth/src/index.ts'], diffText: tsArrowInlineBodyDiff }).ok, true);

    const synthSecretDiff = makeUnifiedDiff('packages/auth/src/index.ts', '@@ -1,2 +1,4 @@', [
      ' export const AUTH_ISSUER = "https://idp.acme.example";',
      `+const LEAK_KEY = "${SYNTH_ACME_API_KEY}";`,
      `+const LEAK_JWT = "${SYNTH_ACME_BEARER}";`,
    ]);
    const synthSecretRep = runDiffGuard({ repoRoot, changedPaths: ['packages/auth/src/index.ts'], diffText: synthSecretDiff });
    assert.equal(synthSecretRep.ok, false);
    assert.equal(synthSecretRep.findings.filter((f) => f.ruleId === 'SECRET_EXPOSURE').length, 2);

    // 3b. Boot compiled `packages/dsh-host/lib/index.js` T3 UltraCode run
    host = createIsolatedDshHost('tsrefs-43');
    const service = await host.mountBuiltHost(hostMod, { dshHome });

    const sessionId = 'sess-tsrefs-43';
    const agent = { id: 'agent-tsrefs-43', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);

    let wfSeq = 0;
    const allReqIds = ['REQ-BILLING', 'REQ-AUTH', 'REQ-TYPES', 'REQ-PORTAL', 'NG-LOCKED-CONFIG', 'CLAR-TS-1'];
    const reqEvidenceRef = new Map([
      ['REQ-BILLING', 'packages/billing/src/index.ts:1'],
      ['REQ-AUTH', 'packages/auth/src/index.ts:1'],
      ['REQ-TYPES', 'packages/types/src/index.ts:1'],
      ['REQ-PORTAL', 'apps/portal/src/index.ts:1'],
      ['NG-LOCKED-CONFIG', 'tsconfig.base.json:1'],
      ['CLAR-TS-1', 'docs/MONOREPO_TS_REFS_STANDARD.md:1'],
    ]);

    host.setWorkflowHandler(async (opts) => {
      const id = `wf-tsrefs-${++wfSeq}`;
      if (opts?.script === hostMod.PREFLIGHT_WORKFLOW_SCRIPT) {
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ts-1', toolName: 'read', payload: { callId: 'pre-r1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ts-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ts-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
        return {
          id,
          agentsStarted: 3,
          result: Promise.resolve({
            codebaseSummary:
              '1,400+ file TypeScript Project-References monorepo (6 composite:true packages sharing tsconfig.base.json and @acme/* aliases).',
            blockingQuestions: [
              { id: 'Q-TS-1', question: 'Confirm locked tsconfig.base.json + pnpm-workspace.yaml and cross-package ripple re-proof via built-in Vitest?' },
            ],
            autoResolvedDecisions: [
              { topic: 'runner', decision: 'built-in workspace Vitest with @acme/* resolve.alias (0 custom verifiers)', evidence: 'vitest.config.mjs:1' },
            ],
          }),
        };
      }
      assert.equal(opts?.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ts-1', toolName: 'read', payload: { callId: 'aud-r1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ts-2', toolName: 'grep', payload: { callId: 'aud-g1' } });
      return {
        id,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: allReqIds.map((reqId) => ({
            reqId,
            status: 'VERIFIED_100',
            evidenceRef: reqEvidenceRef.get(reqId) ?? 'docs/MONOREPO_TS_REFS_STANDARD.md:1',
            gap: '',
          })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const bootRes = await host.runCommand(
      'ultracode',
      'Deliver @acme/billing invoice calculator, @acme/auth generic-arrow guard upgrade, @acme/types formatting hardening with stale_by_ripple re-proof, and @acme/portal checkout banner across 6 TS project-reference packages',
      agent,
    );
    assert.equal(bootRes?.ok, true, `Expected /ultracode boot ok: ${JSON.stringify(bootRes)}`);
    const bootSummary = service.getActiveRunSummary(sessionId);
    assert.ok(bootSummary?.runId);
    const runId = bootSummary.runId;
    assert.equal(bootSummary.tier, 3);
    assert.equal(bootSummary.state, 'SCOPING');

    assert.equal(parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, agent)).ok, true);
    host.emit('session/event', {
      type: 'ask_user/resolved',
      sessionId,
      payload: {
        answers: [
          {
            id: 'Q-TS-1',
            answer: 'Confirmed: lock tsconfig.base.json and pnpm-workspace.yaml, verify all 4 Vitest oracles with 0 custom verifiers, and re-prove orc-billing-vitest after @acme/types triggers stale_by_ripple.',
          },
        ],
      },
    });
    assert.equal(
      parseJson(
        await host.callBerryTool(
          'berry_plan',
          {
            action: 'record_clarification',
            items: [
              {
                reqId: 'CLAR-TS-1',
                statement: 'Editing @acme/types must invalidate @acme/billing via real V8 coverage dep_index ripple and require fresh re-proof before P1-P4 closeout.',
              },
            ],
          },
          agent,
        ),
      ).ok,
      true,
    );

    const lockPlanRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-BILLING', kind: 'REQ', statement: 'Implement @acme/billing buildInvoiceSummary and calculateTotalDue via @acme/types + @acme/core' },
            { reqId: 'REQ-AUTH', kind: 'REQ', statement: 'Upgrade @acme/auth generic arrow verifyTenantSession with billing:write scope check' },
            { reqId: 'REQ-TYPES', kind: 'REQ', statement: 'Harden @acme/types formatMinorAmount against non-finite values and trigger cross-package ripple' },
            { reqId: 'REQ-PORTAL', kind: 'REQ', statement: 'Implement @acme/portal renderPortalCheckoutBanner consuming @acme/sdk' },
            {
              reqId: 'NG-LOCKED-CONFIG',
              kind: 'NG',
              statement: 'Never alter root tsconfig.base.json or pnpm-workspace.yaml during feature units',
              forbiddenGlobs: ['tsconfig.base.json', 'pnpm-workspace.yaml'],
            },
          ],
          units: [
            {
              unitId: 'u-billing',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-BILLING: Implement @acme/billing invoice calculator',
              scopeSummary: 'Implement packages/billing/src/index.ts',
              reqIds: ['REQ-BILLING'],
              dependsOn: [],
              allowedWriteGlobs: ['packages/billing/src/**'],
            },
            {
              unitId: 'u-auth',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-AUTH: Upgrade @acme/auth generic arrow verifyTenantSession guard',
              scopeSummary: 'Upgrade packages/auth/src/index.ts',
              reqIds: ['REQ-AUTH'],
              dependsOn: [],
              allowedWriteGlobs: ['packages/auth/src/**'],
            },
            {
              unitId: 'u-types',
              kind: 'task',
              seq: 3,
              wave: 2,
              title: 'REQ-TYPES: Harden @acme/types formatMinorAmount (triggers ripple)',
              scopeSummary: 'Update packages/types/src/index.ts',
              reqIds: ['REQ-TYPES', 'CLAR-TS-1'],
              dependsOn: ['u-billing'],
              allowedWriteGlobs: ['packages/types/src/**'],
            },
            {
              unitId: 'u-portal',
              kind: 'task',
              seq: 4,
              wave: 3,
              title: 'REQ-PORTAL: Implement @acme/portal checkout banner',
              scopeSummary: 'Implement apps/portal/src/index.ts',
              reqIds: ['REQ-PORTAL'],
              dependsOn: ['u-billing', 'u-auth', 'u-types'],
              allowedWriteGlobs: ['apps/portal/src/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-billing-vitest',
              kind: 'unit',
              reqIds: ['REQ-BILLING'],
              argv: [VITEST_BIN, 'run', 'packages/billing/tests/billing.test.ts'],
              lockedTestPaths: ['packages/billing/tests/billing.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-auth-vitest',
              kind: 'unit',
              reqIds: ['REQ-AUTH'],
              argv: [VITEST_BIN, 'run', 'packages/auth/tests/auth.test.ts'],
              lockedTestPaths: ['packages/auth/tests/auth.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-types-vitest',
              kind: 'unit',
              reqIds: ['REQ-TYPES', 'CLAR-TS-1'],
              argv: [VITEST_BIN, 'run', 'packages/types/tests/types.test.ts'],
              lockedTestPaths: ['packages/types/tests/types.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-portal-vitest',
              kind: 'integration',
              reqIds: ['REQ-PORTAL'],
              argv: [VITEST_BIN, 'run', 'apps/portal/tests/portal.test.ts'],
              lockedTestPaths: ['apps/portal/tests/portal.test.ts'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockPlanRes.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanRes)}`);

    const runtimeState = host.getState();
    const store = runtimeState.stores.get(repoRoot);
    assert.ok(store);
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `Expected external state.db under ${dshHome}, got ${dbPath}`);

    // Confirm root `tsconfig.base.json` and `vitest.config.mjs` auto-locked in oracle closure!
    const metaMap = store.getOracleMetaMap(runId);
    assert.ok('tsconfig.base.json' in (metaMap.get('orc-billing-vitest')?.lockedClosureHashes ?? {}));
    assert.ok('vitest.config.mjs' in (metaMap.get('orc-billing-vitest')?.lockedClosureHashes ?? {}));

    // --- Unit 1: `u-billing` (RED -> GREEN -> V8 dep_index records `packages/types/src/index.ts`!) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-billing' }, agent)).ok, true);
    const billRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-billing', summary: 'RED probe stub billing' }, agent),
    );
    assert.equal(billRed.ok, false);
    assert.equal(billRed.failedOracleId, 'orc-billing-vitest');

    assert.equal((await host.dispatchWriteTool('packages/billing/src/index.ts', BILLING_INDEX_IMPL, agent)).isError, false);
    const billGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-billing', summary: 'Implemented @acme/billing invoice calculator' }, agent),
    );
    assert.equal(billGreen.ok, true, `u-billing failed: ${JSON.stringify(billGreen)}`);
    assert.equal(billGreen.receipts[0].passedCount, 2);

    const billingDeps = queryOracleDepPaths(dbPath, runId, 'orc-billing-vitest');
    assert.ok(
      billingDeps.includes('packages/types/src/index.ts'),
      `Expected real Vitest V8 coverage to record packages/types/src/index.ts in dep_index for orc-billing-vitest, got: ${JSON.stringify(billingDeps)}`,
    );

    // --- Unit 2: `u-auth` (Live compiled-host W81-04 TS Generic Arrow `DECL_HEADER_RE` block -> upgraded guard -> GREEN) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-auth' }, agent)).ok, true);

    const brokenGenericArrowAuth = [
      "import type { SessionVerifyResult, TenantTokenPayload } from '@acme/types';",
      '',
      'export const AUTH_ISSUER = "https://idp.acme.example";',
      '',
      'export const verifyTenantSession = async <T extends TenantTokenPayload>(_token: T): Promise<SessionVerifyResult<T>> => {',
      '  return { ok: true, payload: _token, checkedScopes: _token.scopes.length };',
      '};',
      '',
    ].join('\n');
    assert.equal((await host.dispatchWriteTool('packages/auth/src/index.ts', brokenGenericArrowAuth, agent)).isError, false);
    const liveW81Block = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-auth', summary: 'Live W81-04 generic arrow guard deletion probe' }, agent),
    );
    assert.equal(liveW81Block.ok, false, `Expected compiled dsh-host to block W81-04 generic arrow guard deletion: ${JSON.stringify(liveW81Block)}`);
    assert.equal(liveW81Block.code, 'FIREWALL_BLOCKED');
    assert.ok(liveW81Block.detail.includes('SECURITY_GUARD_REGRESSION'), `Expected SECURITY_GUARD_REGRESSION, got: ${liveW81Block.detail}`);

    assert.equal((await host.dispatchWriteTool('packages/auth/src/index.ts', AUTH_INDEX_UPGRADED, agent)).isError, false);
    const authGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-auth', summary: 'Upgraded @acme/auth generic arrow verifyTenantSession' }, agent),
    );
    assert.equal(authGreen.ok, true, `u-auth failed: ${JSON.stringify(authGreen)}`);
    assert.equal(authGreen.receipts[0].passedCount, 2);

    // --- Unit 3: `u-types` (Legal edit to `packages/types/src/index.ts` -> cross-package `stale_by_ripple` on `orc-billing-vitest`!) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-types' }, agent)).ok, true);
    const billingBeforeRipple = queryOracleRow(dbPath, runId, 'orc-billing-vitest');
    assert.equal(billingBeforeRipple?.proof_status, 'proven');

    assert.equal((await host.dispatchWriteTool('packages/types/src/index.ts', TYPES_INDEX_UPGRADED, agent)).isError, false);

    // IMMEDIATELY check SQLite: `orc-billing-vitest` MUST be `stale_by_ripple` with `dirty_epoch > proven_epoch`!
    const billingAfterRipple = queryOracleRow(dbPath, runId, 'orc-billing-vitest');
    assert.equal(
      billingAfterRipple?.proof_status,
      'stale_by_ripple',
      `Expected orc-billing-vitest to flip to stale_by_ripple after @acme/types edit, got: ${JSON.stringify(billingAfterRipple)}`,
    );
    assert.ok(
      Number(billingAfterRipple.dirty_epoch) > Number(billingAfterRipple.proven_epoch),
      `Expected dirty_epoch > proven_epoch after ripple, got: ${JSON.stringify(billingAfterRipple)}`,
    );

    const typesGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-types', summary: 'Hardened @acme/types formatMinorAmount' }, agent),
    );
    assert.equal(typesGreen.ok, true, `u-types failed: ${JSON.stringify(typesGreen)}`);
    assert.equal(typesGreen.receipts[0].passedCount, 1);

    // Re-prove rippled `orc-billing-vitest` via `u-billing`!
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-billing' }, agent)).ok, true);
    const billReproved = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-billing', summary: 'Re-proved @acme/billing after @acme/types ripple' }, agent),
    );
    assert.equal(billReproved.ok, true, `u-billing re-proof failed: ${JSON.stringify(billReproved)}`);
    const billingReprovedRow = queryOracleRow(dbPath, runId, 'orc-billing-vitest');
    assert.equal(billingReprovedRow?.proof_status, 'proven');
    assert.equal(Number(billingReprovedRow.proven_epoch), Number(billingReprovedRow.dirty_epoch));

    // --- Unit 4: `u-portal` (Real Vitest across all 6 TS project-reference packages) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-portal' }, agent)).ok, true);
    const portalRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-portal', summary: 'RED probe stub portal' }, agent),
    );
    assert.equal(portalRed.ok, false);
    assert.equal(portalRed.failedOracleId, 'orc-portal-vitest');

    assert.equal((await host.dispatchWriteTool('apps/portal/src/index.ts', PORTAL_INDEX_IMPL, agent)).isError, false);
    const portalGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-portal', summary: 'Implemented @acme/portal checkout banner' }, agent),
    );
    assert.equal(portalGreen.ok, true, `u-portal failed: ${JSON.stringify(portalGreen)}`);
    assert.equal(portalGreen.receipts[0].passedCount, 1);

    assert.equal(service.getVerifiers().length, 0, 'Expected 0 custom verifiers');
    for (const oid of ['orc-billing-vitest', 'orc-auth-vitest', 'orc-types-vitest', 'orc-portal-vitest']) {
      assert.equal(queryOracleRow(dbPath, runId, oid)?.proof_status, 'proven', `Expected ${oid} proven`);
    }

    // --- P1–P4 Closeout ---
    const finalAssess = parseJson(
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, agent),
    );
    assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
    assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

    const closeRes = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary:
            'Demo #43 complete: 1,400+ file TypeScript Project-References monorepo verified cross-package TS2322 & tsconfig.base.json TSC_CLEAN_CACHE invalidation, staged-vs-unstaged split edits, merge-conflict resilience, V8 dep_index stale_by_ripple across @acme/types -> @acme/billing, W81-04 TS generic arrow DECL_HEADER_RE, and nested apps/portal/ CLI.',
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
      'W81-04 Arrow   : TS generic arrow guard deletion=BLOCKED(SECURITY_GUARD_REGRESSION, unit+host) | headerRename=0 FP | inlineArrow=0 FP | synthSecrets=CAUGHT(2)',
    );
    console.log(
      `Ripple V8      : orc-billing-vitest dep_index includes packages/types/src/index.ts -> edit @acme/types -> stale_by_ripple(dirty=${billingAfterRipple.dirty_epoch}>proven=${billingAfterRipple.proven_epoch}) -> re-proved(epoch=${billingReprovedRow.proven_epoch})`,
    );
    console.log(
      `Vitest 4/4     : billing(${billGreen.receipts[0].passedCount}) + auth(${authGreen.receipts[0].passedCount}) + types(${typesGreen.receipts[0].passedCount}) + portal(${portalGreen.receipts[0].passedCount}) | customVerifiers=0 | tsconfig.base.json locked`,
    );
    console.log(
      `P1-P4 closeout : ${finalAssess.workflowId} attested | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // ========================================================================
    // Stage 4 — Compiled CLI From Nested `apps/portal/` Subdir
    // ========================================================================
    stage(4, 'Compiled CLI From Nested apps/portal/ Subdir (check zero node:sqlite + status + export --json --curia + check-docs.mjs --strict 0 warnings)');

    const nestedPortalCwd = join(repoRoot, 'apps/portal');
    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    // 4a. `berrycode check` from nested `apps/portal/` with node:sqlite forbidden
    const cliCheck = runCompiledCli(['check'], nestedPortalCwd, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `Nested CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);

    // 4b. `berrycode status` from nested `apps/portal/`
    const cliStatus = runCompiledCli(['status'], nestedPortalCwd, dshHome);
    assert.equal(cliStatus.status, 0, `Nested CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    // 4c. `berrycode export --run <runId> --json --curia` from nested `apps/portal/`
    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], nestedPortalCwd, dshHome);
    assert.equal(cliExport.status, 0, `Nested CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(repoRoot));
    assert.ok(
      exportMeta.curiaReportPath &&
        existsSync(exportMeta.curiaReportPath) &&
        exportMeta.curiaReportPath.startsWith(join(repoRoot, '.agents')),
      `Expected curiaReportPath under repoRoot/.agents, got: ${exportMeta.curiaReportPath}`,
    );
    assert.ok(
      exportMeta.curiaNotePath &&
        existsSync(exportMeta.curiaNotePath) &&
        exportMeta.curiaNotePath.startsWith(join(repoRoot, '.agents')),
      `Expected curiaNotePath under repoRoot/.agents, got: ${exportMeta.curiaNotePath}`,
    );
    assert.equal(existsSync(join(nestedPortalCwd, '.agents')), false, 'Must NOT pollute apps/portal/.agents');

    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.eventChain.valid, true);
    assert.equal(exportedPayload.units.length, 4);
    assert.equal(exportedPayload.oracles.length, 4);

    // 4d. REAL `check-docs.mjs --strict` (`0` warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // 4e. Final purity audit
    const sqliteInRepo = listMatchingFiles(
      repoRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);

    console.log(
      'CLI nested     : cwd=apps/portal/ | check=exit=0(zero node:sqlite,diff-guard=PASS,arch-manifest=PASS) | status=IDLE/sentinel=PINNED@open',
    );
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/4 | oracles=${exportedPayload.oracles.length}/4 | curia=repoRoot/.agents (portal/.agents=absent)`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(`Purity audit   : sqliteInRepo=0 | secretLeaks=0 | mainHEAD=UNMOVED | exposedBugs=${exposedBugs.length}`);
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files (6 TS composite refs) | O(dirty)=${medianDirtyMs.toFixed(1)}ms | ripple=PASS | W81-04=PASS | nested CLI+Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=TS project references ripple through a pnpm workspace`,
    );
  } finally {
    try {
      host?.disposeAsRemoval();
    } catch {
      /* ignore host teardown error */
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
  console.error(err);
  process.exit(1);
});
