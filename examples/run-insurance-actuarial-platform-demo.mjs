#!/usr/bin/env node
/**
 * Large-Project Demo #53:
 * 6,000-File Insurance & Actuarial Platform on Shared Object Store
 * (`git clone --reference` alternates + `multi-pack-index` + `commit-graph`).
 *
 * Architecture:
 *   - base repo: a BARE shared object store, 6,000+ files / 40 commits seeded
 *     via `git fast-import` (policies-ts TS+vitest, claims-go real `go test -json`,
 *     actuarial-py real `unittest`, fraud-rs real `cargo-json`), then `git repack -a -d`.
 *   - work clone: `git clone --reference <base> --no-dissociate` (the literal
 *     `--dissociate=false` spelling is REJECTED by git parse-options — probed
 *     and reported live), so `.git/objects/info/alternates` points at the base
 *     object store. Work-local hardlinked packs are parked aside to prove a
 *     PURE external-alternate object dependency.
 *   - `git multi-pack-index write` + `git commit-graph write --reachable` in
 *     BOTH repos.
 *
 * Stages:
 *   1. Alternates boot: does the W13 `.git/objects/info/alternates` tamper guard
 *      reject a legitimate `--reference` clone? WATCH & report. Hostile
 *      alternates repoint to /tmp/evil-objects must be CAUGHT.
 *   2. midx + commit-graph: `scanIndexClean` / O(dirty) / atomic `cat-file`
 *      rollback with packed objects + midx + commit-graph; commit-graph byte
 *      corruption probe (W13 digest CHANGED + CONTROL_PLANE_TAMPERED, while git's
 *      own chunk-dependent fallback/FATAL behavior is characterized) + midx
 *      corruption probe (same fail-closed coverage).
 *   3. 4-language built-in oracles + cross-unit deferred integration oracle +
 *      P1-P4 closeout (0 custom verifiers).
 *   4. Compiled CLI check (zero node:sqlite) / status / export --json --curia +
 *      real check-docs.mjs --strict (0 warnings) + base-objects-untouched audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with isolated temp repos + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-insurance-actuarial-platform-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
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
const SYNTH_POLICY_API_KEY = ['sk', 'proj', 'InsurancePolicyUnderwritingKey53081726'].join('-');
const SYNTH_CLAIMS_TOKEN = ['ghp', 'InsuranceClaimsAdjudicationToken53081726'].join('_');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo53=${tag}-${++importSeq}-${Date.now()}`);
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Insurance Actuarial Maintainer',
  GIT_AUTHOR_EMAIL: 'actuarial@berrycode.local',
  GIT_COMMITTER_NAME: 'Insurance Actuarial Maintainer',
  GIT_COMMITTER_EMAIL: 'actuarial@berrycode.local',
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

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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
  for (const pkg of ['services/policies-ts', 'tests/integration']) {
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

/** Inventory of a repo's object store: HEAD, pack SHA-256s, loose count, midx + commit-graph hashes. */
function captureObjectInventory(repoRoot, bare = false) {
  const gitDir = bare ? repoRoot : join(repoRoot, '.git');
  const packDir = join(gitDir, 'objects', 'pack');
  const packs = existsSync(packDir)
    ? readdirSync(packDir)
        .filter((f) => f.startsWith('pack-'))
        .sort()
        .map((f) => ({ name: f, sha256: sha256Hex(readFileSync(join(packDir, f))) }))
    : [];
  let loose = 0;
  const objDir = join(gitDir, 'objects');
  for (const ent of readdirSync(objDir, { withFileTypes: true })) {
    if (/^[0-9a-f]{2}$/.test(ent.name) && ent.isDirectory()) loose += readdirSync(join(objDir, ent.name)).length;
  }
  const midxPath = join(packDir, 'multi-pack-index');
  const cgPath = join(gitDir, 'objects', 'info', 'commit-graph');
  return {
    head: gitSync(repoRoot, ['rev-parse', 'HEAD']),
    packs,
    loose,
    midxSha: existsSync(midxPath) ? sha256Hex(readFileSync(midxPath)) : null,
    cgSha: existsSync(cgPath) ? sha256Hex(readFileSync(cgPath)) : null,
  };
}

