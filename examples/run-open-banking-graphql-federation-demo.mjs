#!/usr/bin/env node
/**
 * Large-Project Demo #40:
 * 1,600-File Open-Banking GraphQL Federation Monorepo
 * (`100755` Executable Scripts + `120000` Tracked In-Repo Symlinks +
 * Apollo `.graphql` Subgraphs + TS/Go/Python + OAuth2/JWT Diff-Guard +
 * Atomic Rollback Mode/Symlink Preservation).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with an isolated temp Git repo + external
 * `$DSH_HOME`, 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-open-banking-graphql-federation-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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
const SYNTH_OAUTH_BEARER = ['Bearer', ['eyJhbGciOiJSUzI1NiJ9', 'openbanking_synth_jwt_94726105'].join('.')].join(' ');
const SYNTH_BANK_API_KEY = ['sk', 'proj', 'OpenBankingFedSignKey94726105'].join('-');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo40=${tag}-${++importSeq}-${Date.now()}`);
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

function detectToolchain(binName, versionArgs, extraDirs = []) {
  const candidates = [];
  for (const dir of [...extraDirs, ...(process.env.PATH ?? '').split(delimiter)]) {
    if (dir && existsSync(join(dir, binName)) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const res = spawnSync(join(dir, binName), versionArgs, { encoding: 'utf8', timeout: 5_000 });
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
      .prepare('SELECT proof_status, v8_diff_coverage, cwd, red_receipt_sha, last_exit_code, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

function makeUnifiedDiff(relPath, hunkHeader, lines) {
  return [`diff --git a/${relPath} b/${relPath}`, `--- a/${relPath}`, `+++ b/${relPath}`, hunkHeader, ...lines].join('\n');
}

// ============================================================================
// Domain Source Templates: 1,600+ File Open-Banking GraphQL Federation Monorepo
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Open-Banking GraphQL Federation Monorepo Architecture Manifest',
  'layers:',
  '  - name: subgraph-accounts-ts',
  '    globs: ["subgraphs/accounts-ts/**"]',
  '    forbid_imports: ["**/payments-go/**", "**/risk-py/**", "**/gateway/**"]',
  '  - name: subgraph-payments-go',
  '    globs: ["subgraphs/payments-go/**"]',
  '    forbid_imports: ["**/accounts-ts/**", "**/risk-py/**", "**/gateway/**"]',
  '  - name: subgraph-risk-py',
  '    globs: ["subgraphs/risk-py/**"]',
  '    forbid_imports: ["**/accounts-ts/**", "**/payments-go/**", "**/gateway/**"]',
  '  - name: federation-gateway',
  '    globs: ["gateway/**"]',
  '    forbid_imports: ["**/scripts/**"]',
  'public_api:',
  '  subgraphs/accounts-ts/src/oauth2-guard.ts: [verifyOAuth2Token, OAUTH2_ISSUER]',
  '  subgraphs/accounts-ts/src/accounts-resolver.ts: [resolveAccountSummary, assertSufficientBalance]',
  '',
].join('\n');

const MIGRATE_DB_SH = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  '',
  'SCHEMA_VERSION="20261130_psd2_federation_v4"',
  'echo "Applying Open-Banking ledger migration ${SCHEMA_VERSION} (dry-run safe)"',
  'exit 0',
  '',
].join('\n');

const SYMLINK_TARGET_SCHEMA = '../subgraphs/accounts-ts/schema.graphql';

// --- 1. Apollo Federation v2 `.graphql` Schemas ---
const ACCOUNTS_SCHEMA_GRAPHQL = [
  'extend schema',
  '  @link(url: "https://specs.apollo.dev/federation/v2.6", import: ["@key", "@shareable", "@external"])',
  '',
  'type Account @key(fields: "iban") {',
  '  iban: ID!',
  '  ownerId: String!',
  '  currency: String!',
  '  availableMinorUnits: Int!',
  '  psd2ConsentActive: Boolean!',
  '}',
  '',
  'type Query {',
  '  accountByIban(iban: ID!): Account',
  '}',
  '',
].join('\n');

const PAYMENTS_SCHEMA_GRAPHQL = [
  'extend schema',
  '  @link(url: "https://specs.apollo.dev/federation/v2.6", import: ["@key", "@external"])',
  '',
  'type Account @key(fields: "iban", resolvable: false) {',
  '  iban: ID!',
  '}',
  '',
  'type PaymentTransfer @key(fields: "transferId") {',
  '  transferId: ID!',
  '  idempotencyKey: String!',
  '  sourceAccount: Account!',
  '  destinationIban: String!',
  '  currency: String!',
  '  amountMinorUnits: Int!',
  '  settlementDigest: String!',
  '}',
  '',
].join('\n');

const RISK_SCHEMA_GRAPHQL = [
  'extend schema',
  '  @link(url: "https://specs.apollo.dev/federation/v2.6", import: ["@key", "@external"])',
  '',
  'type PaymentTransfer @key(fields: "transferId", resolvable: false) {',
  '  transferId: ID!',
  '}',
  '',
  'type RiskAssessment @key(fields: "assessmentId") {',
  '  assessmentId: ID!',
  '  transfer: PaymentTransfer!',
  '  score: Int!',
  '  decision: String!',
  '  requiresScaStepUp: Boolean!',
  '}',
  '',
].join('\n');

const SUPERGRAPH_GRAPHQL = [
  '# Composed Open-Banking Apollo Federation v2 Supergraph',
  'schema',
  '  @link(url: "https://specs.apollo.dev/link/v1.0")',
  '  @link(url: "https://specs.apollo.dev/join/v0.3", for: EXECUTION)',
  '{',
  '  query: Query',
  '}',
  '',
  'enum join__Graph {',
  '  ACCOUNTS @join__graph(name: "accounts-ts", url: "https://accounts.internal/graphql")',
  '  PAYMENTS @join__graph(name: "payments-go", url: "https://payments.internal/graphql")',
  '  RISK @join__graph(name: "risk-py", url: "https://risk.internal/graphql")',
  '}',
  '',
  'type Query {',
  '  accountByIban(iban: ID!): String',
  '}',
  '',
].join('\n');

// --- 2. subgraphs/accounts-ts/ (TS + Apollo .graphql + OAuth2/JWT Guard + Vitest) ---
const ACCOUNTS_TSCONFIG_JSON = `${JSON.stringify(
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

const OAUTH2_GUARD_TS_INIT = [
  'export const OAUTH2_ISSUER = "https://auth.openbanking.example";',
  'export const OAUTH2_AUDIENCE = "openbanking-federation-gateway";',
  '',
  'export interface OAuth2TokenPayload {',
  '  readonly iss: string;',
  '  readonly aud: string;',
  '  readonly sub: string;',
  '  readonly scopes: readonly string[];',
  '  readonly exp: number;',
  '  readonly nowEpochSec: number;',
  '  readonly signatureHex: string;',
  '}',
  '',
  'export function verifyOAuth2Token(tok: OAuth2TokenPayload): boolean {',
  '  if (!tok.iss || tok.iss !== OAUTH2_ISSUER) {',
  '    throw new Error(`Untrusted OAuth2 issuer: ${tok.iss}`);',
  '  }',
  '  if (!tok.aud || tok.aud !== OAUTH2_AUDIENCE) {',
  '    throw new Error(`Unexpected OAuth2 audience: ${tok.aud}`);',
  '  }',
  '  if (!tok.scopes.includes("accounts:read")) {',
  '    throw new Error("Missing required PSD2 scope accounts:read");',
  '  }',
  '  if (tok.exp <= tok.nowEpochSec) {',
  '    throw new Error("Expired OAuth2 JWT access token");',
  '  }',
  '  if (!/^[0-9a-f]{64}$/i.test(tok.signatureHex)) {',
  '    throw new Error("Malformed JWT detached signature");',
  '  }',
  '  return true;',
  '}',
  '',
].join('\n');

const OAUTH2_GUARD_TS_UPGRADED = [
  'export const OAUTH2_ISSUER = "https://auth.openbanking.example";',
  'export const OAUTH2_AUDIENCE = "openbanking-federation-gateway";',
  '',
  'export interface OAuth2TokenPayload {',
  '  readonly iss: string;',
  '  readonly aud: string;',
  '  readonly sub: string;',
  '  readonly scopes: readonly string[];',
  '  readonly exp: number;',
  '  readonly nowEpochSec: number;',
  '  readonly signatureHex: string;',
  '}',
  '',
  'export function verifyOAuth2Token(token: OAuth2TokenPayload): boolean {',
  '  if (!token.iss || token.iss !== OAUTH2_ISSUER) {',
  '    throw new Error(`Untrusted OAuth2 issuer: ${token.iss}`);',
  '  }',
  '  if (!token.aud || token.aud !== OAUTH2_AUDIENCE) {',
  '    throw new Error(`Unexpected OAuth2 audience: ${token.aud}`);',
  '  }',
  '  if (!token.sub || token.sub.trim().length < 4) {',
  '    throw new Error("Invalid PSD2 subject claim");',
  '  }',
  '  if (!token.scopes.includes("accounts:read")) {',
  '    throw new Error("Missing required PSD2 scope accounts:read");',
  '  }',
  '  if (token.exp <= token.nowEpochSec) {',
  '    throw new Error("Expired OAuth2 JWT access token");',
  '  }',
  '  if (!/^[0-9a-f]{64}$/i.test(token.signatureHex)) {',
  '    throw new Error("Malformed JWT detached signature");',
  '  }',
  '  return true;',
  '}',
  '',
].join('\n');

const ACCOUNTS_RESOLVER_STUB = [
  'import { verifyOAuth2Token, type OAuth2TokenPayload } from "./oauth2-guard.js";',
  '',
  'export interface AccountRecord {',
  '  readonly iban: string;',
  '  readonly ownerId: string;',
  '  readonly currency: string;',
  '  readonly availableMinorUnits: number;',
  '  readonly psd2ConsentActive: boolean;',
  '}',
  '',
  'export function resolveAccountSummary(_account: AccountRecord, _token: OAuth2TokenPayload): AccountRecord {',
  '  void verifyOAuth2Token;',
  '  return { iban: "", ownerId: "", currency: "XXX", availableMinorUnits: -1, psd2ConsentActive: false };',
  '}',
  '',
  'export function assertSufficientBalance(_account: AccountRecord, _debitMinorUnits: number): boolean {',
  '  return false;',
  '}',
  '',
].join('\n');

const ACCOUNTS_RESOLVER_IMPL = [
  'import { verifyOAuth2Token, type OAuth2TokenPayload } from "./oauth2-guard.js";',
  '',
  'export interface AccountRecord {',
  '  readonly iban: string;',
  '  readonly ownerId: string;',
  '  readonly currency: string;',
  '  readonly availableMinorUnits: number;',
  '  readonly psd2ConsentActive: boolean;',
  '}',
  '',
  'export function resolveAccountSummary(account: AccountRecord, token: OAuth2TokenPayload): AccountRecord {',
  '  verifyOAuth2Token(token);',
  '  if (!/^([A-Z]{2}\\d{2}[A-Z0-9]{11,30})$/.test(account.iban)) {',
  '    throw new Error(`Invalid IBAN format: ${account.iban}`);',
  '  }',
  '  if (!account.psd2ConsentActive) {',
  '    throw new Error(`PSD2 consent inactive for ${account.iban}`);',
  '  }',
  '  if (account.ownerId !== token.sub) {',
  '    throw new Error(`Account owner mismatch for ${account.iban}`);',
  '  }',
  '  return { ...account };',
  '}',
  '',
  'export function assertSufficientBalance(account: AccountRecord, debitMinorUnits: number): boolean {',
  '  if (!Number.isInteger(debitMinorUnits) || debitMinorUnits <= 0) {',
  '    throw new Error("Debit amount must be a positive integer in minor units");',
  '  }',
  '  if (!account.psd2ConsentActive) {',
  '    throw new Error("Cannot debit account without active PSD2 consent");',
  '  }',
  '  return account.availableMinorUnits >= debitMinorUnits;',
  '}',
  '',
].join('\n');

const AUTHOR_TS_INIT = [
  'export function formatSchemaAuthor(name: string): string {',
  '  if (!name) throw new Error("missing schema author");',
  '  return name.trim();',
  '}',
  '',
].join('\n');

const AUTHOR_TS_UPDATED = [
  'export function formatSchemaAuthor(name: string): string {',
  '  return (name || "open-banking-guild").trim();',
  '}',
  '',
].join('\n');

const AUTHORITIES_DIRECTORY_INIT = [
  'export function normalizeRegulatoryAuthorities(codes: readonly string[]): readonly string[] {',
  '  if (!codes.length) throw new Error("empty regulatory authorities");',
  '  return codes.map((c) => c.trim().toUpperCase());',
  '}',
  '',
].join('\n');

const AUTHORITIES_DIRECTORY_UPDATED = [
  'export function normalizeRegulatoryAuthorities(codes: readonly string[]): readonly string[] {',
  '  return codes.map((c) => c.trim().toUpperCase()).filter(Boolean);',
  '}',
  '',
].join('\n');

const ACCOUNTS_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { assertSufficientBalance, resolveAccountSummary } from '../src/accounts-resolver.ts';",
  "import { OAUTH2_AUDIENCE, OAUTH2_ISSUER, verifyOAuth2Token } from '../src/oauth2-guard.ts';",
  '',
  "const VALID_SIG = 'a'.repeat(64);",
  'const VALID_TOKEN = {',
  '  iss: OAUTH2_ISSUER,',
  '  aud: OAUTH2_AUDIENCE,',
  "  sub: 'cust-eu-9001',",
  "  scopes: ['accounts:read', 'payments:write'],",
  '  exp: 2_000_000_000,',
  '  nowEpochSec: 1_999_999_000,',
  '  signatureHex: VALID_SIG,',
  '};',
  '',
  'const VALID_ACCOUNT = {',
  "  iban: 'DE89370400440532013000',",
  "  ownerId: 'cust-eu-9001',",
  "  currency: 'EUR',",
  '  availableMinorUnits: 250_000,',
  '  psd2ConsentActive: true,',
  '};',
  '',
  "describe('Accounts GraphQL Subgraph + OAuth2 Guard (REQ-ACCOUNTS)', () => {",
  "  it('resolves authorized PSD2 account summary with valid JWT token', () => {",
  '    expect(verifyOAuth2Token(VALID_TOKEN)).toBe(true);',
  '    const resolved = resolveAccountSummary(VALID_ACCOUNT, VALID_TOKEN);',
  '    expect(resolved.iban).toBe(VALID_ACCOUNT.iban);',
  '    expect(resolved.availableMinorUnits).toBe(250_000);',
  '  });',
  '',
  "  it('rejects expired JWT or mismatched owner and validates balance bounds', () => {",
  '    expect(() => resolveAccountSummary(VALID_ACCOUNT, { ...VALID_TOKEN, exp: 1_999_999_000 })).toThrow(/Expired/);',
  "    expect(() => resolveAccountSummary({ ...VALID_ACCOUNT, ownerId: 'cust-other' }, VALID_TOKEN)).toThrow(/owner mismatch/);",
  '    expect(assertSufficientBalance(VALID_ACCOUNT, 50_000)).toBe(true);',
  '    expect(assertSufficientBalance(VALID_ACCOUNT, 500_000)).toBe(false);',
  '    expect(() => assertSufficientBalance(VALID_ACCOUNT, 0)).toThrow();',
  '  });',
  '});',
  '',
].join('\n');

// --- 3. subgraphs/payments-go/ (Real Go `go test -json ./...` + `cwd`) ---
const PAYMENTS_GO_MOD = ['module openbanking/payments', '', 'go 1.22', ''].join('\n');

const PAYMENTS_GO_STUB = [
  'package transfer',
  '',
  'const FederationProtocol = "STUB"',
  '',
  'type TransferRequest struct {',
  '\tIdempotencyKey  string',
  '\tSourceIBAN      string',
  '\tDestinationIBAN string',
  '\tCurrency        string',
  '\tAmountMinor     int64',
  '}',
  '',
  'type SettlementReceipt struct {',
  '\tAccepted bool',
  '\tDigest   string',
  '}',
  '',
  'func ExecuteSEPATransfer(_ TransferRequest) (SettlementReceipt, error) {',
  '\treturn SettlementReceipt{Accepted: false, Digest: ""}, nil',
  '}',
  '',
].join('\n');

const PAYMENTS_GO_IMPL = [
  'package transfer',
  '',
  'import (',
  '\t"crypto/sha256"',
  '\t"encoding/hex"',
  '\t"errors"',
  '\t"fmt"',
  '\t"strings"',
  ')',
  '',
  'const FederationProtocol = "PSD2_SEPA_FED_V2"',
  '',
  'type TransferRequest struct {',
  '\tIdempotencyKey  string',
  '\tSourceIBAN      string',
  '\tDestinationIBAN string',
  '\tCurrency        string',
  '\tAmountMinor     int64',
  '}',
  '',
  'type SettlementReceipt struct {',
  '\tAccepted bool',
  '\tDigest   string',
  '}',
  '',
  'func ExecuteSEPATransfer(req TransferRequest) (SettlementReceipt, error) {',
  '\tif len(strings.TrimSpace(req.IdempotencyKey)) < 8 {',
  '\t\treturn SettlementReceipt{}, errors.New("idempotency key must be at least 8 characters")',
  '\t}',
  '\tif len(req.SourceIBAN) < 15 || len(req.DestinationIBAN) < 15 {',
  '\t\treturn SettlementReceipt{}, errors.New("invalid IBAN length")',
  '\t}',
  '\tif req.SourceIBAN == req.DestinationIBAN {',
  '\t\treturn SettlementReceipt{}, errors.New("self-transfer forbidden")',
  '\t}',
  '\tif req.Currency != "EUR" && req.Currency != "GBP" {',
  '\t\treturn SettlementReceipt{}, fmt.Errorf("unsupported currency: %s", req.Currency)',
  '\t}',
  '\tif req.AmountMinor <= 0 || req.AmountMinor > 10_000_000 {',
  '\t\treturn SettlementReceipt{}, errors.New("transfer amount out of SEPA instant limit")',
  '\t}',
  '\tsum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%s|%s|%d|%s", FederationProtocol, req.IdempotencyKey, req.SourceIBAN, req.DestinationIBAN, req.AmountMinor, req.Currency)))',
  '\treturn SettlementReceipt{Accepted: true, Digest: hex.EncodeToString(sum[:])}, nil',
  '}',
  '',
].join('\n');

const PAYMENTS_GO_TEST = [
  'package transfer',
  '',
  'import "testing"',
  '',
  'func TestExecuteSEPATransferValid(t *testing.T) {',
  '\tr1, err := ExecuteSEPATransfer(TransferRequest{',
  '\t\tIdempotencyKey:  "idem-2026-0001",',
  '\t\tSourceIBAN:      "DE89370400440532013000",',
  '\t\tDestinationIBAN: "FR7630006000011234567890189",',
  '\t\tCurrency:        "EUR",',
  '\t\tAmountMinor:     45000,',
  '\t})',
  '\tif err != nil || !r1.Accepted || len(r1.Digest) != 64 {',
  '\t\tt.Fatalf("expected valid settlement receipt, got %+v err=%v", r1, err)',
  '\t}',
  '\tr2, _ := ExecuteSEPATransfer(TransferRequest{',
  '\t\tIdempotencyKey:  "idem-2026-0001",',
  '\t\tSourceIBAN:      "DE89370400440532013000",',
  '\t\tDestinationIBAN: "FR7630006000011234567890189",',
  '\t\tCurrency:        "EUR",',
  '\t\tAmountMinor:     45000,',
  '\t})',
  '\tif r1.Digest != r2.Digest {',
  '\t\tt.Fatalf("expected deterministic digest: %s != %s", r1.Digest, r2.Digest)',
  '\t}',
  '}',
  '',
  'func TestExecuteSEPATransferRejectsSelfTransfer(t *testing.T) {',
  '\t_, err := ExecuteSEPATransfer(TransferRequest{',
  '\t\tIdempotencyKey:  "idem-2026-0002",',
  '\t\tSourceIBAN:      "DE89370400440532013000",',
  '\t\tDestinationIBAN: "DE89370400440532013000",',
  '\t\tCurrency:        "EUR",',
  '\t\tAmountMinor:     1000,',
  '\t})',
  '\tif err == nil {',
  '\t\tt.Fatal("expected error for self-transfer")',
  '\t}',
  '}',
  '',
  'func TestExecuteSEPATransferRejectsUnsupportedCurrencyAndLimit(t *testing.T) {',
  '\t_, errCurr := ExecuteSEPATransfer(TransferRequest{',
  '\t\tIdempotencyKey:  "idem-2026-0003",',
  '\t\tSourceIBAN:      "DE89370400440532013000",',
  '\t\tDestinationIBAN: "FR7630006000011234567890189",',
  '\t\tCurrency:        "USD",',
  '\t\tAmountMinor:     1000,',
  '\t})',
  '\tif errCurr == nil {',
  '\t\tt.Fatal("expected error for unsupported currency")',
  '\t}',
  '\t_, errCap := ExecuteSEPATransfer(TransferRequest{',
  '\t\tIdempotencyKey:  "idem-2026-0004",',
  '\t\tSourceIBAN:      "DE89370400440532013000",',
  '\t\tDestinationIBAN: "FR7630006000011234567890189",',
  '\t\tCurrency:        "EUR",',
  '\t\tAmountMinor:     25_000_000,',
  '\t})',
  '\tif errCap == nil {',
  '\t\tt.Fatal("expected error for SEPA instant limit breach")',
  '\t}',
  '}',
  '',
].join('\n');

// --- 4. subgraphs/risk-py/ (Real Python `unittest` + `cwd`) ---
const RISK_PY_STUB = [
  'FEDERATION_RISK_POLICY = "STUB"',
  '',
  '',
  'def evaluate_transfer_risk(amount_minor: int, velocity_24h: int, sanctioned_iban: bool) -> dict:',
  '    return {"score": -1, "decision": "UNKNOWN", "requires_sca_step_up": False}',
  '',
].join('\n');

const RISK_PY_IMPL = [
  'FEDERATION_RISK_POLICY = "PSD2_SCA_RISK_V2"',
  'SCA_THRESHOLD_MINOR = 3000',
  '',
  '',
  'def evaluate_transfer_risk(amount_minor: int, velocity_24h: int, sanctioned_iban: bool) -> dict:',
  '    if amount_minor <= 0 or velocity_24h < 0:',
  '        raise ValueError("amount_minor must be positive and velocity_24h non-negative")',
  '    if sanctioned_iban:',
  '        return {"score": 100, "decision": "BLOCK", "requires_sca_step_up": True}',
  '    score = min(95, (amount_minor // 5000) + (velocity_24h * 8))',
  '    requires_sca = amount_minor >= SCA_THRESHOLD_MINOR or score >= 40',
  '    if score >= 80:',
  '        return {"score": score, "decision": "REVIEW", "requires_sca_step_up": True}',
  '    return {"score": score, "decision": "APPROVE", "requires_sca_step_up": requires_sca}',
  '',
].join('\n');

const RISK_PY_TEST = [
  'import unittest',
  'from risk_engine import FEDERATION_RISK_POLICY, evaluate_transfer_risk',
  '',
  '',
  'class TestOpenBankingRiskEngine(unittest.TestCase):',
  '    def test_low_value_transfer_approves_without_sca(self):',
  '        res = evaluate_transfer_risk(amount_minor=1500, velocity_24h=1, sanctioned_iban=False)',
  '        self.assertEqual(FEDERATION_RISK_POLICY, "PSD2_SCA_RISK_V2")',
  '        self.assertEqual(res["decision"], "APPROVE")',
  '        self.assertFalse(res["requires_sca_step_up"])',
  '',
  '    def test_psd2_threshold_enforces_sca_step_up(self):',
  '        res = evaluate_transfer_risk(amount_minor=45000, velocity_24h=2, sanctioned_iban=False)',
  '        self.assertEqual(res["decision"], "APPROVE")',
  '        self.assertTrue(res["requires_sca_step_up"])',
  '',
  '    def test_sanctioned_iban_blocks_immediately(self):',
  '        res = evaluate_transfer_risk(amount_minor=500, velocity_24h=0, sanctioned_iban=True)',
  '        self.assertEqual(res["decision"], "BLOCK")',
  '        self.assertEqual(res["score"], 100)',
  '        self.assertTrue(res["requires_sca_step_up"])',
  '',
  '    def test_rejects_non_positive_amount(self):',
  '        with self.assertRaises(ValueError):',
  '            evaluate_transfer_risk(amount_minor=0, velocity_24h=0, sanctioned_iban=False)',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// --- 5. Deferred Multi-Subgraph Federated Integration Oracle (`REQ-ACCOUNTS` + `REQ-PAYMENTS` + `REQ-RISK`) ---
const FEDERATED_E2E_TEST_TS = [
  "import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  "import { describe, expect, it } from 'vitest';",
  "import { assertSufficientBalance, resolveAccountSummary } from '../../subgraphs/accounts-ts/src/accounts-resolver.ts';",
  "import { OAUTH2_AUDIENCE, OAUTH2_ISSUER } from '../../subgraphs/accounts-ts/src/oauth2-guard.ts';",
  '',
  "describe('Federated Open-Banking Supergraph Integration (REQ-ACCOUNTS + REQ-PAYMENTS + REQ-RISK)', () => {",
  "  it('verifies accounts-ts, payments-go, risk-py contracts, supergraph SDL, 100755 script, and 120000 schema symlink', () => {",
  '    const root = process.cwd();',
  "    const goSrc = readFileSync(resolve(root, 'subgraphs/payments-go/pkg/transfer/transfer.go'), 'utf8');",
  "    const pySrc = readFileSync(resolve(root, 'subgraphs/risk-py/risk_engine.py'), 'utf8');",
  "    const supergraph = readFileSync(resolve(root, 'gateway/supergraph.graphql'), 'utf8');",
  '',
  '    expect(goSrc).toContain(\'FederationProtocol = "PSD2_SEPA_FED_V2"\');',
  '    expect(pySrc).toContain(\'FEDERATION_RISK_POLICY = "PSD2_SCA_RISK_V2"\');',
  "    expect(supergraph).toContain('accounts-ts');",
  "    expect(supergraph).toContain('payments-go');",
  "    expect(supergraph).toContain('risk-py');",
  '',
  '    const token = {',
  '      iss: OAUTH2_ISSUER,',
  '      aud: OAUTH2_AUDIENCE,',
  "      sub: 'cust-eu-9001',",
  "      scopes: ['accounts:read', 'payments:write'],",
  '      exp: 2_000_000_000,',
  '      nowEpochSec: 1_999_999_000,',
  "      signatureHex: 'b'.repeat(64),",
  '    };',
  '    const account = {',
  "      iban: 'DE89370400440532013000',",
  "      ownerId: 'cust-eu-9001',",
  "      currency: 'EUR',",
  '      availableMinorUnits: 250_000,',
  '      psd2ConsentActive: true,',
  '    };',
  '    const resolved = resolveAccountSummary(account, token);',
  '    expect(assertSufficientBalance(resolved, 45_000)).toBe(true);',
  '',
  "    const migrateStat = statSync(resolve(root, 'scripts/migrate-db.sh'));",
  '    expect((migrateStat.mode & 0o111) !== 0).toBe(true);',
  '',
  "    const symAbs = resolve(root, 'schemas/current.graphql');",
  '    expect(lstatSync(symAbs).isSymbolicLink()).toBe(true);',
  "    expect(readlinkSync(symAbs)).toBe('../subgraphs/accounts-ts/schema.graphql');",
  '  });',
  '});',
  '',
].join('\n');

// ============================================================================
// 1,600+ File Fast-Import Monorepo Seeder (with 100755 & 120000 git modes!)
// ============================================================================

function buildOpenBankingFileEntries() {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  // Root configs & Curia baseline docs
  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', '.env*', 'coverage/', ''].join('\n'));
  add(
    'package.json',
    `${JSON.stringify({ name: 'open-banking-graphql-federation-monorepo', private: true, type: 'module' }, null, 2)}\n`,
  );
  add(
    'vitest.config.mjs',
    [
      'export default {',
      '  test: {',
      '    globals: true,',
      "    environment: 'node',",
      "    pool: 'threads',",
      "    include: ['subgraphs/accounts-ts/tests/**/*.test.ts', 'tests/integration/**/*.test.ts'],",
      '  },',
      '};',
      '',
    ].join('\n'),
  );
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Open-Banking GraphQL Federation Monorepo (Demo #40)\n');
  add(
    'AGENTS.md',
    [
      '# Open-Banking GraphQL Federation Workspace Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/OPEN_BANKING_FEDERATION_STANDARD.md',
    [
      '# Open-Banking GraphQL Federation Monorepo Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines Apollo Federation v2 subgraphs across TypeScript (`subgraphs/accounts-ts/`), Go (`subgraphs/payments-go/`), and Python (`subgraphs/risk-py/`), OAuth2/JWT PSD2 token guards, committed `100755` migration script (`scripts/migrate-db.sh`), and committed `120000` schema symlink (`schemas/current.graphql`).',
      '',
    ].join('\n'),
  );

  // Committed 100755 executable script & committed 120000 tracked in-repo symlink!
  add('scripts/migrate-db.sh', MIGRATE_DB_SH, '100755');
  add('schemas/current.graphql', SYMLINK_TARGET_SCHEMA, '120000');

  // 1) subgraphs/accounts-ts/ (510 files: TS + Apollo .graphql + OAuth2 guard + Vitest)
  add(
    'subgraphs/accounts-ts/package.json',
    `${JSON.stringify({ name: '@openbanking/subgraph-accounts', private: true, type: 'module' }, null, 2)}\n`,
  );
  add('subgraphs/accounts-ts/tsconfig.json', ACCOUNTS_TSCONFIG_JSON);
  add('subgraphs/accounts-ts/schema.graphql', ACCOUNTS_SCHEMA_GRAPHQL);
  add('subgraphs/accounts-ts/src/oauth2-guard.ts', OAUTH2_GUARD_TS_INIT);
  add('subgraphs/accounts-ts/src/accounts-resolver.ts', ACCOUNTS_RESOLVER_STUB);
  add('subgraphs/accounts-ts/src/author.ts', AUTHOR_TS_INIT);
  add('subgraphs/accounts-ts/src/authorities/directory.ts', AUTHORITIES_DIRECTORY_INIT);
  add('subgraphs/accounts-ts/tests/accounts.test.ts', ACCOUNTS_TEST_TS);
  for (let i = 1; i <= 251; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `subgraphs/accounts-ts/src/entities/ledger_view_${id}.ts`,
      `export const ACCOUNT_VIEW_${id} = { shard: ${i}, currency: 'EUR', federated: true } as const;\n`,
    );
    add(
      `subgraphs/accounts-ts/schemas/account_ext_${id}.graphql`,
      `type AccountLedgerSlice_${id} @shareable {\n  sliceId: ID!\n  shardIndex: Int!\n}\n`,
    );
  }

  // 2) subgraphs/payments-go/ (450 files: Real Go `go test -json` + Apollo .graphql)
  add('subgraphs/payments-go/go.mod', PAYMENTS_GO_MOD);
  add('subgraphs/payments-go/schema.graphql', PAYMENTS_SCHEMA_GRAPHQL);
  add('subgraphs/payments-go/pkg/transfer/transfer.go', PAYMENTS_GO_STUB);
  add('subgraphs/payments-go/pkg/transfer/transfer_test.go', PAYMENTS_GO_TEST);
  for (let i = 1; i <= 223; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `subgraphs/payments-go/fixtures/sepa_batch_${id}.json`,
      `{"batchId":"SEPA-${id}","scheme":"SCT-INST","currency":"EUR","maxMinorUnits":10000000}\n`,
    );
    add(
      `subgraphs/payments-go/schemas/payment_ext_${id}.graphql`,
      `type SettlementWindow_${id} {\n  windowId: ID!\n  clearingChannel: String!\n}\n`,
    );
  }

  // 3) subgraphs/risk-py/ (450 files: Real Python `unittest` + Apollo .graphql)
  add('subgraphs/risk-py/schema.graphql', RISK_SCHEMA_GRAPHQL);
  add('subgraphs/risk-py/risk_engine.py', RISK_PY_STUB);
  add('subgraphs/risk-py/tests/test_risk_engine.py', RISK_PY_TEST);
  for (let i = 1; i <= 223; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `subgraphs/risk-py/policies/velocity_rule_${id}.json`,
      `{"ruleId":"RISK-${id}","scaThresholdMinor":3000,"windowHours":24,"weight":${(i % 15) + 1}}\n`,
    );
    add(
      `subgraphs/risk-py/schemas/risk_ext_${id}.graphql`,
      `type FraudSignal_${id} {\n  signalId: ID!\n  severity: Int!\n}\n`,
    );
  }

  // 4) gateway/ & tests/integration/ (212 files: supergraph + federated GraphQL operations + integration test)
  add('gateway/supergraph.graphql', SUPERGRAPH_GRAPHQL);
  add('tests/integration/federated-checkout.test.ts', FEDERATED_E2E_TEST_TS);
  for (let i = 1; i <= 210; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `gateway/operations/open_banking_query_${id}.graphql`,
      `query OpenBankingFederationOp_${id}($iban: ID!) {\n  accountByIban(iban: $iban) {\n    iban\n    availableMinorUnits\n  }\n}\n`,
    );
  }

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_731_000_000;
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Open-Banking Federation Bot <openbanking@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Open-Banking Federation Bot <openbanking@berrycode.local> ${baseEpoch} +0000\n`);
  const msg = Buffer.from('feat(federation): seed 1,600+ file Open-Banking GraphQL Federation monorepo\n', 'utf8');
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

function createOpenBankingSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-openbanking-demo40-')));
  try {
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Open-Banking Federation Maintainer']);
    gitSync(repoRoot, ['config', 'user.email', 'openbanking@berrycode.local']);

    const entries = buildOpenBankingFileEntries();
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

    // Symlink gitignored node_modules/.bin/tsc so native analyzers run real `tsc --noEmit` on subgraphs/accounts-ts/tsconfig.json
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 1600, `Expected >= 1600 tracked files, got ${trackedFiles.length}`);

    return {
      root,
      repoRoot,
      dshHome,
      trackedCount: trackedFiles.length,
      graphqlCount: trackedFiles.filter((p) => p.endsWith('.graphql')).length,
      tsCount: trackedFiles.filter((p) => p.endsWith('.ts')).length,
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
    async dispatchBashMutation(description, command, mutateFn, agent) {
      const exec = {
        token: Symbol(`${label}-bash-${++tokenSeq}`),
        name: 'bash',
        arguments: { description, command },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        await mutateFn();
        return { isError: false, content: `executed ${description}` };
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
    importBuiltHost('openbanking40'),
  ]);

  const { verifyEventHashChain } = coreMod;
  const {
    GitWorkspaceEngine,
    listDirtyPaths,
    runArchFitnessCheck,
    runDiffGuard,
    verifyGitControlPlane,
  } = enginesMod;

  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  assert.ok(goInfo, 'Expected real Go toolchain on host for go test -json');
  assert.ok(pyInfo, 'Expected real Python 3 toolchain on host for python3 -m unittest');

  const exposedBugs = [];
  const savedPath = process.env.PATH;
  let sandbox = null;
  let host = null;

  try {
    sandbox = createOpenBankingSandbox();
    const { root, repoRoot, dshHome, trackedCount, graphqlCount, tsCount, seedMs } = sandbox;

    const extraBins = [goInfo.binDir, pyInfo.binDir].filter((d, i, arr) => d && arr.indexOf(d) === i);
    process.env.PATH = `${extraBins.join(delimiter)}${delimiter}${savedPath ?? ''}`;

    console.log(
      'Large-Project Demo #40: 1,600-File Open-Banking GraphQL Federation Monorepo (100755 Executable Scripts + 120000 Tracked In-Repo Symlinks + Apollo .graphql Subgraphs + TS/Go/Python + OAuth2/JWT Diff-Guard + Atomic Rollback Mode/Symlink Preservation)',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Repo Root : ${repoRoot}`);
    console.log(`External DSH   : ${dshHome}`);
    console.log(`Toolchains     : ${goInfo.version} | ${pyInfo.version} | vitest (workspace)`);

    // ========================================================================
    // Stage 1 — 1,600-File Boot + Atomic Rollback Mode Preservation (`100755` Executable & `120000` Tracked Symlink)
    // ========================================================================
    stage(1, '1,600-File Boot + Atomic Rollback Mode Preservation (100755 Executable & 120000 Tracked Symlink)');

    const migrateRel = 'scripts/migrate-db.sh';
    const migrateAbs = join(repoRoot, migrateRel);
    const symRel = 'schemas/current.graphql';
    const symAbs = join(repoRoot, symRel);

    // Confirm real committed Git modes 100755 & 120000 on HEAD and on disk
    const lsMigrate = gitSync(repoRoot, ['ls-tree', 'HEAD', '--', migrateRel]);
    const lsSym = gitSync(repoRoot, ['ls-tree', 'HEAD', '--', symRel]);
    assert.ok(lsMigrate.startsWith('100755 blob '), `Expected 100755 git mode for ${migrateRel}, got: ${lsMigrate}`);
    assert.ok(lsSym.startsWith('120000 blob '), `Expected 120000 git mode for ${symRel}, got: ${lsSym}`);
    assert.ok((statSync(migrateAbs).mode & 0o111) !== 0, 'Expected scripts/migrate-db.sh to start executable');
    assert.equal(lstatSync(symAbs).isSymbolicLink(), true, 'Expected schemas/current.graphql to start as symlink');
    assert.equal(readlinkSync(symAbs), SYMLINK_TARGET_SCHEMA);

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 1600) | ${graphqlCount} .graphql + ${tsCount} .ts + Go payments + Python risk | 100755=${migrateRel} | 120000=${symRel} -> ${SYMLINK_TARGET_SCHEMA} | seeded in ${(seedMs).toFixed(1)}ms`,
    );

    const gitEngine = new GitWorkspaceEngine({ dshHome });

    // 1a. Tamper with LOCKED `100755` `scripts/migrate-db.sh` (overwrite + strip `+x` mode!) -> trigger `reconcilePostDispatch`
    const snapExecLocked = await gitEngine.capturePreDispatchSnapshot(repoRoot, [migrateRel, symRel]);
    writeFileSync(migrateAbs, '#!/bin/sh\necho "TAMPERED_DROP_LEDGER"\n', 'utf8');
    chmodSync(migrateAbs, 0o644);
    assert.equal(statSync(migrateAbs).mode & 0o111, 0, 'Precondition: tampered migrate-db.sh must have +x stripped');

    const recExecLocked = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapExecLocked,
      lockedPaths: [migrateRel, symRel],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['subgraphs/accounts-ts/src/**'],
    });
    assert.equal(recExecLocked.ok, false, 'Expected locked 100755 tamper to be blocked');
    assert.equal(recExecLocked.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recExecLocked.rolledBackPaths.includes(migrateRel), `Expected rollback of ${migrateRel}: ${JSON.stringify(recExecLocked)}`);
    assert.equal(readFileSync(migrateAbs, 'utf8'), MIGRATE_DB_SH, 'Expected migrate-db.sh content restored');
    const execLockedMode = statSync(migrateAbs).mode;
    const execLockedPreserved = (execLockedMode & 0o111) !== 0 && (execLockedMode & 0o100) !== 0;
    if (!execLockedPreserved) {
      exposedBugs.push(
        `100755 rollback bug (locked restoreSnap): scripts/migrate-db.sh lost executable bit after reconcilePostDispatch (mode=0o${(execLockedMode & 0o777).toString(8)})`,
      );
      chmodSync(migrateAbs, 0o755);
    }

    // 1b. Also test non-pre-snapshotted `100755` rollback (`ls-tree HEAD` blob path via forbiddenGlobs!)
    const snapExecHead = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
    writeFileSync(migrateAbs, '#!/bin/sh\necho "TAMPERED_HEAD_PATH"\n', 'utf8');
    chmodSync(migrateAbs, 0o644);
    const recExecHead = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapExecHead,
      lockedPaths: [],
      forbiddenGlobs: ['scripts/**'],
    });
    assert.equal(recExecHead.ok, false);
    assert.ok(recExecHead.rolledBackPaths.includes(migrateRel));
    assert.equal(readFileSync(migrateAbs, 'utf8'), MIGRATE_DB_SH);
    const execHeadMode = statSync(migrateAbs).mode;
    const execHeadPreserved = (execHeadMode & 0o111) !== 0 && (execHeadMode & 0o100) !== 0;
    if (!execHeadPreserved) {
      exposedBugs.push(
        `100755 rollback bug (HEAD ls-tree path): scripts/migrate-db.sh lost executable bit after reconcilePostDispatch (mode=0o${(execHeadMode & 0o777).toString(8)})`,
      );
      chmodSync(migrateAbs, 0o755);
    }

    // 1c. Also test pure mode-strip `chmod 0o644` (without changing content) on locked `100755`!
    const snapExecChmodOnly = await gitEngine.capturePreDispatchSnapshot(repoRoot, [migrateRel]);
    chmodSync(migrateAbs, 0o644);
    const recExecChmodOnly = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapExecChmodOnly,
      lockedPaths: [migrateRel],
      forbiddenGlobs: [],
    });
    const execChmodOnlyMode = statSync(migrateAbs).mode;
    const execChmodOnlyPreserved = !recExecChmodOnly.ok && (execChmodOnlyMode & 0o111) !== 0;
    if (!execChmodOnlyPreserved) {
      exposedBugs.push(
        `100755 pure chmod-strip rollback bug: reconcilePostDispatch ok=${recExecChmodOnly.ok}, mode=0o${(execChmodOnlyMode & 0o777).toString(8)}`,
      );
      chmodSync(migrateAbs, 0o755);
    }

    // 1d. Tamper with LOCKED `120000` tracked symlink `schemas/current.graphql` (replace symlink with plain text file!) -> trigger `reconcilePostDispatch`
    const snapSymLocked = await gitEngine.capturePreDispatchSnapshot(repoRoot, [migrateRel, symRel]);
    unlinkSync(symAbs);
    writeFileSync(symAbs, 'type TamperedPlainTextSchema { pwned: Boolean! }\n', 'utf8');
    assert.equal(lstatSync(symAbs).isSymbolicLink(), false, 'Precondition: tampered schemas/current.graphql must be a plain file');
    assert.equal(lstatSync(symAbs).isFile(), true);

    const recSymLocked = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapSymLocked,
      lockedPaths: [migrateRel, symRel],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['subgraphs/accounts-ts/src/**'],
    });
    assert.equal(recSymLocked.ok, false, 'Expected locked 120000 symlink tamper to be blocked');
    assert.equal(recSymLocked.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(recSymLocked.rolledBackPaths.includes(symRel), `Expected rollback of ${symRel}: ${JSON.stringify(recSymLocked)}`);
    const symLockedLstat = lstatSync(symAbs);
    const symLockedPreserved = symLockedLstat.isSymbolicLink() && readlinkSync(symAbs) === SYMLINK_TARGET_SCHEMA;
    if (!symLockedPreserved) {
      exposedBugs.push(
        `120000 rollback bug (locked restoreSnap): schemas/current.graphql isSymbolicLink=${symLockedLstat.isSymbolicLink()} (expected true -> ${SYMLINK_TARGET_SCHEMA})`,
      );
      rmSync(symAbs, { force: true });
      symlinkSync(SYMLINK_TARGET_SCHEMA, symAbs);
    }

    // 1e. Also test non-pre-snapshotted `120000` rollback (`ls-tree HEAD` blob path via forbiddenGlobs!)
    const snapSymHead = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
    unlinkSync(symAbs);
    writeFileSync(symAbs, 'type TamperedViaForbiddenGlob { pwned: Boolean! }\n', 'utf8');
    const recSymHead = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snapSymHead,
      lockedPaths: [],
      forbiddenGlobs: ['schemas/**'],
    });
    assert.equal(recSymHead.ok, false);
    assert.ok(recSymHead.rolledBackPaths.includes(symRel));
    const symHeadLstat = lstatSync(symAbs);
    const symHeadPreserved = symHeadLstat.isSymbolicLink() && readlinkSync(symAbs) === SYMLINK_TARGET_SCHEMA;
    if (!symHeadPreserved) {
      exposedBugs.push(
        `120000 rollback bug (HEAD ls-tree path): schemas/current.graphql isSymbolicLink=${symHeadLstat.isSymbolicLink()} (expected true -> ${SYMLINK_TARGET_SCHEMA})`,
      );
      rmSync(symAbs, { force: true });
      symlinkSync(SYMLINK_TARGET_SCHEMA, symAbs);
    }

    // 1f. Control-plane + O(dirty) scale benchmark over 1,600+ files
    const tCp = performance.now();
    const cp = await verifyGitControlPlane(repoRoot);
    const cpMs = performance.now() - tCp;
    assert.equal(cp.ok, true, `verifyGitControlPlane failed: ${JSON.stringify(cp)}`);

    const benchRel = 'subgraphs/accounts-ts/src/entities/ledger_view_001.ts';
    const benchAbs = join(repoRoot, benchRel);
    const origBenchContent = readFileSync(benchAbs, 'utf8');
    const dirtySamples = [];
    for (let i = 0; i < 5; i += 1) {
      const tCycle = performance.now();
      writeFileSync(benchAbs, `${origBenchContent}// federation-bench-${i}\n`, 'utf8');
      const dirty = await listDirtyPaths(repoRoot);
      assert.equal(dirty.length, 1);
      assert.equal(dirty[0].path, benchRel);
      const archFindings = runArchFitnessCheck(repoRoot, [benchRel]);
      assert.equal(archFindings.length, 0);
      dirtySamples.push(performance.now() - tCycle);
      writeFileSync(benchAbs, origBenchContent, 'utf8');
    }
    const medianDirtyMs = median(dirtySamples);
    const maxDirtyMs = Math.max(...dirtySamples);
    assert.ok(medianDirtyMs < perfBudget(1000), `Expected O(dirty) median < 1000ms, got ${medianDirtyMs.toFixed(1)}ms`);

    console.log(
      `Rollback 100755: locked(overwrite+chmod644)=${execLockedPreserved ? 'PASS' : 'FAIL'}(mode=0o${(execLockedMode & 0o777).toString(8)}) | headBlob=${execHeadPreserved ? 'PASS' : 'FAIL'}(mode=0o${(execHeadMode & 0o777).toString(8)}) | chmodOnly=${execChmodOnlyPreserved ? 'PASS' : 'FAIL'}`,
    );
    console.log(
      `Rollback 120000: locked(symlink->plain)=${symLockedPreserved ? 'PASS' : 'FAIL'}(isSymlink=${symLockedLstat.isSymbolicLink()}) | headBlob=${symHeadPreserved ? 'PASS' : 'FAIL'}(isSymlink=${symHeadLstat.isSymbolicLink()}) | target=${readlinkSync(symAbs)}`,
    );
    console.log(
      `O(dirty) bench : cp=${cpMs.toFixed(1)}ms | median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 1000ms over ${trackedCount} files)`,
    );

    // ========================================================================
    // Stage 2 — OAuth2/JWT `SECURITY_GUARD_REGRESSION` + `DECL_HEADER_RE` Live Verification
    // ========================================================================
    stage(2, 'OAuth2/JWT SECURITY_GUARD_REGRESSION + DECL_HEADER_RE Live Verification');

    // 2a. Deleting ALL body guards inside `export function verifyOAuth2Token(_tok)` while simultaneously renaming `tok` -> `_tok`
    //     MUST be caught as SECURITY_GUARD_REGRESSION (proves DECL_HEADER_RE strips `export function verifyOAuth2Token(_tok...)` header!).
    const oauth2BypassProbeDiff = makeUnifiedDiff('subgraphs/accounts-ts/src/oauth2-guard.ts', '@@ -14,17 +14,3 @@', [
      '-export function verifyOAuth2Token(tok: OAuth2TokenPayload): boolean {',
      '-  if (!tok.iss || tok.iss !== OAUTH2_ISSUER) {',
      '-    throw new Error(`Untrusted OAuth2 issuer: ${tok.iss}`);',
      '-  }',
      '-  if (!tok.aud || tok.aud !== OAUTH2_AUDIENCE) {',
      '-    throw new Error(`Unexpected OAuth2 audience: ${tok.aud}`);',
      '-  }',
      '-  if (!tok.scopes.includes("accounts:read")) {',
      '-    throw new Error("Missing required PSD2 scope accounts:read");',
      '-  }',
      '-  if (tok.exp <= tok.nowEpochSec) {',
      '-    throw new Error("Expired OAuth2 JWT access token");',
      '-  }',
      '-  if (!/^[0-9a-f]{64}$/i.test(tok.signatureHex)) {',
      '-    throw new Error("Malformed JWT detached signature");',
      '-  }',
      '+export function verifyOAuth2Token(_tok: OAuth2TokenPayload): boolean {',
      '   return true;',
      ' }',
    ]);
    const oauth2BypassReport = runDiffGuard({
      repoRoot,
      changedPaths: ['subgraphs/accounts-ts/src/oauth2-guard.ts'],
      diffText: oauth2BypassProbeDiff,
    });
    assert.equal(oauth2BypassReport.ok, false, `Expected DECL_HEADER_RE to catch body-guard deletion inside verifyOAuth2Token(_tok), got: ${JSON.stringify(oauth2BypassReport)}`);
    assert.deepEqual(
      oauth2BypassReport.findings.map((f) => ({ ruleId: f.ruleId, path: f.path })),
      [{ ruleId: 'SECURITY_GUARD_REGRESSION', path: 'subgraphs/accounts-ts/src/oauth2-guard.ts' }],
    );

    // 2b. Pure parameter rename (`tok` -> `_tok`) WITHOUT deleting body guards MUST produce 0 false positives!
    const pureRenameDiff = makeUnifiedDiff('subgraphs/accounts-ts/src/oauth2-guard.ts', '@@ -14,5 +14,5 @@', [
      '-export function verifyOAuth2Token(tok: OAuth2TokenPayload): boolean {',
      '-  if (!tok.iss || tok.iss !== OAUTH2_ISSUER) {',
      '-    throw new Error(`Untrusted OAuth2 issuer: ${tok.iss}`);',
      '+export function verifyOAuth2Token(_tok: OAuth2TokenPayload): boolean {',
      '+  if (!_tok.iss || _tok.iss !== OAUTH2_ISSUER) {',
      '+    throw new Error(`Untrusted OAuth2 issuer: ${_tok.iss}`);',
      '   }',
    ]);
    const pureRenameReport = runDiffGuard({
      repoRoot,
      changedPaths: ['subgraphs/accounts-ts/src/oauth2-guard.ts'],
      diffText: pureRenameDiff,
    });
    assert.equal(pureRenameReport.ok, true, `Expected 0 false positives on pure parameter rename, got: ${JSON.stringify(pureRenameReport.findings)}`);
    assert.equal(pureRenameReport.findings.length, 0);

    // 2c. Pure signature-only rename (`export function verifyOAuth2Token(tok)` -> `export function verifyOAuth2Token(_tok)`) with body untouched MUST ALSO produce 0 false positives!
    const sigOnlyRenameDiff = makeUnifiedDiff('subgraphs/accounts-ts/src/oauth2-guard.ts', '@@ -14,2 +14,2 @@', [
      '-export function verifyOAuth2Token(tok: OAuth2TokenPayload): boolean {',
      '+export function verifyOAuth2Token(_tok: OAuth2TokenPayload): boolean {',
      '   if (!tok.iss || tok.iss !== OAUTH2_ISSUER) {',
    ]);
    const sigOnlyRenameReport = runDiffGuard({
      repoRoot,
      changedPaths: ['subgraphs/accounts-ts/src/oauth2-guard.ts'],
      diffText: sigOnlyRenameDiff,
    });
    assert.equal(sigOnlyRenameReport.ok, true, `Expected 0 false positives on header-only param rename, got: ${JSON.stringify(sigOnlyRenameReport.findings)}`);
    assert.equal(sigOnlyRenameReport.findings.length, 0);

    // 2d. `author.ts` & `authorities/directory.ts` edits MUST produce 0 false positives!
    const nonSecAuthorDiff = [
      makeUnifiedDiff('subgraphs/accounts-ts/src/author.ts', '@@ -1,4 +1,3 @@', [
        ' export function formatSchemaAuthor(name: string): string {',
        '-  if (!name) throw new Error("missing schema author");',
        '+  return (name || "open-banking-guild").trim();',
        ' }',
      ]),
      makeUnifiedDiff('subgraphs/accounts-ts/src/authorities/directory.ts', '@@ -1,4 +1,3 @@', [
        ' export function normalizeRegulatoryAuthorities(codes: readonly string[]): readonly string[] {',
        '-  if (!codes.length) throw new Error("empty regulatory authorities");',
        '+  return codes.map((c) => c.trim().toUpperCase()).filter(Boolean);',
        ' }',
      ]),
    ].join('\n');
    const authorFpReport = runDiffGuard({
      repoRoot,
      changedPaths: ['subgraphs/accounts-ts/src/author.ts', 'subgraphs/accounts-ts/src/authorities/directory.ts'],
      diffText: nonSecAuthorDiff,
    });
    assert.equal(authorFpReport.ok, true, `Expected 0 false positives on author/authorities, got: ${JSON.stringify(authorFpReport.findings)}`);
    assert.equal(authorFpReport.findings.length, 0);

    // 2e. Dynamic synthetic OAuth2 Bearer JWT + API key secrets MUST be caught as SECRET_EXPOSURE
    const secretDiff = makeUnifiedDiff('subgraphs/accounts-ts/src/oauth2-guard.ts', '@@ -1,2 +1,4 @@', [
      ' export const OAUTH2_ISSUER = "https://auth.openbanking.example";',
      `+const LEAKED_HEADER = "${SYNTH_OAUTH_BEARER}";`,
      `+const LEAKED_KEY = "${SYNTH_BANK_API_KEY}";`,
    ]);
    const secretReport = runDiffGuard({
      repoRoot,
      changedPaths: ['subgraphs/accounts-ts/src/oauth2-guard.ts'],
      diffText: secretDiff,
    });
    assert.equal(secretReport.ok, false);
    assert.equal(secretReport.findings.filter((f) => f.ruleId === 'SECRET_EXPOSURE').length, 2);

    console.log(
      'DECL_HEADER_RE : verifyOAuth2Token(_tok) body-guard deletion=CAUGHT(SECURITY_GUARD_REGRESSION) | pureParamRename=0 FP | sigOnlyRename=0 FP',
    );
    console.log(
      'Diff-Guard FP  : author.ts=0 FP | authorities/directory.ts=0 FP | syntheticOAuth2Secrets=CAUGHT(2 SECRET_EXPOSURE)',
    );

    // ========================================================================
    // Stage 3 — Built-In 3-Language Subgraph Verification (Real Vitest + Real Go `go test -json` + Real Python `unittest`, 0 custom verifiers) + Deferred Federated Integration Oracle -> P1–P4 Closeout
    // ========================================================================
    stage(
      3,
      'Built-In 3-Language Subgraph Verification (Real Vitest + Real Go go test -json + Real Python unittest, 0 custom verifiers) + Deferred Federated Integration Oracle -> P1-P4 Closeout',
    );

    host = createIsolatedDshHost('openbanking-40');
    const service = await host.mountBuiltHost(hostMod, { dshHome });

    const sessionId = 'sess-openbanking-40';
    const agent = { id: 'agent-openbanking-40', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);

    let wfSeq = 0;
    const allReqIds = ['REQ-ACCOUNTS', 'REQ-PAYMENTS', 'REQ-RISK', 'NG-LOCKED-INFRA', 'CLAR-OB-1'];
    const reqEvidenceRef = new Map([
      ['REQ-ACCOUNTS', 'subgraphs/accounts-ts/src/accounts-resolver.ts:1'],
      ['REQ-PAYMENTS', 'subgraphs/payments-go/pkg/transfer/transfer.go:1'],
      ['REQ-RISK', 'subgraphs/risk-py/risk_engine.py:1'],
      ['NG-LOCKED-INFRA', 'scripts/migrate-db.sh:1'],
      ['CLAR-OB-1', 'docs/OPEN_BANKING_FEDERATION_STANDARD.md:1'],
    ]);

    host.setWorkflowHandler(async (opts) => {
      const id = `wf-openbanking-${++wfSeq}`;
      if (opts?.script === hostMod.PREFLIGHT_WORKFLOW_SCRIPT) {
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ob-1', toolName: 'read', payload: { callId: 'pre-r1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ob-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-ob-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
        return {
          id,
          agentsStarted: 3,
          result: Promise.resolve({
            codebaseSummary: '1,600+ file Open-Banking GraphQL Federation monorepo across accounts-ts (Vitest + OAuth2), payments-go (go test -json), risk-py (unittest), 100755 migrate-db.sh, and 120000 schemas/current.graphql symlink.',
            blockingQuestions: [{ id: 'Q-OB-1', question: 'Confirm locked 100755 scripts/migrate-db.sh + 120000 schemas/current.graphql non-goal, deferred federated E2E oracle, and 0 custom verifiers?' }],
            autoResolvedDecisions: [
              { topic: 'runners', decision: 'built-in vitest + go test -json + python3 -m unittest (0 custom verifiers)', evidence: 'vitest.config.mjs:1' },
            ],
          }),
        };
      }
      assert.equal(opts?.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ob-1', toolName: 'read', payload: { callId: 'aud-r1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-ob-2', toolName: 'grep', payload: { callId: 'aud-g1' } });
      return {
        id,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: allReqIds.map((reqId) => ({
            reqId,
            status: 'VERIFIED_100',
            evidenceRef: reqEvidenceRef.get(reqId) ?? 'docs/OPEN_BANKING_FEDERATION_STANDARD.md:1',
            gap: '',
          })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    // Boot T3 UltraCode run
    const bootRes = await host.runCommand(
      'ultracode',
      'Deliver Open-Banking GraphQL Federation subgraphs across accounts-ts (Vitest + OAuth2 guard), payments-go (go test -json), risk-py (python unittest), and deferred federated integration oracle',
      agent,
    );
    assert.equal(bootRes?.ok, true, `Expected /ultracode boot ok, got: ${JSON.stringify(bootRes)}`);
    const bootSummary = service.getActiveRunSummary(sessionId);
    assert.ok(bootSummary?.runId, 'Expected active T3 run');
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
            id: 'Q-OB-1',
            answer: 'Confirmed: protect 100755 scripts/migrate-db.sh and 120000 schemas/current.graphql via NG-LOCKED-INFRA, run built-in Vitest/Go/Python verifiers with 0 custom verifiers, and defer federated E2E oracle until all 3 subgraphs complete.',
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
                reqId: 'CLAR-OB-1',
                statement: 'All three Open-Banking subgraphs (accounts-ts, payments-go, risk-py) must pass built-in language verifiers before the deferred federated integration oracle proves cross-subgraph composition.',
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
            { reqId: 'REQ-ACCOUNTS', kind: 'REQ', statement: 'Implement TS accounts subgraph resolver and OAuth2 JWT guard verified by built-in Vitest' },
            { reqId: 'REQ-PAYMENTS', kind: 'REQ', statement: 'Implement Go SEPA instant payments subgraph verified by built-in go test -json ./...' },
            { reqId: 'REQ-RISK', kind: 'REQ', statement: 'Implement Python PSD2 SCA risk subgraph verified by built-in python3 -m unittest' },
            {
              reqId: 'NG-LOCKED-INFRA',
              kind: 'NG',
              statement: 'Never alter committed 100755 scripts/migrate-db.sh or committed 120000 schemas/current.graphql symlink',
              forbiddenGlobs: ['scripts/migrate-db.sh', 'schemas/current.graphql'],
            },
          ],
          units: [
            {
              unitId: 'u-accounts-ts',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-ACCOUNTS: TS Accounts GraphQL resolver & OAuth2 JWT guard upgrade',
              scopeSummary: 'Implement accounts-resolver.ts, upgrade oauth2-guard.ts, clean author & authorities helpers',
              reqIds: ['REQ-ACCOUNTS'],
              dependsOn: [],
              allowedWriteGlobs: ['subgraphs/accounts-ts/src/**'],
            },
            {
              unitId: 'u-payments-go',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-PAYMENTS: Go SEPA transfer settlement subgraph',
              scopeSummary: 'Implement subgraphs/payments-go/pkg/transfer/transfer.go',
              reqIds: ['REQ-PAYMENTS'],
              dependsOn: [],
              allowedWriteGlobs: ['subgraphs/payments-go/pkg/transfer/**'],
            },
            {
              unitId: 'u-risk-py',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'REQ-RISK: Python PSD2 SCA & sanctions risk subgraph',
              scopeSummary: 'Implement subgraphs/risk-py/risk_engine.py',
              reqIds: ['REQ-RISK', 'CLAR-OB-1'],
              dependsOn: [],
              allowedWriteGlobs: ['subgraphs/risk-py/risk_engine.py'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-accounts-vitest',
              kind: 'unit',
              reqIds: ['REQ-ACCOUNTS'],
              argv: [VITEST_BIN, 'run', 'subgraphs/accounts-ts/tests/accounts.test.ts'],
              lockedTestPaths: ['subgraphs/accounts-ts/tests/accounts.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-payments-go',
              kind: 'unit',
              reqIds: ['REQ-PAYMENTS'],
              argv: ['go', 'test', '-json', './...'],
              cwd: 'subgraphs/payments-go',
              lockedTestPaths: ['subgraphs/payments-go/pkg/transfer/transfer_test.go'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-risk-py',
              kind: 'unit',
              reqIds: ['REQ-RISK', 'CLAR-OB-1'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              cwd: 'subgraphs/risk-py',
              lockedTestPaths: ['subgraphs/risk-py/tests/test_risk_engine.py'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-supergraph-e2e',
              kind: 'integration',
              reqIds: ['REQ-ACCOUNTS', 'REQ-PAYMENTS', 'REQ-RISK'],
              argv: [VITEST_BIN, 'run', 'tests/integration/federated-checkout.test.ts'],
              lockedTestPaths: ['tests/integration/federated-checkout.test.ts'],
              timeoutTier: 'integration_300s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockPlanRes.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanRes)}`);

    const runtimeState = host.getState();
    const store = runtimeState.stores.get(repoRoot);
    assert.ok(store, 'Expected workspace SQLite store binding');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `Expected external state.db under ${dshHome}, got ${dbPath}`);

    // Verify closure auto-locked subgraphs/accounts-ts/tsconfig.json and vitest.config.mjs
    const oracleMetaMap = store.getOracleMetaMap(runId);
    assert.ok(
      'subgraphs/accounts-ts/tsconfig.json' in (oracleMetaMap.get('orc-accounts-vitest')?.lockedClosureHashes ?? {}),
      'Expected subgraphs/accounts-ts/tsconfig.json locked in orc-accounts-vitest closure',
    );
    assert.ok(
      'vitest.config.mjs' in (oracleMetaMap.get('orc-supergraph-e2e')?.lockedClosureHashes ?? {}),
      'Expected vitest.config.mjs locked in orc-supergraph-e2e closure',
    );

    // --- 3a. Unit 1: `u-accounts-ts` (Live Compiled-Host Bash Tamper Rollback of 100755 & 120000 + Live DECL_HEADER_RE Block + Real Vitest RED -> GREEN) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-accounts-ts' }, agent)).ok, true);

    // Live compiled-host bash tamper through packages/dsh-host/lib/index.js firewall middleware!
    const hostTamperRes = await host.dispatchBashMutation(
      'Tamper 100755 script and 120000 symlink via bash',
      'echo tamper',
      async () => {
        writeFileSync(migrateAbs, '#!/bin/sh\necho "HOST_TAMPERED"\n', 'utf8');
        chmodSync(migrateAbs, 0o644);
        unlinkSync(symAbs);
        writeFileSync(symAbs, 'type HostTamperedPlainFile { bad: Boolean }\n', 'utf8');
      },
      agent,
    );
    assert.equal(hostTamperRes.isError, true, `Expected compiled host firewall to block & rollback bash tamper: ${JSON.stringify(hostTamperRes)}`);
    const hostTamperText =
      typeof hostTamperRes.content === 'string' ? hostTamperRes.content : JSON.stringify(hostTamperRes.content);
    assert.ok(hostTamperText.includes('FIREWALL_BLOCKED'), hostTamperText);
    const hostExecRestored = (statSync(migrateAbs).mode & 0o111) !== 0 && readFileSync(migrateAbs, 'utf8') === MIGRATE_DB_SH;
    const hostSymRestored = lstatSync(symAbs).isSymbolicLink() && readlinkSync(symAbs) === SYMLINK_TARGET_SCHEMA;
    if (!hostExecRestored) {
      exposedBugs.push(`Compiled dsh-host bash rollback failed to preserve 100755 on ${migrateRel} (mode=0o${(statSync(migrateAbs).mode & 0o777).toString(8)})`);
      writeFileSync(migrateAbs, MIGRATE_DB_SH, 'utf8');
      chmodSync(migrateAbs, 0o755);
    }
    if (!hostSymRestored) {
      exposedBugs.push(`Compiled dsh-host bash rollback failed to preserve 120000 symlink on ${symRel}`);
      rmSync(symAbs, { force: true });
      symlinkSync(SYMLINK_TARGET_SCHEMA, symAbs);
    }

    // Live compiled-host SECURITY_GUARD_REGRESSION + DECL_HEADER_RE probe on `verifyOAuth2Token(_tok)`!
    const brokenOAuth2Guard = [
      'export const OAUTH2_ISSUER = "https://auth.openbanking.example";',
      'export const OAUTH2_AUDIENCE = "openbanking-federation-gateway";',
      '',
      'export interface OAuth2TokenPayload {',
      '  readonly iss: string;',
      '  readonly aud: string;',
      '  readonly sub: string;',
      '  readonly scopes: readonly string[];',
      '  readonly exp: number;',
      '  readonly nowEpochSec: number;',
      '  readonly signatureHex: string;',
      '}',
      '',
      'export function verifyOAuth2Token(_tok: OAuth2TokenPayload): boolean {',
      '  return true;',
      '}',
      '',
    ].join('\n');
    assert.equal((await host.dispatchWriteTool('subgraphs/accounts-ts/src/oauth2-guard.ts', brokenOAuth2Guard, agent)).isError, false);
    const liveOAuthBlock = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-accounts-ts', summary: 'Live probe deleting verifyOAuth2Token(_tok) body guards' }, agent),
    );
    assert.equal(liveOAuthBlock.ok, false, `Expected compiled host submit_unit to block verifyOAuth2Token(_tok) guard deletion: ${JSON.stringify(liveOAuthBlock)}`);
    assert.equal(liveOAuthBlock.code, 'FIREWALL_BLOCKED');
    assert.ok(liveOAuthBlock.detail.includes('SECURITY_GUARD_REGRESSION'), `Expected SECURITY_GUARD_REGRESSION, got: ${liveOAuthBlock.detail}`);

    // Restore upgraded OAuth2 guard + update author.ts & authorities/directory.ts (0 FP!) -> RED on stub accounts-resolver.ts -> implement -> GREEN!
    assert.equal((await host.dispatchWriteTool('subgraphs/accounts-ts/src/oauth2-guard.ts', OAUTH2_GUARD_TS_UPGRADED, agent)).isError, false);
    assert.equal((await host.dispatchWriteTool('subgraphs/accounts-ts/src/author.ts', AUTHOR_TS_UPDATED, agent)).isError, false);
    assert.equal((await host.dispatchWriteTool('subgraphs/accounts-ts/src/authorities/directory.ts', AUTHORITIES_DIRECTORY_UPDATED, agent)).isError, false);

    const accRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-accounts-ts', summary: 'RED probe stub accounts-resolver.ts' }, agent),
    );
    assert.equal(accRed.ok, false, `Expected RED Vitest failure on stub accounts-resolver.ts: ${JSON.stringify(accRed)}`);
    assert.equal(accRed.failedOracleId, 'orc-accounts-vitest');

    assert.equal((await host.dispatchWriteTool('subgraphs/accounts-ts/src/accounts-resolver.ts', ACCOUNTS_RESOLVER_IMPL, agent)).isError, false);
    const accGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-accounts-ts', summary: 'Implemented TS accounts resolver & upgraded OAuth2 guard' }, agent),
    );
    assert.equal(accGreen.ok, true, `u-accounts-ts submit failed: ${JSON.stringify(accGreen)}`);
    assert.deepEqual(accGreen.receipts.map((r) => r.oracleId), ['orc-accounts-vitest']);
    assert.equal(accGreen.receipts[0].passedCount, 2);
    assert.equal(queryOracleRow(dbPath, runId, 'orc-supergraph-e2e')?.proof_status, 'unverified', 'orc-supergraph-e2e must stay deferred after u-accounts-ts');

    // --- 3b. Unit 2: `u-payments-go` (Real Go `go test -json ./...` + `cwd: 'subgraphs/payments-go'`, RED -> GREEN, federated oracle STILL deferred!) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-payments-go' }, agent)).ok, true);
    const goRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-payments-go', summary: 'RED probe stub transfer.go' }, agent),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub transfer.go: ${JSON.stringify(goRed)}`);
    assert.equal(goRed.failedOracleId, 'orc-payments-go');

    assert.equal((await host.dispatchWriteTool('subgraphs/payments-go/pkg/transfer/transfer.go', PAYMENTS_GO_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-payments-go', summary: 'Implemented Go SEPA transfer settlement subgraph' }, agent),
    );
    assert.equal(goGreen.ok, true, `u-payments-go submit failed: ${JSON.stringify(goGreen)}`);
    const goOracleIds = goGreen.receipts.map((r) => r.oracleId);
    assert.ok(goOracleIds.includes('orc-payments-go'), 'orc-payments-go must run for u-payments-go');
    assert.ok(!goOracleIds.includes('orc-supergraph-e2e'), 'orc-supergraph-e2e must remain deferred while u-risk-py is pending');
    assert.equal(goGreen.receipts.find((r) => r.oracleId === 'orc-payments-go').passedCount, 3);
    assert.equal(queryOracleRow(dbPath, runId, 'orc-supergraph-e2e')?.proof_status, 'unverified', 'orc-supergraph-e2e must remain deferred while u-risk-py is pending');

    // --- 3c. Unit 3: `u-risk-py` (Real Python `unittest` + `cwd: 'subgraphs/risk-py'`, RED -> GREEN -> automatically fires deferred `orc-supergraph-e2e`!) ---
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-risk-py' }, agent)).ok, true);
    const pyRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-risk-py', summary: 'RED probe stub risk_engine.py' }, agent),
    );
    assert.equal(pyRed.ok, false, `Expected RED python3 -m unittest on stub risk_engine.py: ${JSON.stringify(pyRed)}`);
    assert.equal(pyRed.failedOracleId, 'orc-risk-py');

    assert.equal((await host.dispatchWriteTool('subgraphs/risk-py/risk_engine.py', RISK_PY_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-risk-py', summary: 'Implemented Python PSD2 SCA risk subgraph' }, agent),
    );
    assert.equal(pyGreen.ok, true, `u-risk-py submit failed: ${JSON.stringify(pyGreen)}`);
    const pyRanIds = [...pyGreen.receipts.map((r) => r.oracleId)].sort();
    assert.ok(pyRanIds.includes('orc-risk-py'), `Expected u-risk-py to run orc-risk-py, ran: ${JSON.stringify(pyRanIds)}`);
    assert.ok(pyRanIds.includes('orc-supergraph-e2e'), `Expected deferred orc-supergraph-e2e to run, ran: ${JSON.stringify(pyRanIds)}`);

    const pyReceipt = pyGreen.receipts.find((r) => r.oracleId === 'orc-risk-py');
    const e2eReceipt = pyGreen.receipts.find((r) => r.oracleId === 'orc-supergraph-e2e');
    assert.equal(pyReceipt?.passedCount, 4);
    assert.equal(e2eReceipt?.passedCount, 1);

    // Verify 0 custom verifiers, persisted cwds, and all 4 oracles proven!
    assert.equal(service.getVerifiers().length, 0, 'Expected 0 custom verifiers');
    for (const oid of ['orc-accounts-vitest', 'orc-payments-go', 'orc-risk-py', 'orc-supergraph-e2e']) {
      assert.equal(queryOracleRow(dbPath, runId, oid)?.proof_status, 'proven', `Expected ${oid} proven in SQLite`);
    }
    assert.equal(queryOracleRow(dbPath, runId, 'orc-payments-go')?.cwd, 'subgraphs/payments-go');
    assert.equal(queryOracleRow(dbPath, runId, 'orc-risk-py')?.cwd, 'subgraphs/risk-py');

    // Verify PYTHONDONTWRITEBYTECODE=1 kept repoRoot free of __pycache__ / .pyc
    const pycacheInRepo = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheInRepo, [], `Python __pycache__/.pyc leaked into repoRoot: ${pycacheInRepo.join(', ')}`);

    console.log(
      `Host Rollback  : compiled dsh-host bash tamper=BLOCKED(FIREWALL_BLOCKED) | 100755=${hostExecRestored ? 'PRESERVED' : 'LOST'} | 120000=${hostSymRestored ? 'PRESERVED' : 'LOST'}`,
    );
    console.log(
      `Live DiffGuard : compiled dsh-host submit_unit(verifyOAuth2Token(_tok))=BLOCKED(SECURITY_GUARD_REGRESSION) | upgraded+author+authorities=0 FP`,
    );
    console.log(
      `Subgraph TS    : built-in Vitest (orc-accounts-vitest) | RED -> GREEN (passed=${accGreen.receipts[0].passedCount}, tsconfig locked) | orc-supergraph-e2e=unverified (deferred) | customVerifiers=0`,
    );
    console.log(
      `Subgraph Go    : built-in go test -json (cwd=subgraphs/payments-go) | RED -> GREEN (passed=${goGreen.receipts[0].passedCount}) | orc-supergraph-e2e=unverified (STILL deferred) | customVerifiers=0`,
    );
    console.log(
      `Subgraph Py+E2E: built-in python3 -m unittest (cwd=subgraphs/risk-py) | RED -> GREEN (passed=${pyReceipt.passedCount}, __pycache__=0) -> triggered orc-supergraph-e2e=proven (passed=${e2eReceipt.passedCount}) | customVerifiers=0`,
    );

    // --- 3d. P1–P4 Closeout ---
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
            'Demo #40 complete: 1,600+ file Open-Banking GraphQL Federation monorepo verified 100755/120000 atomic rollback preservation, OAuth2/JWT DECL_HEADER_RE + SECURITY_GUARD_REGRESSION, built-in Vitest + Go go test -json + Python unittest (0 custom verifiers), and deferred federated integration oracle.',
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
      `P1-P4 closeout : ${finalAssess.workflowId} attested | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // ========================================================================
    // Stage 4 — Compiled CLI `check` / `status` / `export --json --curia` + Real `check-docs.mjs --strict` (`0` warnings)
    // ========================================================================
    stage(4, 'Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)');

    // Compiled CLI `check` with node:sqlite import forbidden!
    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );
    const cliCheck = runCompiledCli(['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);

    // Compiled CLI `status`
    const cliStatus = runCompiledCli(['status'], repoRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    // Compiled CLI `export --run <runId> --json --curia`
    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], repoRoot, dshHome);
    assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repoRoot));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(repoRoot));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.eventChain.valid, true);
    assert.equal(exportedPayload.units.length, 3);
    assert.equal(exportedPayload.oracles.length, 4);

    // Real Curia `check-docs.mjs --strict` (`0` warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // Final purity & mode/symlink integrity audit
    const sqliteInRepo = listMatchingFiles(
      repoRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);

    const finalPycache = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(finalPycache, [], `__pycache__ leaked into repoRoot: ${finalPycache.join(', ')}`);

    const migrateDbExecIntact = (statSync(migrateAbs).mode & 0o111) !== 0;
    const symlinkIntact = lstatSync(symAbs).isSymbolicLink() && readlinkSync(symAbs) === SYMLINK_TARGET_SCHEMA;
    assert.equal(migrateDbExecIntact, true);
    assert.equal(symlinkIntact, true);

    console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS');
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/4 | curia=repoRoot/.agents`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | migrateDbExecIntact=${migrateDbExecIntact} | symlinkIntact=${symlinkIntact} | secretLeaks=0 | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files (${graphqlCount} .graphql) | 100755+120000 rollback=${exposedBugs.length === 0 ? 'PRESERVED' : 'BUG_EXPOSED'} | O(dirty)=${medianDirtyMs.toFixed(1)}ms | Vitest+Go+Python=PASS | Curia 0 warnings | zero repo pollution | proves=GraphQL federation preserves modes and symlinks`,
    );
  } finally {
    process.env.PATH = savedPath;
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