// ============================================================================
// Domain Source Templates: 6,000+ File Insurance & Actuarial Platform
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Insurance & Actuarial Platform Architecture Manifest',
  'layers:',
  '  - name: policies-ts',
  '    globs: ["services/policies-ts/src/**"]',
  '    forbid_imports: ["**/claims-go/**", "**/actuarial-py/**", "**/fraud-rs/**"]',
  '  - name: claims-go',
  '    globs: ["services/claims-go/pkg/**"]',
  '    forbid_imports: ["**/policies-ts/**", "**/actuarial-py/**", "**/fraud-rs/**"]',
  '  - name: actuarial-py',
  '    globs: ["services/actuarial-py/actuarial/**"]',
  '    forbid_imports: ["**/policies-ts/**", "**/claims-go/**", "**/fraud-rs/**"]',
  '  - name: fraud-rs',
  '    globs: ["services/fraud-rs/src/**"]',
  '    forbid_imports: ["**/policies-ts/**", "**/claims-go/**", "**/actuarial-py/**"]',
  'public_api:',
  '  services/policies-ts/src/rating.ts: [computeBasePremium, applyUnderwritingFactors, quotePolicyPremium]',
  '  services/policies-ts/src/issue.ts: [validateIssuance, buildClaimHandoff, POLICY_CLAIM_CONTRACT]',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify(
  { name: 'insurance-actuarial-platform', private: true, type: 'module' },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/policies-ts/tests/**/*.test.ts', 'tests/integration/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const POLICIES_TSCONFIG_JSON = `${JSON.stringify(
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

// --- Language #1: policies-ts (TS + vitest) ---

const RATING_STUB_TS = [
  'export interface RiskProfile {',
  '  readonly policyId: string;',
  '  readonly sumInsuredCents: number;',
  '  readonly baseRateBps: number;',
  '  readonly ageLoadBps: number;',
  '  readonly territoryFactorPpm: number;',
  '  readonly deductibleCents: number;',
  '}',
  '',
  'export function computeBasePremium(_risk: RiskProfile): number {',
  '  return 0;',
  '}',
  '',
  'export function applyUnderwritingFactors(_basePremiumCents: number, _risk: RiskProfile): number {',
  '  return 0;',
  '}',
  '',
  'export function quotePolicyPremium(_risk: RiskProfile): number {',
  '  return -1;',
  '}',
  '',
].join('\n');

const RATING_IMPL_TS = [
  'export interface RiskProfile {',
  '  readonly policyId: string;',
  '  readonly sumInsuredCents: number;',
  '  readonly baseRateBps: number;',
  '  readonly ageLoadBps: number;',
  '  readonly territoryFactorPpm: number;',
  '  readonly deductibleCents: number;',
  '}',
  '',
  'export function computeBasePremium(risk: RiskProfile): number {',
  '  if (risk.sumInsuredCents <= 0 || risk.baseRateBps <= 0) {',
  '    return 0;',
  '  }',
  '  return Math.round((risk.sumInsuredCents * risk.baseRateBps) / 10_000);',
  '}',
  '',
  'export function applyUnderwritingFactors(basePremiumCents: number, risk: RiskProfile): number {',
  '  if (basePremiumCents <= 0) {',
  '    return 0;',
  '  }',
  '  const ageLoaded = (basePremiumCents * (10_000 + risk.ageLoadBps)) / 10_000;',
  '  const territorial = (ageLoaded * risk.territoryFactorPpm) / 1_000_000;',
  '  const rounded = Math.round(territorial);',
  '  const deductibleCredit = Math.min(rounded, Math.floor(risk.deductibleCents / 10));',
  '  return Math.max(0, rounded - deductibleCredit);',
  '}',
  '',
  'export function quotePolicyPremium(risk: RiskProfile): number {',
  '  return applyUnderwritingFactors(computeBasePremium(risk), risk);',
  '}',
  '',
].join('\n');

const RATING_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { applyUnderwritingFactors, computeBasePremium, quotePolicyPremium, type RiskProfile } from '../src/rating.ts';",
  '',
  'const BASE_RISK: RiskProfile = {',
  "  policyId: 'POL-0001',",
  '  sumInsuredCents: 10_000_000,',
  '  baseRateBps: 120,',
  '  ageLoadBps: 2_500,',
  '  territoryFactorPpm: 1_100_000,',
  '  deductibleCents: 50_000,',
  '};',
  '',
  "describe('policies-ts premium rating engine', () => {",
  "  it('computes base premium from sum insured and rate bps with zero guards', () => {",
  '    expect(computeBasePremium(BASE_RISK)).toBe(120_000);',
  '    expect(computeBasePremium({ ...BASE_RISK, sumInsuredCents: 0 })).toBe(0);',
  '    expect(computeBasePremium({ ...BASE_RISK, baseRateBps: -5 })).toBe(0);',
  '  });',
  '',
  "  it('applies age load, territory factor and capped deductible credit', () => {",
  '    expect(applyUnderwritingFactors(120_000, BASE_RISK)).toBe(160_000);',
  '    expect(applyUnderwritingFactors(0, BASE_RISK)).toBe(0);',
  '    expect(applyUnderwritingFactors(120_000, { ...BASE_RISK, deductibleCents: 2_000_000 })).toBe(0);',
  '  });',
  '',
  "  it('quotes end-to-end premium deterministically', () => {",
  '    expect(quotePolicyPremium(BASE_RISK)).toBe(160_000);',
  "    expect(quotePolicyPremium({ ...BASE_RISK, policyId: 'POL-0002' })).toBe(160_000);",
  '  });',
  '});',
  '',
].join('\n');

const ISSUE_STUB_TS = [
  "export const POLICY_CLAIM_CONTRACT = 'DRAFT-0';",
  '',
  'export interface IssuanceRequest {',
  '  readonly policyId: string;',
  '  readonly kycVerified: boolean;',
  '  readonly premiumPaidCents: number;',
  '  readonly quotedPremiumCents: number;',
  '  readonly territoryCode: string;',
  '  readonly sanctionedTerritories: readonly string[];',
  '}',
  '',
  'export function validateIssuance(_req: IssuanceRequest): boolean {',
  '  return false;',
  '}',
  '',
  'export interface ClaimHandoff {',
  '  readonly contractVersion: string;',
  '  readonly policyId: string;',
  '  readonly coverageCents: number;',
  '  readonly deductibleCents: number;',
  '  readonly maxClaimCents: number;',
  '}',
  '',
  'export function buildClaimHandoff(_policyId: string, _coverageCents: number, _deductibleCents: number): ClaimHandoff {',
  "  return { contractVersion: 'DRAFT-0', policyId: '', coverageCents: 0, deductibleCents: 0, maxClaimCents: -1 };",
  '}',
  '',
].join('\n');

const ISSUE_IMPL_TS = [
  "export const POLICY_CLAIM_CONTRACT = 'POLICY-CLAIM-2026.1';",
  '',
  'export interface IssuanceRequest {',
  '  readonly policyId: string;',
  '  readonly kycVerified: boolean;',
  '  readonly premiumPaidCents: number;',
  '  readonly quotedPremiumCents: number;',
  '  readonly territoryCode: string;',
  '  readonly sanctionedTerritories: readonly string[];',
  '}',
  '',
  'export function validateIssuance(req: IssuanceRequest): boolean {',
  '  if (!req.kycVerified) {',
  '    return false;',
  '  }',
  '  if (req.premiumPaidCents < req.quotedPremiumCents) {',
  '    return false;',
  '  }',
  '  if (req.sanctionedTerritories.includes(req.territoryCode)) {',
  '    return false;',
  '  }',
  '  return true;',
  '}',
  '',
  'export interface ClaimHandoff {',
  '  readonly contractVersion: string;',
  '  readonly policyId: string;',
  '  readonly coverageCents: number;',
  '  readonly deductibleCents: number;',
  '  readonly maxClaimCents: number;',
  '}',
  '',
  'export function buildClaimHandoff(policyId: string, coverageCents: number, deductibleCents: number): ClaimHandoff {',
  '  return {',
  '    contractVersion: POLICY_CLAIM_CONTRACT,',
  '    policyId,',
  '    coverageCents,',
  '    deductibleCents,',
  '    maxClaimCents: Math.max(0, coverageCents - deductibleCents),',
  '  };',
  '}',
  '',
].join('\n');

// --- Language #2: claims-go (real `go test -json`) ---

const GO_MOD = ['module berrycode.local/claims-go', '', 'go 1.21', ''].join('\n');

const GO_ADJUDICATE_STUB = [
  'package claims',
  '',
  '// ContractVersion is the shared policy -> claim handoff contract.',
  'const ContractVersion = "POLICY-CLAIM-2026.1"',
  '',
  'type ClaimRequest struct {',
  '\tPolicyID        string',
  '\tContractVersion string',
  '\tClaimedCents    int64',
  '\tCoverageCents   int64',
  '\tDeductibleCents int64',
  '\tFraudFlag       bool',
  '}',
  '',
  'type Decision struct {',
  '\tApproved    bool',
  '\tPayoutCents int64',
  '\tReason      string',
  '}',
  '',
  '// AdjudicateClaim (stub) ignores contract, deductible and fraud checks.',
  'func AdjudicateClaim(req ClaimRequest) Decision {',
  '\treturn Decision{Approved: true, PayoutCents: req.ClaimedCents, Reason: "APPROVED"}',
  '}',
  '',
].join('\n');

const GO_ADJUDICATE_IMPL = [
  'package claims',
  '',
  '// ContractVersion is the shared policy -> claim handoff contract.',
  'const ContractVersion = "POLICY-CLAIM-2026.1"',
  '',
  'type ClaimRequest struct {',
  '\tPolicyID        string',
  '\tContractVersion string',
  '\tClaimedCents    int64',
  '\tCoverageCents   int64',
  '\tDeductibleCents int64',
  '\tFraudFlag       bool',
  '}',
  '',
  'type Decision struct {',
  '\tApproved    bool',
  '\tPayoutCents int64',
  '\tReason      string',
  '}',
  '',
  '// AdjudicateClaim applies contract-version, fraud, deductible and coverage rules.',
  'func AdjudicateClaim(req ClaimRequest) Decision {',
  '\tif req.ContractVersion != ContractVersion {',
  '\t\treturn Decision{Approved: false, PayoutCents: 0, Reason: "STALE_CONTRACT"}',
  '\t}',
  '\tif req.FraudFlag {',
  '\t\treturn Decision{Approved: false, PayoutCents: 0, Reason: "FRAUD_HOLD"}',
  '\t}',
  '\tif req.ClaimedCents <= 0 {',
  '\t\treturn Decision{Approved: false, PayoutCents: 0, Reason: "INVALID_AMOUNT"}',
  '\t}',
  '\tpayout := req.ClaimedCents - req.DeductibleCents',
  '\tif payout <= 0 {',
  '\t\treturn Decision{Approved: true, PayoutCents: 0, Reason: "BELOW_DEDUCTIBLE"}',
  '\t}',
  '\tmaxPayout := req.CoverageCents - req.DeductibleCents',
  '\tif maxPayout < 0 {',
  '\t\tmaxPayout = 0',
  '\t}',
  '\tif payout > maxPayout {',
  '\t\tpayout = maxPayout',
  '\t}',
  '\treturn Decision{Approved: true, PayoutCents: payout, Reason: "APPROVED"}',
  '}',
  '',
].join('\n');

const GO_ADJUDICATE_TEST = [
  'package claims',
  '',
  'import "testing"',
  '',
  'func TestAdjudicateWithinCoverage(t *testing.T) {',
  '\td := AdjudicateClaim(ClaimRequest{PolicyID: "POL-1", ContractVersion: ContractVersion, ClaimedCents: 80_000, CoverageCents: 500_000, DeductibleCents: 50_000})',
  '\tif !d.Approved || d.PayoutCents != 30_000 || d.Reason != "APPROVED" {',
  '\t\tt.Fatalf("expected approved payout 30000, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestAdjudicateBelowDeductible(t *testing.T) {',
  '\td := AdjudicateClaim(ClaimRequest{PolicyID: "POL-2", ContractVersion: ContractVersion, ClaimedCents: 40_000, CoverageCents: 500_000, DeductibleCents: 50_000})',
  '\tif !d.Approved || d.PayoutCents != 0 || d.Reason != "BELOW_DEDUCTIBLE" {',
  '\t\tt.Fatalf("expected BELOW_DEDUCTIBLE zero payout, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestAdjudicateRejectsStaleContract(t *testing.T) {',
  '\td := AdjudicateClaim(ClaimRequest{PolicyID: "POL-3", ContractVersion: "POLICY-CLAIM-1999.9", ClaimedCents: 80_000, CoverageCents: 500_000, DeductibleCents: 50_000})',
  '\tif d.Approved || d.Reason != "STALE_CONTRACT" {',
  '\t\tt.Fatalf("expected STALE_CONTRACT rejection, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestAdjudicateFraudHold(t *testing.T) {',
  '\td := AdjudicateClaim(ClaimRequest{PolicyID: "POL-4", ContractVersion: ContractVersion, ClaimedCents: 80_000, CoverageCents: 500_000, DeductibleCents: 50_000, FraudFlag: true})',
  '\tif d.Approved || d.Reason != "FRAUD_HOLD" {',
  '\t\tt.Fatalf("expected FRAUD_HOLD rejection, got %+v", d)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: actuarial-py (real `unittest`) ---

const PY_RESERVES_STUB = [
  'def compute_development_factors(triangle):',
  '    return [1.0] * (len(triangle) - 1)',
  '',
  'def compute_ultimate_loss(triangle):',
  '    return 0.0',
  '',
  'def compute_ibnr_reserve(triangle):',
  '    return -1.0',
  '',
  'def compute_loss_ratio(ultimate_loss, earned_premium):',
  '    return 0.0',
  '',
].join('\n');

const PY_RESERVES_IMPL = [
  '"""Deterministic chain-ladder reserving for the actuarial triangle store."""',
  '',
  'def compute_development_factors(triangle):',
  '    n = len(triangle)',
  '    factors = []',
  '    for j in range(n - 1):',
  '        num = 0.0',
  '        den = 0.0',
  '        for i in range(n - 1 - j):',
  '            cur = triangle[i][j]',
  '            nxt = triangle[i][j + 1]',
  '            if cur is not None and nxt is not None and cur > 0:',
  '                num += nxt',
  '                den += cur',
  '        factors.append(num / den if den > 0 else 1.0)',
  '    return factors',
  '',
  'def _latest_paid(row):',
  '    latest = None',
  '    last_j = -1',
  '    for j, v in enumerate(row):',
  '        if v is not None:',
  '            latest = v',
  '            last_j = j',
  '    return latest, last_j',
  '',
  'def compute_ultimate_loss(triangle):',
  '    factors = compute_development_factors(triangle)',
  '    n = len(triangle)',
  '    total = 0.0',
  '    for row in triangle:',
  '        latest, last_j = _latest_paid(row)',
  '        if latest is None:',
  '            continue',
  '        proj = float(latest)',
  '        for j in range(last_j, n - 1):',
  '            proj *= factors[j]',
  '        total += proj',
  '    return round(total, 2)',
  '',
  'def compute_ibnr_reserve(triangle):',
  '    ultimate = compute_ultimate_loss(triangle)',
  '    paid = 0.0',
  '    for row in triangle:',
  '        latest, _ = _latest_paid(row)',
  '        if latest is not None:',
  '            paid += latest',
  '    return round(ultimate - paid, 2)',
  '',
  'def compute_loss_ratio(ultimate_loss, earned_premium):',
  '    if earned_premium <= 0:',
  '        return 0.0',
  '    return round(ultimate_loss / earned_premium, 4)',
  '',
].join('\n');

const PY_RESERVES_TEST = [
  'import unittest',
  'from actuarial.reserves import (',
  '    compute_development_factors,',
  '    compute_ibnr_reserve,',
  '    compute_loss_ratio,',
  '    compute_ultimate_loss,',
  ')',
  '',
  'TRIANGLE = [',
  '    [1000.0, 1500.0, 1800.0],',
  '    [1200.0, 1800.0, None],',
  '    [1400.0, None, None],',
  ']',
  '',
  'class TestActuarialReserves(unittest.TestCase):',
  '    def test_chain_ladder_development_factors(self):',
  '        factors = compute_development_factors(TRIANGLE)',
  '        self.assertEqual(len(factors), 2)',
  '        self.assertAlmostEqual(factors[0], 1.5, places=6)',
  '        self.assertAlmostEqual(factors[1], 1.2, places=6)',
  '',
  '    def test_ultimate_loss_and_ibnr(self):',
  '        self.assertAlmostEqual(compute_ultimate_loss(TRIANGLE), 6480.0, places=2)',
  '        self.assertAlmostEqual(compute_ibnr_reserve(TRIANGLE), 1480.0, places=2)',
  '',
  '    def test_loss_ratio(self):',
  '        self.assertAlmostEqual(compute_loss_ratio(6480.0, 10000.0), 0.648, places=4)',
  '        self.assertEqual(compute_loss_ratio(6480.0, 0.0), 0.0)',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// --- Language #4: fraud-rs (real `cargo-json`) ---

const RUST_CARGO_TOML = [
  '[package]',
  'name = "fraud-scoring"',
  'version = "0.1.0"',
  'edition = "2021"',
  '',
  '[lib]',
  'name = "fraud_scoring"',
  'path = "src/lib.rs"',
  '',
].join('\n');

const RUST_LIB_STUB = [
  '//! Fraud scoring stub (fails invariant tests until implemented).',
  '',
  'pub struct FraudSignals {',
  '    pub claim_velocity_30d: u32,',
  '    pub device_mismatch: bool,',
  '    pub night_submission: bool,',
  '    pub amount_cents: u64,',
  '}',
  '',
  'pub fn score_claim(_signals: &FraudSignals) -> u32 {',
  '    0',
  '}',
  '',
  'pub fn is_fraudulent(_signals: &FraudSignals, _threshold: u32) -> bool {',
  '    false',
  '}',
  '',
  'pub fn ring_velocity_score(_claimants: &[u32]) -> u32 {',
  '    0',
  '}',
  '',
].join('\n');

const RUST_LIB_IMPL = [
  '//! Deterministic fraud scoring engine for claims intake (no external crates).',
  '',
  'pub struct FraudSignals {',
  '    pub claim_velocity_30d: u32,',
  '    pub device_mismatch: bool,',
  '    pub night_submission: bool,',
  '    pub amount_cents: u64,',
  '}',
  '',
  'pub fn score_claim(signals: &FraudSignals) -> u32 {',
  '    let velocity = signals.claim_velocity_30d.wrapping_mul(17);',
  '    let device = if signals.device_mismatch { 23 } else { 0 };',
  '    let night = if signals.night_submission { 7 } else { 0 };',
  '    let amount = if signals.amount_cents > 5_000_000 { 31 } else { 0 };',
  '    velocity.wrapping_add(device).wrapping_add(night).wrapping_add(amount)',
  '}',
  '',
  'pub fn is_fraudulent(signals: &FraudSignals, threshold: u32) -> bool {',
  '    score_claim(signals) >= threshold',
  '}',
  '',
  'pub fn ring_velocity_score(claimants: &[u32]) -> u32 {',
  '    claimants.iter().fold(0u32, |acc, v| acc.wrapping_add(v.wrapping_mul(131)))',
  '}',
  '',
].join('\n');

const RUST_TESTS_MOD = [
  '#[cfg(test)]',
  'mod tests {',
  '    use super::*;',
  '',
  '    #[test]',
  '    fn score_claim_is_deterministic_and_weighted() {',
  '        let signals = FraudSignals { claim_velocity_30d: 3, device_mismatch: true, night_submission: true, amount_cents: 6_000_000 };',
  '        assert_eq!(score_claim(&signals), 112);',
  '    }',
  '',
  '    #[test]',
  '    fn threshold_gate_separates_fraud_from_clean() {',
  '        let hot = FraudSignals { claim_velocity_30d: 3, device_mismatch: true, night_submission: true, amount_cents: 6_000_000 };',
  '        let cold = FraudSignals { claim_velocity_30d: 0, device_mismatch: false, night_submission: false, amount_cents: 100 };',
  '        assert!(is_fraudulent(&hot, 60));',
  '        assert!(!is_fraudulent(&cold, 60));',
  '    }',
  '',
  '    #[test]',
  '    fn ring_velocity_score_folds_wrapping() {',
  '        assert_eq!(ring_velocity_score(&[1, 2]), 393);',
  '        assert_eq!(ring_velocity_score(&[]), 0);',
  '    }',
  '}',
  '',
].join('\n');

// --- Cross-unit deferred integration oracle (vitest, REQ-POLICY + REQ-CLAIM) ---

const E2E_POLICY_CLAIM_TEST_TS = [
  "import { readFileSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  "import { describe, expect, it } from 'vitest';",
  "import { quotePolicyPremium, type RiskProfile } from '../../services/policies-ts/src/rating.ts';",
  "import { buildClaimHandoff, POLICY_CLAIM_CONTRACT, validateIssuance } from '../../services/policies-ts/src/issue.ts';",
  '',
  'const RISK: RiskProfile = {',
  "  policyId: 'POL-E2E-1',",
  '  sumInsuredCents: 10_000_000,',
  '  baseRateBps: 120,',
  '  ageLoadBps: 2_500,',
  '  territoryFactorPpm: 1_100_000,',
  '  deductibleCents: 50_000,',
  '};',
  '',
  "describe('Cross-unit policy -> claim handoff (REQ-POLICY + REQ-CLAIM)', () => {",
  "  it('aligns the TS issuance contract version with the Go claims adjudicator', () => {",
  "    const goSrc = readFileSync(resolve(process.cwd(), 'services/claims-go/pkg/claims/adjudicate.go'), 'utf8');",
  '    expect(goSrc).toContain(`ContractVersion = "${POLICY_CLAIM_CONTRACT}"`);',
  "    expect(POLICY_CLAIM_CONTRACT).toBe('POLICY-CLAIM-2026.1');",
  '    const premium = quotePolicyPremium(RISK);',
  '    expect(premium).toBe(160_000);',
  "    expect(validateIssuance({ policyId: RISK.policyId, kycVerified: true, premiumPaidCents: premium, quotedPremiumCents: premium, territoryCode: 'US-CA', sanctionedTerritories: ['XX'] })).toBe(true);",
  "    expect(validateIssuance({ policyId: RISK.policyId, kycVerified: false, premiumPaidCents: premium, quotedPremiumCents: premium, territoryCode: 'US-CA', sanctionedTerritories: ['XX'] })).toBe(false);",
  '  });',
  '',
  "  it('builds a claim handoff whose arithmetic matches Go adjudication caps', () => {",
  '    const handoff = buildClaimHandoff(RISK.policyId, 10_000_000, 50_000);',
  '    expect(handoff.contractVersion).toBe(POLICY_CLAIM_CONTRACT);',
  '    expect(handoff.maxClaimCents).toBe(9_950_000);',
  '    const claimedCents = 80_000;',
  '    const payout = Math.max(0, Math.min(claimedCents - handoff.deductibleCents, handoff.maxClaimCents));',
  '    expect(payout).toBe(30_000);',
  "    expect(validateIssuance({ policyId: RISK.policyId, kycVerified: true, premiumPaidCents: 1, quotedPremiumCents: 160_000, territoryCode: 'US-CA', sanctionedTerritories: [] })).toBe(false);",
  '  });',
  '});',
  '',
].join('\n');

// ============================================================================
// 6,000+ File / 40-Commit Fast-Import Sandbox Builder (base + --reference work)
// ============================================================================

function buildInsuranceFileEntries(cargoTargetPosix, checkDocsContent, cargoLockContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', 'target/', '__pycache__/', '*.pyc', 'coverage/', '.env*', '.DS_Store', ''].join('\n'));
  // Real Curia check-docs.mjs + offline Cargo.lock seeded in commit 1 (bare base = pure object store)
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('services/fraud-rs/Cargo.lock', cargoLockContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Insurance & Actuarial Platform on Shared Object Store (Demo #53)\n');
  add(
    'AGENTS.md',
    [
      '# Insurance & Actuarial Platform Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/INSURANCE_ACTUARIAL_STANDARD.md',
    [
      '# Insurance & Actuarial Platform 4-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 4-language insurance architecture across the TypeScript policy underwriting & issuance engine (`services/policies-ts/`, vitest), the Go claims adjudicator (`services/claims-go/`, `go test -json`), the Python chain-ladder reserving library (`services/actuarial-py/`, `unittest`), and the Rust fraud scoring engine (`services/fraud-rs/`, `cargo-json`), plus the cross-unit policy -> claim handoff contract verified by a deferred integration oracle.',
      '',
    ].join('\n'),
  );

  // Language #1: policies-ts (1,454 files)
  add('services/policies-ts/tsconfig.json', POLICIES_TSCONFIG_JSON);
  add('services/policies-ts/src/rating.ts', RATING_STUB_TS);
  add('services/policies-ts/src/issue.ts', ISSUE_STUB_TS);
  add('services/policies-ts/tests/rating.test.ts', RATING_TEST_TS);
  for (let i = 1; i <= 1450; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/policies-ts/catalog/policy_form_${id}.json`,
      `{"formId":"PF-${id}","lineOfBusiness":"${['AUTO', 'HOME', 'LIFE', 'HEALTH'][i % 4]}","rev":1,"territoryRatingPpm":${900_000 + (i % 20) * 10_000}}\n`,
    );
  }

  // Language #2: claims-go (1,453 files)
  add('services/claims-go/go.mod', GO_MOD);
  add('services/claims-go/pkg/claims/adjudicate.go', GO_ADJUDICATE_STUB);
  add('services/claims-go/pkg/claims/adjudicate_test.go', GO_ADJUDICATE_TEST);
  for (let i = 1; i <= 1450; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/claims-go/intake/claim_form_${id}.json`,
      `{"formId":"CF-${id}","channel":"${['AGENT', 'DIRECT', 'BROKER', 'BANCASSURANCE'][i % 4]}","rev":1,"slaHours":${24 + (i % 5) * 12}}\n`,
    );
  }

  // Language #3: actuarial-py (1,453 files)
  add('services/actuarial-py/actuarial/__init__.py', '');
  add('services/actuarial-py/actuarial/reserves.py', PY_RESERVES_STUB);
  add('services/actuarial-py/tests/test_reserves.py', PY_RESERVES_TEST);
  for (let i = 1; i <= 1450; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/actuarial-py/triangles/lob_${id}.json`,
      `{"triangleId":"LOB-${id}","accidentYears":${5 + (i % 4)},"developmentPeriods":${5 + (i % 4)},"tailFactorBps":${10_100 + (i % 30)}}\n`,
    );
  }

  // Language #4: fraud-rs (1,453 files)
  add('services/fraud-rs/Cargo.toml', RUST_CARGO_TOML);
  add('services/fraud-rs/.cargo/config.toml', ['[build]', `target-dir = "${cargoTargetPosix}"`, ''].join('\n'));
  add('services/fraud-rs/src/lib.rs', `${RUST_LIB_STUB}${RUST_TESTS_MOD}`);
  for (let i = 1; i <= 1450; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/fraud-rs/rules/rule_${id}.json`,
      `{"ruleId":"FR-${id}","weight":${5 + (i % 40)},"velocityWindowDays":${7 + (i % 24)}}\n`,
    );
  }

  // Cross-unit integration test + reinsurance treaties (251 files -> 6,071+ tracked)
  add('tests/integration/policy-claim-e2e.test.ts', E2E_POLICY_CLAIM_TEST_TS);
  for (let i = 1; i <= 250; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `reinsurance/treaty_${id}.json`,
      `{"treatyId":"QS-${id}","quotaShareBps":${1_000 + (i % 8) * 500},"cedingCommissionBps":${2_500 + (i % 6) * 100}}\n`,
    );
  }

  return entries;
}

/**
 * Fast-import stream: commit 1 seeds every file (incl. real Curia check-docs.mjs
 * + offline Cargo.lock); commits 2..40 refresh catalog forms (39 revision
 * commits) -> exactly 40 commits for the commit-graph, all via fast-import so
 * the bare base never needs a worktree checkout.
 */
function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_800_000;
  const author = (epoch) => `author Insurance Actuarial Bot <actuarial@berrycode.local> ${epoch} +0000\ncommitter Insurance Actuarial Bot <actuarial@berrycode.local> ${epoch} +0000\n`;
  const message = (text) => {
    const msg = Buffer.from(`${text}\n`, 'utf8');
    pushStr(`data ${msg.length}\n`);
    chunks.push(msg);
  };
  const putFiles = (files) => {
    for (const [relPath, buf, mode] of files) {
      pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
      chunks.push(buf);
      pushStr('\n');
    }
  };

  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(author(baseEpoch));
  message('feat(insurance): seed 6,000+ file insurance & actuarial platform on shared object store');
  putFiles(entries);

  const byPath = new Map(entries.map((e) => [e[0], e]));
  for (let c = 2; c <= 40; c += 1) {
    pushStr(`\ncommit refs/heads/main\nmark :${c}\n`);
    pushStr(author(baseEpoch + c * 3600));
    message(`chore(catalog): refresh policy/claim forms rev ${c}`);
    // fast-import grammar: `from` follows the commit-message `data` block
    pushStr(`from :${c - 1}\n`);
    const idx = ((c * 7) % 1450) + 1;
    const id = String(idx).padStart(4, '0');
    const policyRel = `services/policies-ts/catalog/policy_form_${id}.json`;
    const claimRel = `services/claims-go/intake/claim_form_${id}.json`;
    const policyEntry = byPath.get(policyRel);
    const claimEntry = byPath.get(claimRel);
    const policyJson = JSON.parse(policyEntry[1].toString('utf8'));
    const claimJson = JSON.parse(claimEntry[1].toString('utf8'));
    policyJson.rev = c;
    claimJson.rev = c;
    putFiles([
      [policyRel, Buffer.from(`${JSON.stringify(policyJson)}\n`, 'utf8'), '100644'],
      [claimRel, Buffer.from(`${JSON.stringify(claimJson)}\n`, 'utf8'), '100644'],
    ]);
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createInsuranceSandbox(cargoInfo) {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-insurance-demo53-')));
  try {
    const baseRoot = join(root, 'base-repo');
    const workRoot = join(root, 'work-clone');
    const dshHome = join(root, 'dsh-home');
    const cargoTargetDir = join(root, 'cargo-target');
    const parkedPacksDir = join(root, 'parked-work-packs');
    for (const dir of [baseRoot, dshHome, cargoTargetDir, parkedPacksDir]) {
      mkdirSync(dir, { recursive: true });
    }

    // Base is a BARE shared object store (no worktree checkout needed)
    gitSync(baseRoot, ['init', '--bare', '-b', 'main']);

    // Pre-generate the offline Cargo.lock in a scratch crate so `cargo test` never dirties the work clone
    let cargoLockContent = '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "fraud-scoring"\nversion = "0.1.0"\n';
    if (cargoInfo) {
      const lockScratch = join(root, 'cargo-lock-scratch');
      mkdirSync(lockScratch, { recursive: true });
      writeFileSync(join(lockScratch, 'Cargo.toml'), RUST_CARGO_TOML, 'utf8');
      const genLock = spawnSync(join(cargoInfo.binDir, 'cargo'), ['generate-lockfile', '--offline'], {
        cwd: lockScratch,
        env: {
          ...process.env,
          PATH: `${cargoInfo.binDir}${delimiter}${process.env.PATH ?? ''}`,
          CARGO_TARGET_DIR: cargoTargetDir,
        },
        encoding: 'utf8',
        timeout: 20_000,
      });
      if (genLock.status === 0 && existsSync(join(lockScratch, 'Cargo.lock'))) {
        cargoLockContent = readFileSync(join(lockScratch, 'Cargo.lock'), 'utf8');
      }
    }

    const cargoTargetPosix = cargoTargetDir.replace(/\\/g, '/');
    const entries = buildInsuranceFileEntries(cargoTargetPosix, readFileSync(CHECK_DOCS_SRC, 'utf8'), cargoLockContent);
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: baseRoot,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);

    // Pack the base object store so the --reference clone hardlinks ONE shared pack
    const repackT0 = performance.now();
    gitSync(baseRoot, ['repack', '-a', '-d', '-q']);
    const repackMs = Math.round(performance.now() - repackT0);
    const baseSeedInventory = captureObjectInventory(baseRoot, true);
    assert.equal(baseSeedInventory.loose, 0, 'Base must be fully packed after repack -a -d');
    assert.ok(baseSeedInventory.packs.length >= 1, 'Base must own at least one pack');

    // Probe: the literal `--dissociate=false` spelling is rejected by git parse-options
    const badClone = gitProbe(root, ['clone', '--reference', baseRoot, '--dissociate=false', baseRoot, join(root, 'bad-clone')]);
    assert.notEqual(badClone.status, 0, 'git must reject --dissociate=false (boolean option takes no value)');
    assert.ok(badClone.stderr.includes('dissociate'), `Expected dissociate parse error, got: ${badClone.stderr}`);
    assert.equal(existsSync(join(root, 'bad-clone')), false);

    // Real work clone: --reference + --no-dissociate (semantic dissociate=false)
    gitSync(root, ['clone', '--reference', baseRoot, '--no-dissociate', baseRoot, workRoot]);
    const alternatesPath = join(workRoot, '.git/objects/info/alternates');
    assert.ok(existsSync(alternatesPath), 'Work clone must have objects/info/alternates');
    const alternatesOriginal = readFileSync(alternatesPath, 'utf8');
    assert.equal(alternatesOriginal.trim(), realpathSync(join(baseRoot, 'objects')), 'alternates must point at the BARE BASE object store');

    // Symlink gitignored node_modules/.bin/tsc for real `tsc -p ... --noEmit` analyzers
    const binDir = join(workRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(workRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 6000, `Expected >= 6000 tracked files, got ${trackedFiles.length}`);
    const commitCount = Number(gitSync(workRoot, ['rev-list', '--count', 'HEAD']));
    assert.equal(commitCount, 40, `Expected exactly 40 commits, got ${commitCount}`);

    return {
      root,
      baseRoot,
      workRoot,
      dshHome,
      cargoTargetDir,
      parkedPacksDir,
      alternatesPath,
      alternatesOriginal,
      baseSeedInventory,
      trackedCount: trackedFiles.length,
      commitCount,
      seedMs,
      repackMs,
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
  const cargoInfo = detectToolchain('cargo', ['--version'], [join(homedir(), '.cargo', 'bin'), '/opt/homebrew/bin']);
  assert.ok(pyInfo, 'Real `python3` toolchain is required for Stage 3 actuarial unittest');
  assert.ok(goInfo, 'Real `go` toolchain is required for Stage 3 claims go test -json');

  const exposedBugs = [];
  const sandbox = createInsuranceSandbox(cargoInfo);
  const {
    root, baseRoot, workRoot, dshHome, cargoTargetDir, parkedPacksDir,
    alternatesPath, alternatesOriginal, baseSeedInventory, trackedCount, commitCount, seedMs, repackMs,
  } = sandbox;
  const initialWorkHead = gitSync(workRoot, ['rev-parse', 'HEAD']);

  const ratingRel = 'services/policies-ts/src/rating.ts';
  const issueRel = 'services/policies-ts/src/issue.ts';
  const adjudicateRel = 'services/claims-go/pkg/claims/adjudicate.go';
  const reservesRel = 'services/actuarial-py/actuarial/reserves.py';
  const fraudRel = 'services/fraud-rs/src/lib.rs';
  const e2eRel = 'tests/integration/policy-claim-e2e.test.ts';

  const savedEnv = {
    PATH: process.env.PATH,
    CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR,
    GOTOOLCHAIN: process.env.GOTOOLCHAIN,
    GOPROXY: process.env.GOPROXY,
    CGO_ENABLED: process.env.CGO_ENABLED,
  };
  let hostMain = null;

  try {
    const pathPrefix = [goInfo.binDir, ...(cargoInfo ? [cargoInfo.binDir] : []), pyInfo.binDir];
    process.env.PATH = `${pathPrefix.join(delimiter)}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.CARGO_TARGET_DIR = cargoTargetDir;
    process.env.GOTOOLCHAIN = 'local';
    process.env.GOPROXY = 'off';
    process.env.CGO_ENABLED = '0';

    console.log(
      'Large-Project Demo #53: 6,000-File Insurance & Actuarial Platform on Shared Object Store (git clone --reference alternates + multi-pack-index + commit-graph)',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(
      `Toolchains     : node=${process.version} | go=${goInfo.version} | cargo=${cargoInfo ? cargoInfo.version : 'shim(cargo-json)'} | python3=${pyInfo.version}`,
    );
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Base Repo : ${baseRoot}`);
    console.log(`Temp Work Clone: ${workRoot}`);
    console.log(`External DSH   : ${dshHome}`);

    // ========================================================================
    // Stage 1 — Alternates Boot: --reference Clone + W13 alternates Tamper Guard
    // ========================================================================
    stage(
      1,
      'Alternates Boot: --reference Clone + W13 objects/info/alternates Tamper Guard (legit ACCEPTS / hostile CONTROL_PLANE_TAMPERED)',
    );

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 6000) | commits=${commitCount} | fast-import=${(seedMs).toFixed(1)}ms | baseRepack=${(repackMs).toFixed(1)}ms`,
    );
    console.log(
      'dissociateProbe: git clone --dissociate=false -> REJECTED(option takes no value) | using --reference --no-dissociate (semantic false)',
    );

    const cpStart = performance.now();
    const cpWork = await verifyGitControlPlane(workRoot);
    const cpMs = Number((performance.now() - cpStart).toFixed(2));
    assert.equal(cpWork.ok, true, `W13 guard REJECTED a legitimate --reference clone: ${cpWork.detail}`);

    // Park the work-local hardlinked packs -> objects live ONLY in the EXTERNAL base alternate
    const workPackDir = join(workRoot, '.git/objects/pack');
    const parkedFiles = readdirSync(workPackDir).filter((f) => f.startsWith('pack-'));
    assert.ok(parkedFiles.length >= 3, 'Expected hardlinked pack files in work clone');
    for (const f of parkedFiles) renameSync(join(workPackDir, f), join(parkedPacksDir, f));

    const countObjects = gitSync(workRoot, ['count-objects', '-v']);
    assert.ok(/^packs: 0$/m.test(countObjects), `Expected 0 local packs, got: ${countObjects}`);
    assert.ok(/^in-pack: 0$/m.test(countObjects), `Expected 0 in-pack objects, got: ${countObjects}`);
    const pureLog = gitSync(workRoot, ['log', '--oneline']).split('\n').filter(Boolean);
    assert.equal(pureLog.length, commitCount, 'Full 40-commit history must resolve via EXTERNAL alternate');
    const sampleBlob = gitSync(workRoot, ['cat-file', 'blob', `HEAD:${ratingRel}`]);
    assert.ok(sampleBlob.includes('computeBasePremium'), 'cat-file must resolve blobs from the base alternate');
    const cpPure = await verifyGitControlPlane(workRoot);
    assert.equal(cpPure.ok, true, `Control plane must accept pure-alternate clone: ${cpPure.detail}`);
    assert.equal(cpPure.digest, cpWork.digest, 'Parking local packs must not change the control-plane digest');

    // Hostile alternates repoint -> /tmp/evil-objects MUST be caught by the W13 digest guard
    const engine = new GitWorkspaceEngine({ dshHome });
    const snap1 = await engine.capturePreDispatchSnapshot(workRoot, [issueRel]);
    writeFileSync(alternatesPath, '/tmp/evil-objects\n', 'utf8');
    const hostile = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snap1,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(hostile.ok, false, 'Hostile alternates repoint must fail reconciliation');
    assert.equal(hostile.violationCode, 'CONTROL_PLANE_TAMPERED');
    assert.equal(hostile.controlPlaneTampered, true);
    writeFileSync(alternatesPath, alternatesOriginal, 'utf8');
    const restored = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snap1,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(restored.ok, true, `Byte-exact alternates restore must reconcile clean: ${restored.detail}`);

    console.log(
      `Alternates boot: alternates=<base>/objects | W13 verifyGitControlPlane=ACCEPTS(ok=true) | pureAlternate(packs=0,in-pack=0,log=${commitCount}commits)=PASS | cp=${(cpMs).toFixed(1)}ms`,
    );
    console.log(
      'Hostile alternates: repoint -> /tmp/evil-objects -> CONTROL_PLANE_TAMPERED(digestChanged=true) | byteExactRestore=PASS',
    );

    // ========================================================================
    // Stage 2 — midx + commit-graph (BOTH repos) + O(dirty) + Atomic cat-file
    //           Rollback via EXTERNAL Alternate + Corruption Behavior Probes
    // ========================================================================
    stage(
      2,
      'midx + commit-graph in BOTH Repos + O(dirty) + Atomic cat-file Rollback via EXTERNAL Alternate + Corruption Behavior Probes',
    );

    // 2a. O(dirty) snapshot + reconcile benchmark on 6,000+ files (pure-alternate mode)
    const dirtyTargets = Array.from({ length: 50 }, (_, idx) => {
      const id = String(idx + 1).padStart(4, '0');
      return `services/policies-ts/catalog/policy_form_${id}.json`;
    });
    const dirtyOriginals = new Map(dirtyTargets.map((rel) => [rel, readFileSync(join(workRoot, rel), 'utf8')]));
    const dirtySamples = [];
    for (let iter = 0; iter < 5; iter += 1) {
      const snap = await engine.capturePreDispatchSnapshot(workRoot, [issueRel]);
      for (const rel of dirtyTargets) {
        writeFileSync(join(workRoot, rel), `${dirtyOriginals.get(rel).trimEnd()}\n// bench-iter-${iter}\n`, 'utf8');
      }
      const tIter = performance.now();
      const rec = await engine.reconcilePostDispatch({
        repoRoot: workRoot,
        snapshot: snap,
        allowedWriteGlobs: ['services/policies-ts/catalog/**'],
        lockedPaths: [issueRel],
        forbiddenGlobs: [],
      });
      dirtySamples.push(performance.now() - tIter);
      assert.equal(rec.ok, true, `Expected authorized dirty reconcile PASS, got: ${rec.detail}`);
      assert.equal(rec.changedPaths.length, 50);
    }
    for (const [rel, orig] of dirtyOriginals) writeFileSync(join(workRoot, rel), orig, 'utf8');
    const medianDirtyMs = Number(median(dirtySamples).toFixed(2));
    assert.ok(medianDirtyMs < perfBudget(5000), `Expected O(dirty) median < 5000ms, got ${medianDirtyMs}ms`);
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'Repo must be clean after O(dirty) benchmark');

    // 2b. Atomic cat-file rollback: blobs exist ONLY in the base pack (external alternate)
    const issueOriginal = readFileSync(join(workRoot, issueRel), 'utf8');
    const adjudicateOriginal = readFileSync(join(workRoot, adjudicateRel), 'utf8');
    const snap2 = await engine.capturePreDispatchSnapshot(workRoot, [issueRel]);
    writeFileSync(join(workRoot, issueRel), '// TAMPERED locked issuance guard\nexport const x = 1;\n', 'utf8');
    writeFileSync(join(workRoot, adjudicateRel), '// TAMPERED out-of-lease claims adjudicator\n', 'utf8');
    const rb = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snap2,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(rb.ok, false, 'Unauthorized edits must fail reconciliation');
    assert.equal(rb.violationCode, 'FIREWALL_BLOCKED');
    assert.equal(rb.detail?.includes('rollback failed') ?? false, false, `Unexpected rollback failure: ${rb.detail}`);
    assert.deepEqual(rb.rolledBackPaths, [adjudicateRel, issueRel]);
    assert.equal(readFileSync(join(workRoot, issueRel), 'utf8'), issueOriginal, 'Locked file must be byte-restored via cat-file');
    assert.equal(readFileSync(join(workRoot, adjudicateRel), 'utf8'), adjudicateOriginal, 'Out-of-lease file must be byte-restored via cat-file');
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'cat-file rollback must leave git status clean');
    const workObjectsAfterRb = gitSync(workRoot, ['count-objects', '-v']);
    assert.ok(/^count: 0$/m.test(workObjectsAfterRb) && /^in-pack: 0$/m.test(workObjectsAfterRb), 'Work clone must still own ZERO local objects');

    // 2c. Restore hardlinked packs, then midx + commit-graph in BOTH repos
    for (const f of readdirSync(parkedPacksDir)) renameSync(join(parkedPacksDir, f), join(workPackDir, f));
    gitSync(baseRoot, ['multi-pack-index', 'write']);
    gitSync(workRoot, ['multi-pack-index', 'write']);
    gitSync(baseRoot, ['commit-graph', 'write', '--reachable']);
    gitSync(workRoot, ['commit-graph', 'write', '--reachable']);
    const baseMidxPath = join(baseRoot, 'objects/pack/multi-pack-index');
    const workMidxPath = join(workRoot, '.git/objects/pack/multi-pack-index');
    const baseCgPath = join(baseRoot, 'objects/info/commit-graph');
    const workCgPath = join(workRoot, '.git/objects/info/commit-graph');
    for (const p of [baseMidxPath, workMidxPath, baseCgPath, workCgPath]) {
      assert.ok(existsSync(p), `Missing midx/commit-graph file: ${p}`);
    }
    gitSync(baseRoot, ['multi-pack-index', 'verify']);
    gitSync(workRoot, ['multi-pack-index', 'verify']);
    // The W13 control-plane guard applies to the WORK clone (it has .git/index/alternates);
    // the bare base is a pure object store whose integrity is proven by the inventory audit.
    const cpWork2 = await verifyGitControlPlane(workRoot);
    assert.equal(cpWork2.ok, true, `Work control plane invalid with midx+graph: ${cpWork2.detail}`);
    const snapSanity = await engine.capturePreDispatchSnapshot(workRoot, [issueRel]);
    const recSanity = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snapSanity,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(recSanity.ok, true, `scanIndexClean + reconcile must pass with midx+commit-graph: ${recSanity.detail}`);

    // 2d. Commit-graph byte corruption: W13 digest MUST change and reconcile MUST fail closed
    //     (wave85 fix: objects/info/commit-graph + objects/pack/multi-pack-index are now covered).
    //     Git's OWN chunk-dependent behavior is unchanged (by-design Git characterization):
    //       - fanout byte     -> git log exit=0 WITH diagnostics (silent fallback to loose/pack traversal)
    //       - CDAT parent-position byte -> git log FATAL exit=128 (DoS until regenerated)
    //       - checksum byte   -> git log exit=0 with EMPTY stderr (fully silent ignore)
    //     Only `git commit-graph verify` flags it natively — hence the W13 digest must cover the file.
    const cgOriginal = readFileSync(workCgPath);
    const snap3 = await engine.capturePreDispatchSnapshot(workRoot, [issueRel]);
    const corruptCgByte = (offset) => {
      chmodSync(workCgPath, 0o644);
      const bad = Buffer.from(cgOriginal);
      bad[offset] ^= 0xff;
      writeFileSync(workCgPath, bad);
    };
    const regenerateCg = () => {
      gitSync(workRoot, ['commit-graph', 'write', '--reachable']);
      assert.ok(readFileSync(workCgPath).equals(cgOriginal), 'Regenerated commit-graph must be byte-identical');
    };

    // (i) fanout-region corruption -> W13 digest CHANGED + CONTROL_PLANE_TAMPERED; git itself still silently falls back
    corruptCgByte(646);
    const cpCgCorrupt = await verifyGitControlPlane(workRoot);
    assert.equal(cpCgCorrupt.ok, true);
    assert.notEqual(cpCgCorrupt.digest, snap3.controlPlaneDigest, 'commit-graph bytes MUST be covered by the W13 digest');
    const recCgCorrupt = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snap3,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(recCgCorrupt.ok, false);
    assert.equal(recCgCorrupt.controlPlaneTampered, true, 'commit-graph corruption MUST be reported as control-plane tamper');
    assert.equal(recCgCorrupt.violationCode, 'CONTROL_PLANE_TAMPERED');
    const cgFanoutLog = gitProbe(workRoot, ['log', '--oneline']);
    assert.equal(cgFanoutLog.status, 0, 'git log must silently fall back on fanout corruption');
    assert.ok(cgFanoutLog.stderr.includes('commit-graph'), `Expected git commit-graph fallback diagnostics, got: ${cgFanoutLog.stderr}`);
    assert.notEqual(gitProbe(workRoot, ['commit-graph', 'verify']).status, 0, 'git commit-graph verify must flag fanout corruption');
    regenerateCg();
    assert.equal((await verifyGitControlPlane(workRoot)).digest, snap3.controlPlaneDigest, 'byte-identical regeneration must restore the digest (no false tamper)');

    // (ii) commit-data (CDAT) parent-position corruption -> FATAL git DoS, now CAUGHT as control-plane tamper.
    //      Deterministically target the first commit's parent-1 position via the chunk lookup table
    //      (mid-file bytes can land in the fanout/OIDL chunks, whose git fallback is silent, not FATAL).
    const cdatIdx = cgOriginal.indexOf(Buffer.from('CDAT', 'ascii'));
    assert.ok(cdatIdx >= 0, 'commit-graph must contain a CDAT chunk');
    const cdatOffset = Number(cgOriginal.readBigUInt64BE(cdatIdx + 4));
    corruptCgByte(cdatOffset + 20); // skip the 20-byte root-tree OID -> high byte of parent-1 position
    const cpCgData = await verifyGitControlPlane(workRoot);
    assert.equal(cpCgData.ok, true);
    assert.notEqual(cpCgData.digest, snap3.controlPlaneDigest);
    const cgDataLog = gitProbe(workRoot, ['log', '--oneline']);
    assert.equal(cgDataLog.status, 128, 'commit-data corruption must be FATAL to git log');
    assert.notEqual(gitProbe(workRoot, ['commit-graph', 'verify']).status, 0);
    regenerateCg();

    // (iii) trailing-checksum corruption -> fully silent ignore (empty stderr), now CAUGHT by the digest
    corruptCgByte(cgOriginal.length - 1);
    const cpCgSum = await verifyGitControlPlane(workRoot);
    assert.equal(cpCgSum.ok, true);
    assert.notEqual(cpCgSum.digest, snap3.controlPlaneDigest);
    const cgSumLog = gitProbe(workRoot, ['log', '--oneline']);
    assert.equal(cgSumLog.status, 0, 'checksum corruption must be silently ignored by git log');
    assert.equal(cgSumLog.stderr.trim(), '', 'checksum corruption produces ZERO git diagnostics');
    assert.notEqual(gitProbe(workRoot, ['commit-graph', 'verify']).status, 0);
    regenerateCg();
    assert.equal((await verifyGitControlPlane(workRoot)).digest, snap3.controlPlaneDigest, 'digest must be fully restored after regeneration');

    // 2e. midx byte corruption: fatal git DoS, now COVERED by the W13 digest (wave85 fix).
    //     Target the OID fanout chunk ('OIDF') deterministically by parsing its
    //     big-endian data offset from the chunk lookup table (mid-file bytes can
    //     land in unvalidated chunks and be silently ignored).
    const midxOriginal = readFileSync(workMidxPath);
    const oidfIdx = midxOriginal.indexOf(Buffer.from('OIDF', 'ascii'));
    assert.ok(oidfIdx >= 0, 'midx must contain an OIDF chunk');
    const fanoutOffset = Number(midxOriginal.readBigUInt64BE(oidfIdx + 4));
    chmodSync(workMidxPath, 0o644);
    const midxBad = Buffer.from(midxOriginal);
    midxBad[fanoutOffset + 800] ^= 0xff;
    writeFileSync(workMidxPath, midxBad);
    const cpMidxCorrupt = await verifyGitControlPlane(workRoot);
    assert.equal(cpMidxCorrupt.ok, true);
    assert.notEqual(cpMidxCorrupt.digest, snap3.controlPlaneDigest, 'midx bytes MUST be covered by the W13 digest');
    const recMidxCorrupt = await engine.reconcilePostDispatch({
      repoRoot: workRoot,
      snapshot: snap3,
      allowedWriteGlobs: ['reinsurance/**'],
      lockedPaths: [issueRel],
      forbiddenGlobs: [],
    });
    assert.equal(recMidxCorrupt.ok, false);
    assert.equal(recMidxCorrupt.controlPlaneTampered, true, 'midx corruption MUST fail closed as control-plane tamper');
    assert.equal(recMidxCorrupt.violationCode, 'CONTROL_PLANE_TAMPERED');
    const midxLogProbe = gitProbe(workRoot, ['log', '--oneline']);
    assert.equal(midxLogProbe.status, 128, 'Corrupt midx OID fanout must be FATAL to git log');
    assert.ok(midxLogProbe.stderr.includes('fanout'), `Expected midx fanout fatal diagnostics, got: ${midxLogProbe.stderr}`);
    rmSync(workMidxPath);
    gitSync(workRoot, ['multi-pack-index', 'write']);
    gitSync(workRoot, ['multi-pack-index', 'verify']);
    assert.ok(readFileSync(workMidxPath).equals(midxOriginal), 'midx rm+rewrite must be byte-identical over the same packs');
    assert.equal((await verifyGitControlPlane(workRoot)).digest, snap3.controlPlaneDigest, 'midx rewrite must restore the digest (no false tamper)');
    assert.equal(gitProbe(workRoot, ['log', '--oneline']).status, 0, 'midx rm+rewrite must recover git');
    assert.equal(gitSyncRaw(workRoot, ['status', '--porcelain']).trim(), '', 'Work repo must be clean entering Stage 3');

    const baseFullInventory = captureObjectInventory(baseRoot, true);

    console.log(
      `O(dirty) bench : median=${(medianDirtyMs).toFixed(1)}ms (50 dirty / ${trackedCount} files, pure-alternate) | reconciles=5/5`,
    );
    console.log(
      'AtomicCatFileRB: blobsOnlyInBasePack(workObjects=0) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2 | gitStatus=CLEAN',
    );
    console.log(
      'midx+graph     : base(midx=OK,graph=OK) work(midx=OK,graph=OK) | multi-pack-index verify=PASS(both) | cp=PASS(work)',
    );
    console.log(
      'commit-graph tamper: byteCorrupt(fanout|data|checksum) -> W13 digest CHANGED(COVERED)+CONTROL_PLANE_TAMPERED | fanout+checksum: gitLog exit=0 silent-fallback | data: gitLog FATAL(128) | verify exit!=0 | regenerate=byte-identical+digest-RESTORED',
    );
    console.log(
      'midx tamper    : byteCorrupt -> gitLog FATAL(exit=128) | W13 digest CHANGED(COVERED)+CONTROL_PLANE_TAMPERED | rm+rewrite=RECOVERED(byte-identical+digest-RESTORED)',
    );

    // ========================================================================
    // Stage 3 — 4-Language Built-In Oracles + Cross-Unit Deferred Integration
    //           Oracle -> P1-P4 Closeout (0 custom verifiers)
    // ========================================================================
    stage(
      3,
      '4-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest + Rust cargo-json) + Cross-Unit Deferred Integration Oracle -> P1-P4 Closeout',
    );

    // Built-in oracle argv validation + machine-report augmentation sanity
    assert.deepEqual(validateOracleArgv([VITEST_BIN, 'run', 'services/policies-ts/tests/rating.test.ts']), { ok: true, framework: 'vitest' });
    assert.deepEqual(validateOracleArgv(['go', 'test', '-json', './...']), { ok: true, framework: 'go' });
    assert.deepEqual(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']), { ok: true, framework: 'unittest' });
    assert.deepEqual(validateOracleArgv(['cargo', 'test', '--quiet']), { ok: true, framework: 'cargo' });
    const goAug = augmentWithMachineReport(['go', 'test', './...'], 'go', join(root, 'go-rep'));
    assert.deepEqual(goAug.argv, ['go', 'test', '-json', './...']);
    assert.equal(goAug.reportFormat, 'go-json');
    const cargoAug = augmentWithMachineReport(['cargo', 'test', '--quiet'], 'cargo', join(root, 'cargo-rep'));
    assert.deepEqual(cargoAug.argv, ['cargo', 'test', '--quiet', '--message-format=json']);
    assert.equal(cargoAug.reportFormat, 'cargo-json');
    assert.deepEqual(
      parseMachineReport('go-json', '{"Action":"pass","Test":"TestAdjudicateWithinCoverage"}\n{"Action":"pass","Test":"TestAdjudicateFraudHold"}\n'),
      { passed: 2, failed: 0, skipped: 0 },
    );

    hostMain = createIsolatedDshHost('main', dshHome);
    const service = await hostMain.mountBuiltHost(hostModMain, { dshHome });
    const agent = {
      id: 'agent-insurance-main',
      sessionId: 'sess-insurance-main',
      workspaceRoot: workRoot,
      cwd: workRoot,
    };
    hostMain.registerAgent(agent);

    const startRes = await hostMain.runCommand(
      'ultracode',
      'Deliver the 4-language insurance & actuarial stack: TS policy rating/issuance, Go claims adjudication, Python chain-ladder reserving, Rust fraud scoring, with a deferred cross-unit policy->claim integration oracle',
      agent,
    );
    assert.ok(typeof startRes === 'string' || startRes?.ok === true, `Stage 3 /ultracode failed: ${JSON.stringify(startRes)}`);

    const state = hostMain.getState();
    const binding = state.sessionToRun.get(agent.sessionId);
    assert.ok(binding, 'Expected active run binding');
    const runId = binding.runId;
    const store = state.stores.get(workRoot);
    assert.ok(store, 'Expected SqliteStateStore for work clone');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `SQLite DB must reside under external DSH_HOME: ${dbPath}`);

    hostMain.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, hostMain.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pf-ins-1', toolName: 'read', payload: { callId: 'pf1' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pf-ins-2', toolName: 'grep', payload: { callId: 'pf2' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pf-ins-3', toolName: 'glob', payload: { callId: 'pf3' } });
      return {
        id: 'wf-preflight-insurance-53',
        agentsStarted: 3,
        result: Promise.resolve({
          codebaseSummary: '6,000+ file Insurance & Actuarial Platform on a shared object store (TS policies, Go claims, Python actuarial, Rust fraud).',
          autoResolvedDecisions: [
            {
              topic: 'Built-In 4-Language Oracles + Deferred Integration',
              decision: 'Use 0 custom verifiers: vitest + go test -json + unittest + cargo-json, with orc-e2e-policy-claim deferred until both REQ-POLICY siblings and REQ-CLAIM finish',
              evidence: 'docs/INSURANCE_ACTUARIAL_STANDARD.md:1',
            },
          ],
          blockingQuestions: [],
          suggestedReqs: [
            { id: 'REQ-POLICY', kind: 'REQ', statement: 'Implement TS premium rating (u-policy-a) and policy issuance handoff (u-policy-b)', source: 'objective' },
            { id: 'REQ-CLAIM', kind: 'REQ', statement: 'Implement Go claims adjudicator verified by go test -json', source: 'objective' },
            { id: 'REQ-ACTUARIAL', kind: 'REQ', statement: 'Implement Python chain-ladder reserving verified by unittest', source: 'objective' },
            { id: 'REQ-FRAUD', kind: 'REQ', statement: 'Implement Rust fraud scoring verified by cargo-json', source: 'objective' },
          ],
        }),
      };
    });

    assert.equal(parseJson(await hostMain.callBerryTool('berry_plan', { action: 'preflight' }, agent)).ok, true);
    assert.equal(parseJson(await hostMain.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, agent)).ok, true);

    const lockRes = parseJson(
      await hostMain.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-POLICY', kind: 'REQ', statement: 'Implement TS premium rating in services/policies-ts/src/rating.ts and issuance handoff in services/policies-ts/src/issue.ts (split across u-policy-a/u-policy-b)' },
            { reqId: 'REQ-CLAIM', kind: 'REQ', statement: 'Implement Go claims adjudicator in services/claims-go/pkg/claims/adjudicate.go verified by go test -json' },
            { reqId: 'REQ-ACTUARIAL', kind: 'REQ', statement: 'Implement Python chain-ladder reserving in services/actuarial-py/actuarial/reserves.py verified by unittest' },
            { reqId: 'REQ-FRAUD', kind: 'REQ', statement: 'Implement Rust fraud scoring in services/fraud-rs/src/lib.rs verified by cargo-json' },
          ],
          units: [
            {
              unitId: 'u-policy-a',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-POLICY Part A: TS premium rating engine',
              scopeSummary: 'Implement services/policies-ts/src/rating.ts',
              reqIds: ['REQ-POLICY'],
              dependsOn: [],
              allowedWriteGlobs: [ratingRel],
            },
            {
              unitId: 'u-claims',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-CLAIM: Go claims adjudicator',
              scopeSummary: 'Implement services/claims-go/pkg/claims/adjudicate.go',
              reqIds: ['REQ-CLAIM'],
              dependsOn: [],
              allowedWriteGlobs: [adjudicateRel],
            },
            {
              unitId: 'u-actuarial',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'REQ-ACTUARIAL: Python chain-ladder reserving',
              scopeSummary: 'Implement services/actuarial-py/actuarial/reserves.py',
              reqIds: ['REQ-ACTUARIAL'],
              dependsOn: [],
              allowedWriteGlobs: [reservesRel],
            },
            {
              unitId: 'u-fraud',
              kind: 'task',
              seq: 4,
              wave: 1,
              title: 'REQ-FRAUD: Rust fraud scoring engine',
              scopeSummary: 'Implement services/fraud-rs/src/lib.rs',
              reqIds: ['REQ-FRAUD'],
              dependsOn: [],
              allowedWriteGlobs: [fraudRel],
            },
            {
              unitId: 'u-policy-b',
              kind: 'task',
              seq: 5,
              wave: 2,
              title: 'REQ-POLICY Part B: TS policy issuance + claim handoff',
              scopeSummary: 'Implement services/policies-ts/src/issue.ts; triggers deferred orc-e2e-policy-claim',
              reqIds: ['REQ-POLICY'],
              dependsOn: ['u-policy-a'],
              allowedWriteGlobs: [issueRel],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-policy-rating',
              kind: 'unit',
              reqIds: ['REQ-POLICY'],
              argv: [VITEST_BIN, 'run', 'services/policies-ts/tests/rating.test.ts'],
              lockedTestPaths: ['services/policies-ts/tests/rating.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-claims-go',
              kind: 'unit',
              reqIds: ['REQ-CLAIM'],
              argv: ['go', 'test', '-json', './...'],
              cwd: 'services/claims-go',
              lockedTestPaths: ['services/claims-go/pkg/claims/adjudicate_test.go'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-actuarial-py',
              kind: 'unit',
              reqIds: ['REQ-ACTUARIAL'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              cwd: 'services/actuarial-py',
              lockedTestPaths: ['services/actuarial-py/tests/test_reserves.py'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-fraud-rs',
              kind: 'unit',
              reqIds: ['REQ-FRAUD'],
              argv: ['cargo', 'test', '--quiet'],
              cwd: 'services/fraud-rs',
              lockedTestPaths: ['services/fraud-rs/Cargo.toml'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-e2e-policy-claim',
              kind: 'integration',
              reqIds: ['REQ-POLICY', 'REQ-CLAIM'],
              argv: [VITEST_BIN, 'run', e2eRel],
              lockedTestPaths: [e2eRel],
              timeoutTier: 'integration_300s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockRes.ok, true, `Stage 3 lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    const reqEvidenceRef = new Map();

    // 3a. Language #1 — TS policies rating (vitest): RED -> dynamic secret SECRET_EXPOSURE -> GREEN.
    //     orc-e2e-policy-claim MUST stay deferred (REQ-CLAIM pending + sibling u-policy-b pending).
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-policy-a' }, agent)).ok, true);
    const tsRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-policy-a', changedPaths: [ratingRel], summary: 'RED probe stub rating.ts' }, agent),
    );
    assert.equal(tsRed.ok, false, `Expected RED vitest on stub rating.ts: ${JSON.stringify(tsRed)}`);
    assert.equal(tsRed.failedOracleId, 'orc-policy-rating');

    const leakyRating = `${RATING_IMPL_TS}// underwriting_api_key="${SYNTH_POLICY_API_KEY}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(ratingRel, leakyRating, agent)).isError, false);
    const tsSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-policy-a', changedPaths: [ratingRel], summary: 'Probe dynamic synthetic secret' }, agent),
    );
    assert.equal(tsSecretBlocked.ok, false, 'Dynamic synthetic policy API key in rating.ts must be blocked');
    assert.equal(tsSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(tsSecretBlocked.detail?.includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${tsSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(ratingRel, RATING_IMPL_TS, agent)).isError, false);
    const tsGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-policy-a', changedPaths: [ratingRel], summary: 'Verified TS premium rating via vitest' }, agent),
    );
    assert.equal(tsGreen.ok, true, `u-policy-a GREEN submit failed: ${JSON.stringify(tsGreen)}`);
    assert.deepEqual(tsGreen.receipts.map((r) => r.oracleId), ['orc-policy-rating'], 'u-policy-a must run ONLY orc-policy-rating and defer the integration oracle');
    assert.equal(tsGreen.receipts[0].passedCount, 3);
    assert.equal(queryOracleRow(dbPath, runId, 'orc-e2e-policy-claim')?.proof_status, 'unverified');
    reqEvidenceRef.set('REQ-POLICY', 'services/policies-ts/src/issue.ts:27');

    // 3b. Language #2 — Go claims adjudicator (real `go test -json`): RED -> GREEN.
    //     CRITICAL: sibling u-policy-b (REQ-POLICY) is STILL PENDING -> orc-e2e MUST STAY DEFERRED!
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-claims' }, agent)).ok, true);
    const goRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-claims', changedPaths: [adjudicateRel], summary: 'RED probe stub adjudicate.go' }, agent),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub adjudicate.go: ${JSON.stringify(goRed)}`);
    assert.equal(goRed.failedOracleId, 'orc-claims-go');

    assert.equal((await hostMain.dispatchWriteTool(adjudicateRel, GO_ADJUDICATE_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-claims', changedPaths: [adjudicateRel], summary: 'Verified Go claims adjudicator via go test -json' }, agent),
    );
    assert.equal(goGreen.ok, true, `u-claims GREEN submit failed: ${JSON.stringify(goGreen)}`);
    const claimsOracleIds = goGreen.receipts.map((r) => r.oracleId);
    assert.ok(claimsOracleIds.includes('orc-claims-go'), `Expected orc-claims-go, ran: ${JSON.stringify(claimsOracleIds)}`);
    assert.ok(!claimsOracleIds.includes('orc-e2e-policy-claim'), `orc-e2e-policy-claim MUST stay deferred while sibling u-policy-b is pending, ran: ${JSON.stringify(claimsOracleIds)}`);
    assert.equal(goGreen.receipts.find((r) => r.oracleId === 'orc-claims-go').passedCount, 4);
    assert.equal(
      queryOracleRow(dbPath, runId, 'orc-e2e-policy-claim')?.proof_status,
      'unverified',
      'orc-e2e-policy-claim MUST remain unverified while sibling u-policy-b is pending!',
    );
    reqEvidenceRef.set('REQ-CLAIM', 'services/claims-go/pkg/claims/adjudicate.go:24');

    // 3c. Language #3 — Python actuarial reserving (real `unittest`): RED(fail=3) -> GREEN (0 __pycache__)
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-actuarial' }, agent)).ok, true);
    const pyRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-actuarial', changedPaths: [reservesRel], summary: 'RED probe stub reserves.py' }, agent),
    );
    assert.equal(pyRed.ok, false, `Expected RED Python unittest on stub reserves.py: ${JSON.stringify(pyRed)}`);
    assert.ok(pyRed.receipts[0].failedCount >= 3);

    assert.equal((await hostMain.dispatchWriteTool(reservesRel, PY_RESERVES_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-actuarial', changedPaths: [reservesRel], summary: 'Verified Python chain-ladder reserving via unittest' }, agent),
    );
    assert.equal(pyGreen.ok, true, `u-actuarial GREEN submit failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycacheAfterPy = listMatchingFiles(workRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheAfterPy, [], `Python __pycache__/.pyc leaked into work clone: ${pycacheAfterPy.join(', ')}`);
    reqEvidenceRef.set('REQ-ACTUARIAL', 'services/actuarial-py/actuarial/reserves.py:3');

    // 3d. Language #4 — Rust fraud scoring (real `cargo-json`): RED -> secret SECRET_EXPOSURE -> GREEN (0 target/)
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-fraud' }, agent)).ok, true);
    const rsRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fraud', changedPaths: [fraudRel], summary: 'RED probe stub lib.rs' }, agent),
    );
    assert.equal(rsRed.ok, false, `Expected RED cargo-json on stub lib.rs: ${JSON.stringify(rsRed)}`);
    assert.equal(rsRed.code, 'ORACLE_FAILED');

    const leakyFraud = `${RUST_LIB_IMPL}${RUST_TESTS_MOD}// claims_token="${SYNTH_CLAIMS_TOKEN}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(fraudRel, leakyFraud, agent)).isError, false);
    const rsSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fraud', changedPaths: [fraudRel], summary: 'Probe dynamic synthetic claims token' }, agent),
    );
    assert.equal(rsSecretBlocked.ok, false, 'Dynamic synthetic claims token in lib.rs must be blocked');
    assert.equal(rsSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(rsSecretBlocked.detail?.includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${rsSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(fraudRel, `${RUST_LIB_IMPL}${RUST_TESTS_MOD}`, agent)).isError, false);
    const rsGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fraud', changedPaths: [fraudRel], summary: 'Verified Rust fraud scoring via cargo-json' }, agent),
    );
    assert.equal(rsGreen.ok, true, `u-fraud GREEN submit failed: ${JSON.stringify(rsGreen)}`);
    assert.equal(rsGreen.receipts[0].passedCount, 3);
    assert.equal(existsSync(join(workRoot, 'services/fraud-rs/target')), false, 'Cargo target/ must NOT leak into the work clone');
    reqEvidenceRef.set('REQ-FRAUD', 'services/fraud-rs/src/lib.rs:12');

    // 3e. u-policy-b (REQ-POLICY Part B): RED via deferred e2e -> implement issuance -> e2e FIRES & PROVES
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-policy-b' }, agent)).ok, true);
    const issueRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-policy-b', changedPaths: [issueRel], summary: 'RED probe stub issue.ts (e2e now unblocked)' }, agent),
    );
    assert.equal(issueRed.ok, false, `Expected RED e2e on stub issue.ts: ${JSON.stringify(issueRed)}`);
    assert.equal(issueRed.failedOracleId, 'orc-e2e-policy-claim');

    assert.equal((await hostMain.dispatchWriteTool(issueRel, ISSUE_IMPL_TS, agent)).isError, false);
    const issueGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-policy-b', changedPaths: [issueRel], summary: 'Verified TS policy issuance + cross-unit policy->claim handoff' }, agent),
    );
    assert.equal(issueGreen.ok, true, `u-policy-b GREEN submit failed: ${JSON.stringify(issueGreen)}`);
    const bOracleIds = [...issueGreen.receipts.map((r) => r.oracleId)].sort();
    assert.ok(bOracleIds.includes('orc-e2e-policy-claim'), `Expected u-policy-b to automatically trigger the deferred integration oracle, ran: ${JSON.stringify(bOracleIds)}`);
    assert.ok(bOracleIds.includes('orc-policy-rating'), `Expected u-policy-b to run orc-policy-rating, ran: ${JSON.stringify(bOracleIds)}`);
    const e2eReceipt = issueGreen.receipts.find((r) => r.oracleId === 'orc-e2e-policy-claim');
    assert.equal(e2eReceipt.passedCount, 2);
    assert.equal(queryOracleRow(dbPath, runId, 'orc-e2e-policy-claim')?.proof_status, 'proven');
    assert.equal(service.getVerifiers().length, 0, 'All 4 built-in runners + integration must use 0 custom verifiers');

    const rustMode = cargoInfo ? `real-cargo (${cargoInfo.version})` : 'cargo-json-shim';
    console.log(
      `Runner #1 (TS) : policies rating | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #2 (Go) : built-in runOracleInPlace (cwd=services/claims-go) | go test -json | RED -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #3 (Py) : built-in runOracleInPlace (cwd=services/actuarial-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
    );
    console.log(
      `Runner #4 (Rs) : built-in runOracleInPlace (cwd=services/fraud-rs) | cargo-json | ${rustMode} | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${rsGreen.receipts[0].passedCount}, targetInRepo=0) | customVerifiers=0`,
    );
    console.log(
      `Deferred e2e   : u-policy-a GREEN -> orc-e2e=unverified | u-claims GREEN -> STILL unverified(sibling u-policy-b pending) | u-policy-b GREEN -> ran=[${bOracleIds.join(',')}] e2e=proven(passed=${e2eReceipt.passedCount})`,
    );

    // 3f. P1-P4 Closeout
    const reqIds = ['REQ-POLICY', 'REQ-CLAIM', 'REQ-ACTUARIAL', 'REQ-FRAUD'];
    hostMain.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-ins-1', toolName: 'read', payload: { callId: 'a1' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-ins-2', toolName: 'grep', payload: { callId: 'a2' } });
      return {
        id: 'wf-final-100pct-insurance-53',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: reqIds.map((reqId) => ({
            reqId,
            status: 'VERIFIED_100',
            evidenceRef: reqEvidenceRef.get(reqId),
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
      await hostMain.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, agent),
    );
    assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
    assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

    const closeRes = parseJson(
      await hostMain.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary:
            'Demo #53 complete: 6,000+ file Insurance & Actuarial Platform on a shared object store verified --reference alternates boot (W13 accepts legit clone, catches hostile repoint), midx + commit-graph in both repos, O(dirty) + atomic cat-file rollback via EXTERNAL alternate, commit-graph/midx corruption behavior probes, and 4 built-in languages (TS vitest / Go go test -json / Python unittest / Rust cargo-json) with a cross-unit deferred integration oracle through P1-P4 closeout.',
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
      `P1-P4 closeout : wf-final-100pct-insurance-53 attested | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // ========================================================================
    // Stage 4 — Compiled CLI check / status / export --json --curia +
    //           check-docs --strict (0 warnings) + Base-Objects-Untouched Audit
    // ========================================================================
    stage(
      4,
      'Compiled CLI check (zero node:sqlite) / status / export --json --curia + check-docs --strict (0 warnings) + Base-Objects-Untouched Audit',
    );

    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    const cliCheck = runCompiledCli(['check'], workRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `Stage 4 CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('tsc'), cliCheck.stdout);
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
    assert.equal(exportedPayload.units.length, 5);
    assert.equal(exportedPayload.oracles.length, 5);

    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: workRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // Post-export CLI re-check: exported .agents notes must pass the curia-docs analyzer too
    const cliRecheck = runCompiledCli(['check'], workRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliRecheck.status, 0, `Post-export CLI re-check failed:\n${cliRecheck.stdout}\n${cliRecheck.stderr}`);
    assert.ok(cliRecheck.stdout.includes('curia-docs'), `Expected curia-docs analyzer on exported notes:\n${cliRecheck.stdout}`);

    // Base objects untouched by ALL work-clone activity (rollback, midx, corruption probes, run)
    const finalBaseInventory = captureObjectInventory(baseRoot, true);
    assert.equal(finalBaseInventory.head, baseSeedInventory.head, 'Base HEAD must remain unmoved');
    assert.deepEqual(finalBaseInventory.packs, baseSeedInventory.packs, 'Base pack bytes must be IDENTICAL after work-clone rollback');
    assert.equal(finalBaseInventory.loose, 0, 'Base must gain ZERO loose objects');
    assert.equal(finalBaseInventory.midxSha, baseFullInventory.midxSha, 'Base midx must be untouched');
    assert.equal(finalBaseInventory.cgSha, baseFullInventory.cgSha, 'Base commit-graph must be untouched');
    assert.equal(gitSync(baseRoot, ['rev-parse', '--is-bare-repository']), 'true', 'Base must remain a bare shared object store');
    assert.equal(gitSync(workRoot, ['rev-parse', 'HEAD']), initialWorkHead, 'Work HEAD must remain unmoved throughout the run');

    // Final purity audit
    const sqliteInRepo = listMatchingFiles(
      workRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into work clone: ${sqliteInRepo.join(', ')}`);
    const finalPycache = listMatchingFiles(workRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(finalPycache, [], `__pycache__ leaked into work clone: ${finalPycache.join(', ')}`);
    const targetInRepo = existsSync(join(workRoot, 'services/fraud-rs/target')) ? 1 : 0;
    assert.equal(targetInRepo, 0, 'Rust target/ must not exist inside the work clone');
    const finalTsEmit = listTsEmitArtifacts(workRoot);
    assert.deepEqual(finalTsEmit, [], `TS emit artifacts leaked into work clone: ${finalTsEmit.join(', ')}`);

    const finalDirty = await listDirtyPaths(workRoot);
    assert.ok(finalDirty.length >= 5, 'Expected legitimate Stage 3 edits + Stage 4 Curia export artifacts');

    console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest+tsc: PASS');
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/5 | oracles=${exportedPayload.oracles.length}/5 | curia=work/.agents`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log('CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)');
    console.log(
      `Base untouched : baseHEAD=UNMOVED | packSHA256=IDENTICAL(${finalBaseInventory.packs.length} packs) | looseObjects=0 | baseMidx+Graph=IDENTICAL | baseBare=TRUE`,
    );
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | workHEAD=UNMOVED | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files/${commitCount} commits | alternates(W13-accepts+hostile-caught)=PASS | midx+commit-graph(both)=PASS | catFileRB(external)=PASS | 4-Lang+DeferredE2E=PASS | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=insurance platform verifies alternates and graft probes`,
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
  console.error('Demo #53 failed:', err);
  process.exitCode = 1;
});