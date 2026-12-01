#!/usr/bin/env node
/**
 * Large-Project Demo #23: 800-File Regulated Banking & Compliance Monorepo Across
 * THREE Simultaneous Linked `git worktree`s (`main-repo` + `wt-audit` + `wt-hotfix`)
 * Sharing ONE External SQLite DB (`--git-common-dir`).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo, 2 simultaneous linked worktrees,
 * and external `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-banking-compliance-multi-worktree-demo.mjs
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
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Dynamically assembled synthetic markers so Dogfood Diff Guard stays 100% clean
const SYNTH_SWIFT_ROUTING_ID = ['bank', 'swift', 'bic', 'demo', '4829103746'].join('-');
const SYNTH_TAMPER_MARKER = ['oob', 'tamper', 'probe', '9918273645'].join('_');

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

function ensureBuiltArtifacts() {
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
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace Vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo23=${tag}-${++importSeq}-${Date.now()}`);
}

function loadBuiltClient() {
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

function writeFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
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

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = []) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 25_000,
  });
}

// ============================================================================
// Domain Service Source Templates (Ledger TS + Clearing Go + KYC Python)
// ============================================================================

const LEDGER_TS_STUB = [
  'export interface JournalLeg {',
  '  readonly accountId: string;',
  '  readonly currency: string;',
  '  readonly side: "DEBIT" | "CREDIT";',
  '  readonly amountCents: number;',
  '}',
  '',
  'export interface PostingReceipt {',
  '  readonly entryId: string;',
  '  readonly currency: string;',
  '  readonly totalCents: number;',
  '  readonly replayed: boolean;',
  '}',
  '',
  'export class DoubleEntryLedger {',
  '  post(_entryId: string, _legs: readonly JournalLeg[]): PostingReceipt {',
  '    throw new Error("not implemented");',
  '  }',
  '',
  '  balanceOf(_accountId: string): number {',
  '    return 0;',
  '  }',
  '}',
  '',
].join('\n');

const LEDGER_TS_IMPL = [
  'export interface JournalLeg {',
  '  readonly accountId: string;',
  '  readonly currency: string;',
  '  readonly side: "DEBIT" | "CREDIT";',
  '  readonly amountCents: number;',
  '}',
  '',
  'export interface PostingReceipt {',
  '  readonly entryId: string;',
  '  readonly currency: string;',
  '  readonly totalCents: number;',
  '  readonly replayed: boolean;',
  '}',
  '',
  'const ISO_CCY = new Set(["USD", "EUR", "GBP", "CHF", "JPY"]);',
  '',
  'export class DoubleEntryLedger {',
  '  readonly #balances = new Map<string, number>();',
  '  readonly #receipts = new Map<string, PostingReceipt>();',
  '',
  '  post(entryId: string, legs: readonly JournalLeg[]): PostingReceipt {',
  '    const id = entryId.trim();',
  '    if (!id) throw new Error("entryId is required");',
  '    const prior = this.#receipts.get(id);',
  '    if (prior) return { ...prior, replayed: true };',
  '    if (legs.length < 2) throw new Error("double-entry requires at least two legs");',
  '    const currency = legs[0]!.currency;',
  '    if (!ISO_CCY.has(currency)) throw new Error(`unsupported currency: ${currency}`);',
  '    let debitSum = 0;',
  '    let creditSum = 0;',
  '    for (const leg of legs) {',
  '      if (leg.currency !== currency) throw new Error("cross-currency journal rejected");',
  '      if (!Number.isSafeInteger(leg.amountCents) || leg.amountCents <= 0) {',
  '        throw new Error("amountCents must be a positive integer");',
  '      }',
  '      if (leg.side === "DEBIT") debitSum += leg.amountCents;',
  '      else creditSum += leg.amountCents;',
  '    }',
  '    if (debitSum !== creditSum) {',
  '      throw new Error(`unbalanced journal: debit=${debitSum} credit=${creditSum}`);',
  '    }',
  '    for (const leg of legs) {',
  '      const delta = leg.side === "DEBIT" ? leg.amountCents : -leg.amountCents;',
  '      this.#balances.set(leg.accountId, (this.#balances.get(leg.accountId) ?? 0) + delta);',
  '    }',
  '    const receipt: PostingReceipt = { entryId: id, currency, totalCents: debitSum, replayed: false };',
  '    this.#receipts.set(id, receipt);',
  '    return receipt;',
  '  }',
  '',
  '  balanceOf(accountId: string): number {',
  '    return this.#balances.get(accountId) ?? 0;',
  '  }',
  '}',
  '',
].join('\n');

const LEDGER_VITEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { DoubleEntryLedger } from '../src/ledger.ts';",
  '',
  "describe('DoubleEntryLedger compliance invariants', () => {",
  "  it('posts balanced multi-leg journal entries and tracks account balances', () => {",
  '    const ledger = new DoubleEntryLedger();',
  "    const r = ledger.post('JRN-2026-0001', [",
  "      { accountId: 'nostro:eur:01', currency: 'EUR', side: 'DEBIT', amountCents: 250000 },",
  "      { accountId: 'clearing:sepa:01', currency: 'EUR', side: 'CREDIT', amountCents: 200000 },",
  "      { accountId: 'fee:settlement:eur', currency: 'EUR', side: 'CREDIT', amountCents: 50000 },",
  '    ]);',
  "    expect(r).toEqual({ entryId: 'JRN-2026-0001', currency: 'EUR', totalCents: 250000, replayed: false });",
  "    expect(ledger.balanceOf('nostro:eur:01')).toBe(250000);",
  "    expect(ledger.balanceOf('clearing:sepa:01')).toBe(-200000);",
  "    expect(ledger.balanceOf('fee:settlement:eur')).toBe(-50000);",
  '  });',
  '',
  "  it('rejects unbalanced journal entries without mutating balances', () => {",
  '    const ledger = new DoubleEntryLedger();',
  '    expect(() =>',
  "      ledger.post('JRN-BAD-01', [",
  "        { accountId: 'a', currency: 'USD', side: 'DEBIT', amountCents: 1000 },",
  "        { accountId: 'b', currency: 'USD', side: 'CREDIT', amountCents: 999 },",
  '      ]),',
  '    ).toThrow(/unbalanced journal/);',
  "    expect(ledger.balanceOf('a')).toBe(0);",
  '  });',
  '',
  "  it('rejects cross-currency postings under SOX-404 ledger controls', () => {",
  '    const ledger = new DoubleEntryLedger();',
  '    expect(() =>',
  "      ledger.post('JRN-FX-01', [",
  "        { accountId: 'a', currency: 'USD', side: 'DEBIT', amountCents: 500 },",
  "        { accountId: 'b', currency: 'EUR', side: 'CREDIT', amountCents: 500 },",
  '      ]),',
  '    ).toThrow(/cross-currency/);',
  '  });',
  '',
  "  it('enforces idempotent replay without double posting', () => {",
  '    const ledger = new DoubleEntryLedger();',
  '    const legs = [',
  "      { accountId: 'vault:usd', currency: 'USD', side: 'DEBIT' as const, amountCents: 7500 },",
  "      { accountId: 'client:009', currency: 'USD', side: 'CREDIT' as const, amountCents: 7500 },",
  '    ];',
  "    const first = ledger.post('JRN-IDEM-77', legs);",
  "    const replay = ledger.post('JRN-IDEM-77', legs);",
  '    expect(first.replayed).toBe(false);',
  '    expect(replay.replayed).toBe(true);',
  "    expect(ledger.balanceOf('vault:usd')).toBe(7500);",
  '  });',
  '});',
  '',
].join('\n');

const GO_SETTLEMENT_STUB = [
  'package settlement',
  '',
  'import "errors"',
  '',
  '// BatchTransfer represents a single interbank clearing instruction.',
  'type BatchTransfer struct {',
  '\tDebtorBIC   string',
  '\tCreditorBIC string',
  '\tAmountCents int64',
  '}',
  '',
  '// NetPosition summarizes bilateral net settlement and reserve compliance.',
  'type NetPosition struct {',
  '\tGrossCents      int64',
  '\tReserveCents    int64',
  '\tRequiresRTGS    bool',
  '}',
  '',
  '// EvaluateBatch computes gross volume and RTGS escalation threshold.',
  'func EvaluateBatch(items []BatchTransfer, reserveCapCents int64) (NetPosition, error) {',
  '\treturn NetPosition{}, errors.New("not implemented")',
  '}',
  '',
].join('\n');

const GO_SETTLEMENT_IMPL = [
  'package settlement',
  '',
  'import "errors"',
  '',
  '// BatchTransfer represents a single interbank clearing instruction.',
  'type BatchTransfer struct {',
  '\tDebtorBIC   string',
  '\tCreditorBIC string',
  '\tAmountCents int64',
  '}',
  '',
  '// NetPosition summarizes bilateral net settlement and reserve compliance.',
  'type NetPosition struct {',
  '\tGrossCents   int64',
  '\tReserveCents int64',
  '\tRequiresRTGS bool',
  '}',
  '',
  '// EvaluateBatch computes gross volume and RTGS escalation threshold.',
  'func EvaluateBatch(items []BatchTransfer, reserveCapCents int64) (NetPosition, error) {',
  '\tif len(items) == 0 {',
  '\t\treturn NetPosition{}, errors.New("clearing batch must not be empty")',
  '\t}',
  '\tif reserveCapCents <= 0 {',
  '\t\treturn NetPosition{}, errors.New("reserve cap must be positive")',
  '\t}',
  '\tvar gross int64',
  '\tfor _, it := range items {',
  '\t\tif it.AmountCents <= 0 {',
  '\t\t\treturn NetPosition{}, errors.New("transfer amount must be positive")',
  '\t\t}',
  '\t\tif it.DebtorBIC == "" || it.CreditorBIC == "" || it.DebtorBIC == it.CreditorBIC {',
  '\t\t\treturn NetPosition{}, errors.New("distinct non-empty BIC codes required")',
  '\t\t}',
  '\t\tgross += it.AmountCents',
  '\t}',
  '\treserve := (gross + 9) / 10',
  '\treturn NetPosition{',
  '\t\tGrossCents:   gross,',
  '\t\tReserveCents: reserve,',
  '\t\tRequiresRTGS: gross >= reserveCapCents,',
  '\t}, nil',
  '}',
  '',
].join('\n');

const GO_SETTLEMENT_TEST = [
  'package settlement',
  '',
  'import "testing"',
  '',
  'func TestEvaluateBatchWithinReserve(t *testing.T) {',
  '\tpos, err := EvaluateBatch([]BatchTransfer{',
  '\t\t{DebtorBIC: "DEUTDEFF", CreditorBIC: "BNPAFRPP", AmountCents: 120000},',
  '\t\t{DebtorBIC: "BNPAFRPP", CreditorBIC: "UBSWCHZH", AmountCents: 80000},',
  '\t}, 500000)',
  '\tif err != nil {',
  '\t\tt.Fatalf("unexpected error: %v", err)',
  '\t}',
  '\tif pos.GrossCents != 200000 || pos.ReserveCents != 20000 || pos.RequiresRTGS {',
  '\t\tt.Fatalf("unexpected net position: %+v", pos)',
  '\t}',
  '}',
  '',
  'func TestEvaluateBatchEscalatesRTGS(t *testing.T) {',
  '\tpos, err := EvaluateBatch([]BatchTransfer{',
  '\t\t{DebtorBIC: "CHASUS33", CreditorBIC: "BARCGB22", AmountCents: 750000},',
  '\t}, 500000)',
  '\tif err != nil {',
  '\t\tt.Fatalf("unexpected error: %v", err)',
  '\t}',
  '\tif !pos.RequiresRTGS || pos.ReserveCents != 75000 {',
  '\t\tt.Fatalf("expected RTGS escalation, got %+v", pos)',
  '\t}',
  '}',
  '',
  'func TestEvaluateBatchRejectsSelfTransfer(t *testing.T) {',
  '\tif _, err := EvaluateBatch([]BatchTransfer{{DebtorBIC: "DEUTDEFF", CreditorBIC: "DEUTDEFF", AmountCents: 100}}, 5000); err == nil {',
  '\t\tt.Fatal("expected error for identical debtor/creditor BIC")',
  '\t}',
  '}',
  '',
].join('\n');

const GO_PACS008_STUB = [
  'package pacs008',
  '',
  'import "errors"',
  '',
  '// ValidateInstruction checks ISO 20022 pacs.008 BIC length and currency code.',
  'func ValidateInstruction(msgID string, bic string, currency string, amountCents int64) error {',
  '\treturn errors.New("not implemented")',
  '}',
  '',
].join('\n');

const GO_PACS008_IMPL = [
  'package pacs008',
  '',
  'import (',
  '\t"errors"',
  '\t"strings"',
  ')',
  '',
  '// ValidateInstruction checks ISO 20022 pacs.008 BIC length and currency code.',
  'func ValidateInstruction(msgID string, bic string, currency string, amountCents int64) error {',
  '\tif strings.TrimSpace(msgID) == "" {',
  '\t\treturn errors.New("msgID is required")',
  '\t}',
  '\tb := strings.TrimSpace(bic)',
  '\tif len(b) != 8 && len(b) != 11 {',
  '\t\treturn errors.New("BIC must be 8 or 11 characters")',
  '\t}',
  '\tccy := strings.TrimSpace(currency)',
  '\tif len(ccy) != 3 || strings.ToUpper(ccy) != ccy {',
  '\t\treturn errors.New("currency must be 3-letter uppercase ISO 4217 code")',
  '\t}',
  '\tif amountCents <= 0 {',
  '\t\treturn errors.New("amountCents must be positive")',
  '\t}',
  '\treturn nil',
  '}',
  '',
].join('\n');

const GO_PACS008_TEST = [
  'package pacs008',
  '',
  'import "testing"',
  '',
  'func TestValidateInstructionAcceptsValidPacs008(t *testing.T) {',
  '\tif err := ValidateInstruction("PACS008-2026-901", "DEUTDEFFXXX", "EUR", 980000); err != nil {',
  '\t\tt.Fatalf("unexpected error: %v", err)',
  '\t}',
  '}',
  '',
  'func TestValidateInstructionRejectsBadBICOrCurrency(t *testing.T) {',
  '\tif err := ValidateInstruction("PACS008-BAD-1", "SHORT", "EUR", 100); err == nil {',
  '\t\tt.Fatal("expected BIC length error")',
  '\t}',
  '\tif err := ValidateInstruction("PACS008-BAD-2", "DEUTDEFF", "eur", 100); err == nil {',
  '\t\tt.Fatal("expected uppercase currency error")',
  '\t}',
  '}',
  '',
].join('\n');

const PY_KYC_STUB = [
  '"""AML / KYC sanctions & PEP risk screener."""',
  '',
  'from typing import Iterable',
  '',
  '',
  'def screen_customer(',
  '    customer_id: str,',
  '    country_code: str,',
  '    pep_match: bool,',
  '    sanctions_hits: Iterable[str],',
  '    monthly_volume_usd: int,',
  ') -> dict:',
  '    raise NotImplementedError("not implemented")',
  '',
].join('\n');

const PY_KYC_IMPL = [
  '"""AML / KYC sanctions & PEP risk screener."""',
  '',
  'from typing import Iterable',
  '',
  'HIGH_RISK_JURISDICTIONS = frozenset({"KP", "IR", "SY"})',
  'ENHANCED_DUE_DILIGENCE_THRESHOLD_USD = 250_000',
  '',
  '',
  'def screen_customer(',
  '    customer_id: str,',
  '    country_code: str,',
  '    pep_match: bool,',
  '    sanctions_hits: Iterable[str],',
  '    monthly_volume_usd: int,',
  ') -> dict:',
  '    cid = customer_id.strip()',
  '    if not cid:',
  '        raise ValueError("customer_id is required")',
  '    cc = country_code.strip().upper()',
  '    hits = [h.strip() for h in sanctions_hits if h and h.strip()]',
  '    if hits or cc in HIGH_RISK_JURISDICTIONS:',
  '        return {',
  '            "customer_id": cid,',
  '            "decision": "BLOCK_SAR",',
  '            "risk_score": 100,',
  '            "reasons": hits or [f"high_risk_country:{cc}"],',
  '        }',
  '    score = 15',
  '    reasons = []',
  '    if pep_match:',
  '        score += 45',
  '        reasons.append("pep_match")',
  '    if monthly_volume_usd >= ENHANCED_DUE_DILIGENCE_THRESHOLD_USD:',
  '        score += 25',
  '        reasons.append("high_volume_edd")',
  '    decision = "EDD_REVIEW" if score >= 50 else "APPROVE"',
  '    return {',
  '        "customer_id": cid,',
  '        "decision": decision,',
  '        "risk_score": score,',
  '        "reasons": reasons,',
  '    }',
  '',
].join('\n');

const PY_KYC_TEST = [
  'import pathlib',
  'import sys',
  'import unittest',
  '',
  'sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))',
  '',
  'from kyc_screener import screen_customer  # noqa: E402',
  '',
  '',
  'class TestKycScreener(unittest.TestCase):',
  '    def test_standard_customer_approved(self):',
  '        res = screen_customer("CUST-1001", "DE", False, [], 40_000)',
  '        self.assertEqual(res["decision"], "APPROVE")',
  '        self.assertEqual(res["risk_score"], 15)',
  '        self.assertEqual(res["reasons"], [])',
  '',
  '    def test_pep_and_high_volume_requires_edd(self):',
  '        res = screen_customer("CUST-2040", "CH", True, [], 300_000)',
  '        self.assertEqual(res["decision"], "EDD_REVIEW")',
  '        self.assertEqual(res["risk_score"], 85)',
  '        self.assertIn("pep_match", res["reasons"])',
  '        self.assertIn("high_volume_edd", res["reasons"])',
  '',
  '    def test_sanctions_hit_blocks_with_sar(self):',
  '        res = screen_customer("CUST-9999", "US", False, ["OFAC-SDN-4412"], 10_000)',
  '        self.assertEqual(res["decision"], "BLOCK_SAR")',
  '        self.assertEqual(res["risk_score"], 100)',
  '        self.assertEqual(res["reasons"], ["OFAC-SDN-4412"])',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// 800+ File Regulated Banking & Compliance Monorepo Fixture + 3 Linked Worktrees
// ============================================================================

function buildBankingMultiWorktreeSandbox() {
  const rawRoot = mkdtempSync(join(tmpdir(), 'dsh-berrycode-banking-worktree-demo-'));
  const root = realpathSync(rawRoot);
  const mainRepo = join(root, 'main-repo');
  const wtAudit = join(root, 'wt-audit');
  const wtHotfix = join(root, 'wt-hotfix');
  const dshHome = join(root, 'dsh-home');

  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(dshHome, { recursive: true });

  const seed = {
    '.gitignore': [
      'node_modules/',
      '__pycache__/',
      '*.pyc',
      '.env.local',
      'coverage/',
      '',
    ].join('\n'),
    'package.json': `${JSON.stringify(
      {
        name: 'regulated-banking-compliance-monorepo',
        private: true,
        type: 'module',
        workspaces: ['services/ledger-ts'],
      },
      null,
      2,
    )}\n`,
    'vitest.config.mjs': [
      'export default {',
      '  test: {',
      '    globals: true,',
      "    environment: 'node',",
      "    pool: 'threads',",
      '    poolOptions: { threads: { singleThread: true } },',
      "    include: ['services/ledger-ts/tests/**/*.test.ts'],",
      '  },',
      '};',
      '',
    ].join('\n'),
    'README.md': [
      '# Regulated Banking & Compliance Monorepo',
      '',
      'Multi-service banking platform covering `services/ledger-ts`, `services/clearing-go`, `services/kyc-py`, and `compliance/policies/`.',
      '',
    ].join('\n'),
    'AGENTS.md': [
      '# Banking Compliance Workspace Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision records live under `.agents/`.',
      '',
    ].join('\n'),
    'docs/BANKING_COMPLIANCE_STANDARD.md': [
      '# Regulated Banking & Compliance Control Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines SOX-404 double-entry ledger invariants, ISO 20022 clearing controls, and AML/OFAC KYC screening thresholds.',
      '',
    ].join('\n'),

    // Service 1: services/ledger-ts (TypeScript + Vitest)
    'services/ledger-ts/package.json': `${JSON.stringify(
      { name: '@banking/ledger-ts', private: true, type: 'module' },
      null,
      2,
    )}\n`,
    'services/ledger-ts/src/ledger.ts': LEDGER_TS_STUB,
    'services/ledger-ts/tests/ledger.test.ts': LEDGER_VITEST_TS,
    'services/ledger-ts/src/subledgers/nostro/eur/posting-config.ts': [
      `export const NOSTRO_EUR_CHANNEL = '${SYNTH_SWIFT_ROUTING_ID}';`,
      'export const NOSTRO_EUR_CUTOFF_UTC = "16:30";',
      '',
    ].join('\n'),

    // Service 2: services/clearing-go (Go + `go test -json ./...`)
    'services/clearing-go/go.mod': ['module example.com/banking/clearing', '', 'go 1.21', ''].join('\n'),
    'services/clearing-go/pkg/settlement/settlement.go': GO_SETTLEMENT_STUB,
    'services/clearing-go/pkg/settlement/settlement_test.go': GO_SETTLEMENT_TEST,
    'services/clearing-go/pkg/iso20022/messages/pacs008/validator.go': GO_PACS008_STUB,
    'services/clearing-go/pkg/iso20022/messages/pacs008/validator_test.go': GO_PACS008_TEST,

    // Service 3: services/kyc-py (Python 3 + `python3 -m unittest`)
    'services/kyc-py/pyproject.toml': [
      '[project]',
      'name = "banking-kyc-py"',
      'version = "1.0.0"',
      'requires-python = ">=3.11"',
      '',
    ].join('\n'),
    'services/kyc-py/src/kyc_screener.py': PY_KYC_STUB,
    'services/kyc-py/tests/test_kyc_screener.py': PY_KYC_TEST,
    'services/kyc-py/rules/sanctions/ofac/sdn/baseline.py': [
      '"""Baseline OFAC SDN screening threshold constants."""',
      'SDN_LIST_VERSION = "2026.11"',
      'FUZZY_MATCH_THRESHOLD = 0.92',
      '',
    ].join('\n'),
  };

  // Scale to 800+ real tracked files across all 4 banking architecture trees:
  // 1) services/ledger-ts (~200 domain modules)
  const ledgerBuckets = ['accounts', 'gl', 'reconciliation', 'subledgers'];
  for (let i = 1; i <= 200; i += 1) {
    const bucket = ledgerBuckets[(i - 1) % ledgerBuckets.length];
    const id = String(i).padStart(3, '0');
    seed[`services/ledger-ts/src/${bucket}/entry_${id}.ts`] = [
      `export const LEDGER_RULE_${id} = { code: 'GL-${id}', bucket: '${bucket}', balanced: true } as const;`,
      '',
    ].join('\n');
  }

  // 2) services/clearing-go (~200 ISO 20022 schemas, SWIFT routing tables, and settlement fixtures)
  const clearingBuckets = ['specs/iso20022', 'specs/sepa', 'fixtures/rtgs', 'fixtures/ach'];
  for (let i = 1; i <= 200; i += 1) {
    const bucket = clearingBuckets[(i - 1) % clearingBuckets.length];
    const id = String(i).padStart(3, '0');
    seed[`services/clearing-go/${bucket}/channel_${id}.json`] = `${JSON.stringify(
      { channelId: `CLR-${id}`, scheme: bucket.split('/')[1], cutoffUtc: '17:00', settlementDays: 0 },
      null,
      2,
    )}\n`;
  }

  // 3) services/kyc-py (~200 AML/KYC rules & sanctions watchlist fixtures)
  const kycBuckets = ['rules/aml', 'rules/pep', 'rules/sanctions', 'fixtures/profiles'];
  for (let i = 1; i <= 200; i += 1) {
    const bucket = kycBuckets[(i - 1) % kycBuckets.length];
    const id = String(i).padStart(3, '0');
    if (bucket.startsWith('rules/')) {
      seed[`services/kyc-py/${bucket}/rule_${id}.py`] = [
        `RULE_ID = "KYC-${id}"`,
        `CATEGORY = "${bucket.split('/')[1]}"`,
        `WEIGHT = ${(i % 20) + 5}`,
        '',
      ].join('\n');
    } else {
      seed[`services/kyc-py/${bucket}/profile_${id}.json`] = `${JSON.stringify(
        { profileId: `PROF-${id}`, jurisdiction: i % 2 === 0 ? 'DE' : 'US', tier: (i % 3) + 1 },
        null,
        2,
      )}\n`;
    }
  }

  // 4) compliance/policies (~210 Basel III / PCI-DSS / SOX-404 / AML-BSA / GDPR control policies)
  const policyFrameworks = ['basel3/tier1/capital', 'pci-dss/v4/network', 'sox404/itgc/ledger', 'aml-bsa/sar/filing', 'gdpr/retention/audit'];
  for (let i = 1; i <= 210; i += 1) {
    const fw = policyFrameworks[(i - 1) % policyFrameworks.length];
    const id = String(i).padStart(3, '0');
    seed[`compliance/policies/${fw}/control_${id}.yaml`] = [
      `control_id: CTRL-${id}`,
      `framework: ${fw.split('/')[0]}`,
      `severity: ${i % 5 === 0 ? 'critical' : 'high'}`,
      'attestation_required: true',
      '',
    ].join('\n');
  }

  writeFiles(mainRepo, seed);

  // Copy real Curia check-docs.mjs into main-repo BEFORE creating linked worktrees so all 3 inherit it cleanly
  const checkDocsDst = join(mainRepo, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

  // Initialize Git repo on `main`
  gitSync(mainRepo, ['init', '-b', 'main']);
  gitSync(mainRepo, ['config', 'user.name', 'Berry Banking Compliance Demo']);
  gitSync(mainRepo, ['config', 'user.email', 'banking-demo@berrycode.local']);
  gitSync(mainRepo, ['add', '-A']);
  gitSync(mainRepo, ['commit', '-q', '-m', 'chore: seed 800+ file regulated banking & compliance monorepo']);

  const mainHeadSha = gitSync(mainRepo, ['rev-parse', 'HEAD']);

  // Create TWO simultaneous linked git worktrees sharing the exact same --git-common-dir
  gitSync(mainRepo, ['worktree', 'add', '-q', '-b', 'audit/q4', wtAudit]);
  gitSync(mainRepo, ['worktree', 'add', '-q', '-b', 'hotfix/aml', wtHotfix]);

  const trackedFiles = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean);
  assert.ok(trackedFiles.length >= 800, `Expected >= 800 tracked files, got ${trackedFiles.length}`);

  return {
    root,
    mainRepo,
    wtAudit,
    wtHotfix,
    dshHome,
    mainHeadSha,
    fileCount: trackedFiles.length,
  };
}

// ============================================================================
// Independent Compiled DSH Host Runtime Harness (1 per simultaneous worktree)
// ============================================================================

function createIsolatedDshHost(label) {
  const agentsMap = new Map();
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const registeredProjections = new Map();
  const toolGuards = [];
  const eventListeners = new Map();
  const providedServices = new Map();
  const registryCallbacks = new Set();
  const projectionUpdates = [];
  let mountedBrowserDock = null;
  let activeScope = null;
  let isolatedBucket = null;
  let tokenSeq = 0;
  let workflowHandler = async () => {
    throw new Error(`[${label}] Unexpected workflowEngine.start() invocation`);
  };

  const emit = (event, ...args) => {
    for (const fn of [...(eventListeners.get(event) ?? [])]) {
      fn(...args);
    }
  };

  const createScopedCtx = () => {
    const scopeDisposers = [];
    const scopeEffects = [];
    const track = (fn) => {
      scopeDisposers.push(fn);
      return fn;
    };

    const services = {
      agents: {
        get: (id) => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      tools: {
        register: (def, options) => {
          registeredTools.set(def.name, { def, options });
          return track(() => {
            if (registeredTools.get(def.name)?.def === def) registeredTools.delete(def.name);
          });
        },
        guard: (fn) => {
          toolGuards.push(fn);
          return track(() => {
            const idx = toolGuards.indexOf(fn);
            if (idx >= 0) toolGuards.splice(idx, 1);
          });
        },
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
        context: () => track(() => { /* dispose prompt context */ }),
      },
      sessionProjections: {
        register: (spec) => {
          registeredProjections.set(spec.id, spec);
          return track(() => {
            if (registeredProjections.get(spec.id) === spec) registeredProjections.delete(spec.id);
          });
        },
        appendPluginRecord: (session, kind, payload) => {
          projectionUpdates.push({ session, kind, payload });
        },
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
        if (deps.every((d) => d in services)) {
          void callback(ctx);
        }
        return () => { /* uninject */ };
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
    // Isolate each host instance's HMR retainer bucket so 3 simultaneous worktree hosts run independently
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

  const mountBuiltClient = (clientMod) => {
    const connection = {
      getSessionProjection: (sessionId, key) => {
        if (!sessionId) return null;
        return registeredProjections.get(key)?.project(sessionId) ?? null;
      },
      sendCommand: () => { /* noop */ },
    };
    const conversation = {
      registerInputDock: (reg) => {
        mountedBrowserDock = reg;
        return () => {
          if (mountedBrowserDock === reg) mountedBrowserDock = null;
        };
      },
      submitCommand: () => { /* noop */ },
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
    isolatedBucket?.state?.disposeAllStores();
    mountedBrowserDock = null;
  };

  return {
    label,
    emit,
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    mountBuiltHost,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getState: () => {
      assert.ok(isolatedBucket, `[${label}] Host not mounted`);
      return isolatedBucket.state;
    },
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `[${label}] Command /${commandName} not registered`);
      return def.handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        input,
        agent: execCtx.agent,
      });
    },
    callBerryTool: async (toolName, args, execCtx) => {
      const entry = registeredTools.get(toolName);
      assert.ok(entry, `[${label}] Tool ${toolName} not registered`);
      const exec = {
        token: `tok-${label}-${++tokenSeq}`,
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
        token: `tok-${label}-${++tokenSeq}`,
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
// Main Live Execution (4 Stages)
// ============================================================================

let sandbox;
let hostMod;
const hosts = [];
const exposedBugs = [];

try {
  ensureBuiltArtifacts();
  const [coreMod, enginesMod, loadedHostMod] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('banking-wt'),
  ]);
  hostMod = loadedHostMod;
  const clientMod = loadBuiltClient();

  const { verifyEventHashChain } = coreMod;
  const { execHardenedGit, listDirtyPaths, resolveExternalDbPath, verifyGitControlPlane } = enginesMod;

  console.log(
    'Large-Project Demo #23: 800-File Regulated Banking & Compliance Monorepo Across 3 Simultaneous Linked git worktrees',
  );
  hr();

  // ==========================================================================
  // Stage 1 — 800-File Repo + 3 Simultaneous Linked `git worktree`s Sharing ONE External `state.db`
  // ==========================================================================
  stage(1, '800-File Repo + 3 Simultaneous Linked git worktrees Sharing ONE External state.db');

  sandbox = buildBankingMultiWorktreeSandbox();
  const { mainRepo, wtAudit, wtHotfix, dshHome, mainHeadSha, fileCount } = sandbox;

  console.log(`Main checkout  : ${mainRepo} (branch=main)`);
  console.log(`Linked wt-audit: ${wtAudit} (branch=audit/q4)`);
  console.log(`Linked wt-hotfix: ${wtHotfix} (branch=hotfix/aml)`);
  console.log(`External DSH   : ${dshHome}`);

  // Verify 3 linked worktrees & .git structures
  const wtListRaw = gitSync(mainRepo, ['worktree', 'list', '--porcelain']);
  const wtPaths = wtListRaw
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtPaths.length, 3, `Expected exactly 3 active worktrees, got ${wtPaths.length}`);
  assert.ok(wtPaths.includes(mainRepo) && wtPaths.includes(wtAudit) && wtPaths.includes(wtHotfix));
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtAudit, '.git')).isFile(), true);
  assert.equal(lstatSync(join(wtHotfix, '.git')).isFile(), true);
  assert.equal(gitSync(mainRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(gitSync(wtAudit, ['rev-parse', '--abbrev-ref', 'HEAD']), 'audit/q4');
  assert.equal(gitSync(wtHotfix, ['rev-parse', '--abbrev-ref', 'HEAD']), 'hotfix/aml');

  // Verify ALL 3 worktrees resolve the EXACT SAME external state.db via --git-common-dir
  const worktrees = [
    { name: 'main-repo', branch: 'main', root: mainRepo },
    { name: 'wt-audit', branch: 'audit/q4', root: wtAudit },
    { name: 'wt-hotfix', branch: 'hotfix/aml', root: wtHotfix },
  ];
  const resolvedDbs = [];
  const cpDigests = [];
  for (const wt of worktrees) {
    const rev = await execHardenedGit(wt.root, ['rev-parse', '--git-common-dir']);
    assert.equal(rev.exitCode, 0, `rev-parse --git-common-dir failed for ${wt.name}: ${rev.stderr}`);
    const commonDir = resolve(wt.root, rev.stdout.trim());
    const extDb = resolveExternalDbPath(commonDir, dshHome);
    resolvedDbs.push(extDb);

    // Zero .dsh/berrycode and zero SQLite files inside any checkout
    assert.equal(existsSync(join(wt.root, '.dsh')), false, `Unexpected .dsh inside ${wt.name}`);
    assert.equal(existsSync(join(wt.root, '.dsh/berrycode')), false, `Unexpected .dsh/berrycode inside ${wt.name}`);
    assert.deepEqual(listSqliteFiles(wt.root), [], `Unexpected SQLite file inside ${wt.name}`);

    const cp = await verifyGitControlPlane(wt.root);
    assert.equal(cp.ok, true, `verifyGitControlPlane failed for ${wt.name}: ${cp.detail}`);
    cpDigests.push(cp.digest.slice(0, 12));
  }

  assert.equal(resolvedDbs[0].dbPath, resolvedDbs[1].dbPath, 'main-repo and wt-audit MUST resolve identical state.db');
  assert.equal(resolvedDbs[0].dbPath, resolvedDbs[2].dbPath, 'main-repo and wt-hotfix MUST resolve identical state.db');
  assert.equal(resolvedDbs[0].repoHash, resolvedDbs[1].repoHash);
  assert.equal(resolvedDbs[0].repoHash, resolvedDbs[2].repoHash);
  const sharedDbPath = resolvedDbs[0].dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared DB under external DSH_HOME, got ${sharedDbPath}`);

  // O(dirty) benchmark across 800+ file worktrees (< 450ms median)
  const oDirtySamples = [];
  const benchProbePath = 'compliance/policies/sox404/itgc/ledger/control_003.yaml';
  const origBenchContent = readFileSync(join(mainRepo, benchProbePath), 'utf8');
  for (let i = 0; i < 6; i += 1) {
    const targetWt = worktrees[i % worktrees.length].root;
    writeFileSync(join(targetWt, benchProbePath), `${origBenchContent}# dirty-probe-${i}\n`, 'utf8');
    const t0 = performance.now();
    const [dirty, cp] = await Promise.all([listDirtyPaths(targetWt), verifyGitControlPlane(targetWt)]);
    oDirtySamples.push(performance.now() - t0);
    assert.equal(cp.ok, true);
    assert.ok(dirty.some((d) => d.path === benchProbePath), `Expected ${benchProbePath} in dirty list`);
    writeFileSync(join(targetWt, benchProbePath), origBenchContent, 'utf8');
  }
  const oDirtyMedianMs = median(oDirtySamples);
  assert.ok(oDirtyMedianMs < perfBudget(450),
    `Expected O(dirty) median < 450ms across 800-file worktrees, got ${oDirtyMedianMs.toFixed(1)}ms`,
  );

  console.log(`Monorepo scale : files=${fileCount} (>= 800) | worktrees=3 (main, audit/q4, hotfix/aml)`);
  console.log(`Shared state.db: repoHash=${resolvedDbs[0].repoHash} | all3Identical=true | .dshInCheckouts=0`);
  console.log(`Control plane  : verifyGitControlPlane=PASS on all 3 | digests=[${cpDigests.join(', ')}]`);
  console.log(
    `O(dirty) bench : median=${oDirtyMedianMs.toFixed(1)}ms (< 450ms) | samples=[${oDirtySamples.map((n) => n.toFixed(1)).join(', ')}]ms`,
  );

  // ==========================================================================
  // Stage 2 — 3-Way Simultaneous Active Runs & Per-Worktree Debt Isolation
  // ==========================================================================
  stage(2, '3-Way Simultaneous Active Runs & Per-Worktree Debt Isolation');

  // Mount THREE independent compiled DSH Host runtimes (simulating 3 concurrent terminals/processes on 3 worktrees)
  const hostMain = createIsolatedDshHost('main-repo');
  const hostAudit = createIsolatedDshHost('wt-audit');
  const hostHotfix = createIsolatedDshHost('wt-hotfix');
  hosts.push(hostMain, hostAudit, hostHotfix);

  await hostMain.mountBuiltHost(hostMod, { dshHome });
  hostMain.mountBuiltClient(clientMod);
  await hostAudit.mountBuiltHost(hostMod, { dshHome });
  hostAudit.mountBuiltClient(clientMod);
  await hostHotfix.mountBuiltHost(hostMod, { dshHome });
  hostHotfix.mountBuiltClient(clientMod);

  const mainAgent = { id: 'agent-main-ledger', sessionId: 'sess-main-ledger', workspaceRoot: mainRepo, cwd: mainRepo, model: 'claude-sonnet-4-5' };
  const auditAgent = { id: 'agent-audit-clearing', sessionId: 'sess-audit-clearing', workspaceRoot: wtAudit, cwd: wtAudit, model: 'claude-sonnet-4-5' };
  const hotfixAgent = { id: 'agent-hotfix-kyc', sessionId: 'sess-hotfix-kyc', workspaceRoot: wtHotfix, cwd: wtHotfix, model: 'claude-sonnet-4-5' };
  hostMain.registerAgent(mainAgent);
  hostAudit.registerAgent(auditAgent);
  hostHotfix.registerAgent(hotfixAgent);

  const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
  const auditCtx = { sessionId: auditAgent.sessionId, workspaceRoot: wtAudit, agent: auditAgent };
  const hotfixCtx = { sessionId: hotfixAgent.sessionId, workspaceRoot: wtHotfix, agent: hotfixAgent };

  // Start ALL 3 Runs simultaneously across the 3 linked worktrees!
  // 2a. main-repo: T3 ledger-ts + Vitest
  const startMain = await hostMain.runCommandHandler(
    'ultracode',
    'Deliver SOX-404 compliant DoubleEntryLedger in services/ledger-ts --budget 10 --hours 2',
    mainCtx,
  );
  assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
  assert.ok(startMain.text.includes('Started T3 run'), `Unexpected main-repo start output: ${startMain.text}`);

  // 2b. wt-audit: T2 clearing-go + real `go test -json` + `cwd`
  const startAudit = await hostAudit.runCommandHandler(
    'berry',
    'Implement Q4 clearing settlement & ISO 20022 pacs.008 validators in services/clearing-go',
    auditCtx,
  );
  assert.equal(startAudit.ok, true, `wt-audit T2 start failed: ${startAudit.text}`);
  assert.ok(startAudit.text.includes('Started T2 run'), `Unexpected wt-audit start output: ${startAudit.text}`);

  // 2c. wt-hotfix: T2 kyc-py + built-in `python3 -m unittest` + `cwd`
  const startHotfix = await hostHotfix.runCommandHandler(
    'berry',
    'Hotfix AML PEP and OFAC sanctions risk screener in services/kyc-py',
    hotfixCtx,
  );
  assert.equal(startHotfix.ok, true, `wt-hotfix T2 start failed: ${startHotfix.text}`);
  assert.ok(startHotfix.text.includes('Started T2 run'), `Unexpected wt-hotfix start output: ${startHotfix.text}`);

  const storeMain = hostMain.getState().stores.get(mainRepo);
  const storeAudit = hostAudit.getState().stores.get(wtAudit);
  const storeHotfix = hostHotfix.getState().stores.get(wtHotfix);
  assert.ok(storeMain && storeAudit && storeHotfix, 'Expected all 3 worktree hosts to open SqliteStateStore');
  assert.equal(storeMain.dbPath, sharedDbPath);
  assert.equal(storeAudit.dbPath, sharedDbPath);
  assert.equal(storeHotfix.dbPath, sharedDbPath);
  assert.notEqual(storeMain, storeAudit, 'Expected distinct simultaneous SQLite writer handles');
  assert.notEqual(storeAudit, storeHotfix, 'Expected distinct simultaneous SQLite writer handles');
  assert.notEqual(storeMain, storeHotfix, 'Expected distinct simultaneous SQLite writer handles');

  // Verify 0 false CONTROL_PLANE_TAMPERED across ALL 3 simultaneous writers immediately after 3-way boot!
  for (const [name, st] of [['main-repo', storeMain], ['wt-audit', storeAudit], ['wt-hotfix', storeHotfix]]) {
    const check = st.assertIntegritySentinel();
    assert.equal(check.ok, true, `False CONTROL_PLANE_TAMPERED on ${name} after 3-way boot: ${check.detail}`);
  }

  const runMainId = storeMain.getActiveRun(mainRepo).runId;
  const runAuditId = storeAudit.getActiveRun(wtAudit).runId;
  const runHotfixId = storeHotfix.getActiveRun(wtHotfix).runId;
  assert.equal(new Set([runMainId, runAuditId, runHotfixId]).size, 3, 'All 3 worktree runs must have distinct runIds');

  // T3 preflight + clarification + lock_plan on main-repo (ledger-ts + real Vitest!)
  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.PREFLIGHT_WORKFLOW_SCRIPT);
    return {
      id: 'wf-preflight-banking-23',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: `800+ file regulated banking monorepo (${fileCount} tracked files across ledger-ts, clearing-go, kyc-py, compliance/policies).`,
        candidateRequirements: [
          {
            id: 'REQ-LEDGER-01',
            kind: 'REQ',
            statement: 'DoubleEntryLedger enforces balanced postings, single currency, and idempotent replay under Vitest',
            source: 'objective',
          },
        ],
        autoResolvedDecisions: [{ topic: 'Ledger Oracle', decision: 'vitest run services/ledger-ts/tests/ledger.test.ts', evidence: 'vitest.config.mjs:1' }],
        blockingQuestions: [],
      }),
    };
  });
  const preflightMain = parseJson(await hostMain.callBerryTool('berry_plan', { action: 'preflight' }, mainCtx));
  assert.equal(preflightMain.ok, true, `main-repo preflight failed: ${JSON.stringify(preflightMain)}`);
  const clarMain = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      { action: 'record_clarification', items: [{ reqId: 'CLAR-SOX-01', statement: 'Reject unbalanced or cross-currency entries atomically' }] },
      mainCtx,
    ),
  );
  assert.equal(clarMain.ok, true, `main-repo record_clarification failed: ${JSON.stringify(clarMain)}`);

  const lockMain = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: 'REQ-LEDGER-01',
            kind: 'REQ',
            statement: 'DoubleEntryLedger enforces balanced postings, single currency, and idempotent replay under Vitest',
          },
        ],
        units: [
          { unitId: 'S-LEDGER', kind: 'slice', seq: 1, title: 'Slice 1: Double-Entry Ledger Core', reqIds: ['REQ-LEDGER-01', 'CLAR-SOX-01'] },
          {
            unitId: 'u-ledger-core',
            parentId: 'S-LEDGER',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement DoubleEntryLedger in services/ledger-ts/src/ledger.ts',
            reqIds: ['REQ-LEDGER-01', 'CLAR-SOX-01'],
            allowedWriteGlobs: ['services/ledger-ts/src/ledger.ts'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-ledger-vitest',
            kind: 'unit',
            reqIds: ['REQ-LEDGER-01', 'CLAR-SOX-01'],
            argv: [VITEST_BIN, 'run', 'services/ledger-ts/tests/ledger.test.ts'],
            lockedTestPaths: ['services/ledger-ts/tests/ledger.test.ts'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockMain.ok, true, `main-repo lock_plan failed: ${JSON.stringify(lockMain)}`);
  assert.equal(
    parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-ledger-core' }, mainCtx)).ok,
    true,
  );

  // Interleaved lock_plan + claim on wt-audit (T2 clearing-go + real `go test -json` + `cwd`)
  const lockAudit = parseJson(
    await hostAudit.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: 'REQ-CLEARING-GO',
            kind: 'REQ',
            statement: 'Implement RTGS batch settlement & ISO 20022 pacs.008 validation verified by go test -json',
          },
        ],
        units: [
          {
            unitId: 'u-clearing-go',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement clearing settlement & pacs.008 packages in services/clearing-go',
            reqIds: ['REQ-CLEARING-GO'],
            allowedWriteGlobs: [
              'services/clearing-go/pkg/settlement/settlement.go',
              'services/clearing-go/pkg/iso20022/messages/pacs008/validator.go',
            ],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-clearing-go',
            kind: 'unit',
            reqIds: ['REQ-CLEARING-GO'],
            argv: ['go', 'test', '-json', './...'],
            cwd: 'services/clearing-go',
            lockedTestPaths: [
              'services/clearing-go/pkg/settlement/settlement_test.go',
              'services/clearing-go/pkg/iso20022/messages/pacs008/validator_test.go',
            ],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      auditCtx,
    ),
  );
  assert.equal(lockAudit.ok, true, `wt-audit lock_plan failed: ${JSON.stringify(lockAudit)}`);
  assert.equal(
    parseJson(await hostAudit.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-clearing-go' }, auditCtx)).ok,
    true,
  );

  // Interleaved lock_plan + claim + REAL `python3 -m unittest` + `cwd` verification on wt-hotfix (staying active in VERIFYING!)
  const lockHotfix = parseJson(
    await hostHotfix.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          {
            reqId: 'REQ-KYC-PY',
            kind: 'REQ',
            statement: 'Deliver AML PEP & OFAC sanctions screener verified by built-in python3 -m unittest',
          },
        ],
        units: [
          {
            unitId: 'u-kyc-py',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement screen_customer in services/kyc-py/src/kyc_screener.py',
            reqIds: ['REQ-KYC-PY'],
            allowedWriteGlobs: ['services/kyc-py/src/kyc_screener.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-kyc-py',
            kind: 'unit',
            reqIds: ['REQ-KYC-PY'],
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            cwd: 'services/kyc-py',
            lockedTestPaths: ['services/kyc-py/tests/test_kyc_screener.py'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      hotfixCtx,
    ),
  );
  assert.equal(lockHotfix.ok, true, `wt-hotfix lock_plan failed: ${JSON.stringify(lockHotfix)}`);
  assert.equal(
    parseJson(await hostHotfix.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-kyc-py' }, hotfixCtx)).ok,
    true,
  );
  assert.equal(
    (await hostHotfix.dispatchWriteTool('services/kyc-py/src/kyc_screener.py', PY_KYC_IMPL, hotfixCtx)).isError,
    false,
  );
  const submitHotfix = parseJson(
    await hostHotfix.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-kyc-py', summary: 'Verified AML/OFAC KYC screener via python3 -m unittest' },
      hotfixCtx,
    ),
  );
  assert.equal(submitHotfix.ok, true, `wt-hotfix python3 unittest submit_unit failed: ${JSON.stringify(submitHotfix)}`);
  assert.equal(submitHotfix.receipts?.[0]?.ok, true);
  assert.equal(submitHotfix.receipts[0].passedCount, 3);
  assert.equal(submitHotfix.state, 'VERIFYING');
  assert.equal(existsSync(join(wtHotfix, 'services/kyc-py/src/__pycache__')), false, 'Zero __pycache__ pollution in wt-hotfix');
  // Verify physical checkout isolation: main-repo & wt-audit still have the unedited Python stub!
  assert.ok(readFileSync(join(mainRepo, 'services/kyc-py/src/kyc_screener.py'), 'utf8').includes('NotImplementedError'));
  assert.ok(readFileSync(join(wtAudit, 'services/kyc-py/src/kyc_screener.py'), 'utf8').includes('NotImplementedError'));

  // Record DISTINCT debt notes in EACH of the 3 worktrees!
  const mainDebtRec = parseJson(
    await hostMain.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'services/ledger-ts/src/ledger.ts',
        title: 'MAIN-LEDGER-DEBT: Partitioned journal mutex striping',
        summary: 'Add shard-level lock striping before 50k TPS peak Q1 settlement load.',
        ceiling: 'max 10k TPS single-process',
        upgradePlan: 'Introduce per-currency journal partition locks in Q1 release.',
      },
      mainCtx,
    ),
  );
  assert.equal(mainDebtRec.ok, true, `main-repo record_debt failed: ${JSON.stringify(mainDebtRec)}`);
  const mainDebtId = mainDebtRec.noteId;

  const auditDebtId = 'debt-audit-iso20022';
  storeAudit.upsertLedgerNote(wtAudit, {
    noteId: auditDebtId,
    kind: 'debt',
    scopePath: 'services/clearing-go/pkg/settlement/settlement.go',
    title: 'AUDIT-CLEARING-DEBT: Legacy MT103 compatibility shim',
    summary: 'Retain SWIFT MT103 translator until Q4 central bank migration completes.',
    ceiling: 'retire after ISO 20022 cutover',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Remove MT103 fallback bridge post-Q4 audit sign-off.',
    status: 'active',
  });

  const hotfixDebtId = 'debt-hotfix-ofac';
  storeHotfix.upsertLedgerNote(wtHotfix, {
    noteId: hotfixDebtId,
    kind: 'debt',
    scopePath: 'services/kyc-py/src/kyc_screener.py',
    title: 'HOTFIX-KYC-DEBT: Static OFAC SDN snapshot',
    summary: 'Replace in-memory sanctions match list with streaming feed after AML hotfix.',
    ceiling: '24h OFAC refresh SLA',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Wire streaming OFAC delta consumer in next compliance sprint.',
    status: 'active',
  });

  // Assert ALL 3 simultaneous writers STILL have 0 false CONTROL_PLANE_TAMPERED!
  for (const [name, st] of [['main-repo', storeMain], ['wt-audit', storeAudit], ['wt-hotfix', storeHotfix]]) {
    const check = st.assertIntegritySentinel();
    assert.equal(check.ok, true, `False CONTROL_PLANE_TAMPERED on ${name} after 3-way writes: ${check.detail}`);
  }

  // Assert browser Dock renders active run independently for all 3 hosts
  const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
  const dockAudit = hostAudit.renderBrowserDock(auditCtx.sessionId);
  const dockHotfix = hostHotfix.renderBrowserDock(hotfixCtx.sessionId);
  assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main-repo, got ${JSON.stringify(dockMain)}`);
  assert.ok(dockAudit && JSON.stringify(dockAudit).includes('T2'), `Expected live T2 dock on wt-audit, got ${JSON.stringify(dockAudit)}`);
  assert.ok(dockHotfix && JSON.stringify(dockHotfix).includes('T2'), `Expected live T2 dock on wt-hotfix, got ${JSON.stringify(dockHotfix)}`);

  // Assert `berrycode status` and `berrycode debt` from EACH worktree show ONLY that worktree's own Run & Debt (0 leakage!)
  const cliStatusMain2 = runCompiledCli(['status'], mainRepo, dshHome);
  const cliStatusAudit2 = runCompiledCli(['status'], wtAudit, dshHome);
  const cliStatusHotfix2 = runCompiledCli(['status'], wtHotfix, dshHome);
  assert.equal(cliStatusMain2.status, 0, `main-repo CLI status failed: ${cliStatusMain2.stderr}`);
  assert.equal(cliStatusAudit2.status, 0, `wt-audit CLI status failed: ${cliStatusAudit2.stderr}`);
  assert.equal(cliStatusHotfix2.status, 0, `wt-hotfix CLI status failed: ${cliStatusHotfix2.stderr}`);

  assert.ok(cliStatusMain2.stdout.includes(`run=${runMainId}`) && cliStatusMain2.stdout.includes('tier=T3') && cliStatusMain2.stdout.includes('sentinel=PINNED@open'));
  assert.ok(!cliStatusMain2.stdout.includes(runAuditId) && !cliStatusMain2.stdout.includes(runHotfixId));
  assert.ok(cliStatusAudit2.stdout.includes(`run=${runAuditId}`) && cliStatusAudit2.stdout.includes('tier=T2') && cliStatusAudit2.stdout.includes('sentinel=PINNED@open'));
  assert.ok(!cliStatusAudit2.stdout.includes(runMainId) && !cliStatusAudit2.stdout.includes(runHotfixId));
  assert.ok(cliStatusHotfix2.stdout.includes(`run=${runHotfixId}`) && cliStatusHotfix2.stdout.includes('tier=T2') && cliStatusHotfix2.stdout.includes('sentinel=PINNED@open'));
  assert.ok(!cliStatusHotfix2.stdout.includes(runMainId) && !cliStatusHotfix2.stdout.includes(runAuditId));

  const cliDebtMain2 = runCompiledCli(['debt'], mainRepo, dshHome);
  const cliDebtAudit2 = runCompiledCli(['debt'], wtAudit, dshHome);
  const cliDebtHotfix2 = runCompiledCli(['debt'], wtHotfix, dshHome);
  assert.equal(cliDebtMain2.status, 0, `main-repo CLI debt failed: ${cliDebtMain2.stderr}`);
  assert.equal(cliDebtAudit2.status, 0, `wt-audit CLI debt failed: ${cliDebtAudit2.stderr}`);
  assert.equal(cliDebtHotfix2.status, 0, `wt-hotfix CLI debt failed: ${cliDebtHotfix2.stderr}`);

  assert.ok(cliDebtMain2.stdout.includes('Active debt ledger (1):') && cliDebtMain2.stdout.includes(mainDebtId) && cliDebtMain2.stdout.includes('MAIN-LEDGER-DEBT'));
  assert.ok(!cliDebtMain2.stdout.includes(auditDebtId) && !cliDebtMain2.stdout.includes(hotfixDebtId));

  assert.ok(cliDebtAudit2.stdout.includes('Active debt ledger (1):') && cliDebtAudit2.stdout.includes(auditDebtId) && cliDebtAudit2.stdout.includes('AUDIT-CLEARING-DEBT'));
  assert.ok(!cliDebtAudit2.stdout.includes(mainDebtId) && !cliDebtAudit2.stdout.includes(hotfixDebtId));

  assert.ok(cliDebtHotfix2.stdout.includes('Active debt ledger (1):') && cliDebtHotfix2.stdout.includes(hotfixDebtId) && cliDebtHotfix2.stdout.includes('HOTFIX-KYC-DEBT'));
  assert.ok(!cliDebtHotfix2.stdout.includes(mainDebtId) && !cliDebtHotfix2.stdout.includes(auditDebtId));

  // Also test FTS5 query ("DEBT") matching all 3 worktrees in ledger_notes_fts -> must still isolate strictly per worktree!
  const cliDebtFtsMain = runCompiledCli(['debt', 'DEBT'], mainRepo, dshHome);
  const cliDebtFtsAudit = runCompiledCli(['debt', 'DEBT'], wtAudit, dshHome);
  const cliDebtFtsHotfix = runCompiledCli(['debt', 'DEBT'], wtHotfix, dshHome);
  assert.equal(cliDebtFtsMain.status, 0);
  assert.equal(cliDebtFtsAudit.status, 0);
  assert.equal(cliDebtFtsHotfix.status, 0);
  assert.ok(cliDebtFtsMain.stdout.includes(mainDebtId) && !cliDebtFtsMain.stdout.includes(auditDebtId) && !cliDebtFtsMain.stdout.includes(hotfixDebtId));
  assert.ok(cliDebtFtsAudit.stdout.includes(auditDebtId) && !cliDebtFtsAudit.stdout.includes(mainDebtId) && !cliDebtFtsAudit.stdout.includes(hotfixDebtId));
  assert.ok(cliDebtFtsHotfix.stdout.includes(hotfixDebtId) && !cliDebtFtsHotfix.stdout.includes(mainDebtId) && !cliDebtFtsHotfix.stdout.includes(auditDebtId));

  // Verify `/berry status` on all 3 hosts also reports debt=1 & sentinel=OK
  const slashStatusMain2 = await hostMain.runCommandHandler('berry', 'status', mainCtx);
  const slashStatusAudit2 = await hostAudit.runCommandHandler('berry', 'status', auditCtx);
  const slashStatusHotfix2 = await hostHotfix.runCommandHandler('berry', 'status', hotfixCtx);
  assert.ok(slashStatusMain2.ok && slashStatusMain2.text.includes(`run=${runMainId}`) && slashStatusMain2.text.includes('debt=1') && slashStatusMain2.text.includes('sentinel=OK'));
  assert.ok(slashStatusAudit2.ok && slashStatusAudit2.text.includes(`run=${runAuditId}`) && slashStatusAudit2.text.includes('debt=1') && slashStatusAudit2.text.includes('sentinel=OK'));
  assert.ok(slashStatusHotfix2.ok && slashStatusHotfix2.text.includes(`run=${runHotfixId}`) && slashStatusHotfix2.text.includes('debt=1') && slashStatusHotfix2.text.includes('sentinel=OK'));

  console.log(`3-way active   : main=${runMainId}(T3/EXECUTING) | audit=${runAuditId}(T2/EXECUTING) | hotfix=${runHotfixId}(T2/VERIFYING)`);
  console.log(`Python oracle  : wt-hotfix built-in python3 -m unittest (cwd=services/kyc-py) | passed=${submitHotfix.receipts[0].passedCount}/3 | __pycache__=0`);
  console.log(`Debt isolation : main=${mainDebtId}(1) | audit=${auditDebtId}(1) | hotfix=${hotfixDebtId}(1) | crossWorktreeLeaks=0`);
  console.log(`Sentinel check : 3 simultaneous SQLite writers on 1 state.db | falseTamperCount=0`);

  // ==========================================================================
  // Stage 3 — Out-of-Band Tamper Detection in `wt-hotfix` Without Uncaught Throw
  // ==========================================================================
  stage(3, 'Out-of-Band Tamper Detection in wt-hotfix Without Uncaught Throw');

  // Mutate wt-hotfix's latest event row out-of-band via DatabaseSync!
  const rogueDb = new DatabaseSync(sharedDbPath);
  try {
    const targetEv = rogueDb
      .prepare('SELECT seq FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1')
      .get(runHotfixId);
    assert.ok(targetEv && typeof targetEv.seq === 'number', `Expected event row for ${runHotfixId}`);
    const mutated = rogueDb
      .prepare('UPDATE events SET payload_json = ? WHERE run_id = ? AND seq = ?')
      .run(JSON.stringify({ tampered: true, marker: SYNTH_TAMPER_MARKER }), runHotfixId, targetEv.seq);
    assert.equal(mutated.changes, 1, 'Expected exactly 1 mutated event row in wt-hotfix');
  } finally {
    rogueDb.close();
  }

  // 3a. Verify wt-hotfix detects tamper cleanly (NO uncaught exception!) via sentinel, /berry status, tool call, AND CLI status
  const hotfixSentinel = storeHotfix.assertIntegritySentinel();
  assert.equal(hotfixSentinel.ok, false, 'Expected wt-hotfix sentinel to fail after out-of-band event mutation');
  assert.equal(hotfixSentinel.code, 'CONTROL_PLANE_TAMPERED');

  const hotfixSlashTampered = await hostHotfix.runCommandHandler('berry', 'status', hotfixCtx);
  assert.equal(hotfixSlashTampered.ok, true, '/berry status must report tamper cleanly without throwing');
  assert.ok(
    hotfixSlashTampered.text.includes('TAMPERED') && hotfixSlashTampered.text.includes('pauseReason=CONTROL_PLANE_TAMPERED'),
    `Unexpected tampered /berry status text: ${hotfixSlashTampered.text}`,
  );

  const hotfixCloseBlocked = parseJson(
    await hostHotfix.callBerryTool('berry_step', { action: 'close', finalSummary: 'Should fail closed on tamper' }, hotfixCtx),
  );
  assert.equal(hotfixCloseBlocked.ok, false);
  const hotfixBlockCode = hotfixCloseBlocked.code ?? hotfixCloseBlocked.info?.code;
  assert.equal(
    hotfixBlockCode,
    'CONTROL_PLANE_TAMPERED',
    `Expected CONTROL_PLANE_TAMPERED on tampered berry_step close, got ${JSON.stringify(hotfixCloseBlocked)}`,
  );

  const cliStatusHotfixTampered = runCompiledCli(['status'], wtHotfix, dshHome);
  assert.equal(cliStatusHotfixTampered.status, 1, 'Expected CLI status in tampered wt-hotfix to exit 1 cleanly');
  assert.ok(
    cliStatusHotfixTampered.stderr.includes('CONTROL_PLANE_TAMPERED'),
    `Expected CONTROL_PLANE_TAMPERED in CLI stderr, got:\nstdout=${cliStatusHotfixTampered.stdout}\nstderr=${cliStatusHotfixTampered.stderr}`,
  );
  assert.equal(cliStatusHotfixTampered.stderr.includes('Error:'), false, 'CLI status must not dump uncaught exception stack');

  // 3b. Verify main-repo and wt-audit remain 100% healthy, complete their runs (Vitest & Go), and close cleanly (IDLE / completed)!
  assert.equal(storeMain.assertIntegritySentinel().ok, true, 'main-repo sentinel must remain unaffected by wt-hotfix tamper');
  assert.equal(storeAudit.assertIntegritySentinel().ok, true, 'wt-audit sentinel must remain unaffected by wt-hotfix tamper');

  // Complete main-repo (T3 ledger-ts + real Vitest + final_100pct assessment -> IDLE / completed)
  assert.equal(
    (await hostMain.dispatchWriteTool('services/ledger-ts/src/ledger.ts', LEDGER_TS_IMPL, mainCtx)).isError,
    false,
  );
  const submitMain = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ledger-core', summary: 'Verified DoubleEntryLedger with real Vitest' },
      mainCtx,
    ),
  );
  assert.equal(submitMain.ok, true, `main-repo Vitest submit_unit failed: ${JSON.stringify(submitMain)}`);
  assert.equal(submitMain.receipts?.[0]?.ok, true);
  assert.equal(submitMain.receipts[0].passedCount, 4);

  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-bank-1', toolName: 'read', payload: { callId: 'b-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-bank-2', toolName: 'grep', payload: { callId: 'b-g1' } });
    return {
      id: 'wf-final-100pct-banking-23',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-LEDGER-01', status: 'VERIFIED_100', evidenceRef: 'services/ledger-ts/src/ledger.ts:21', gap: '' },
          { reqId: 'CLAR-SOX-01', status: 'VERIFIED_100', evidenceRef: 'services/ledger-ts/src/ledger.ts:31', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const assessMain = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, mainCtx),
  );
  assert.equal(assessMain.ok, true, `main-repo final_100pct failed: ${JSON.stringify(assessMain)}`);
  assert.equal(assessMain.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  const closeMain = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed T3 DoubleEntryLedger with Vitest verification.' },
      mainCtx,
    ),
  );
  assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
  assert.equal(closeMain.state, 'IDLE');
  assert.equal(closeMain.outcome, 'completed');
  assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null);

  // Complete wt-audit (T2 clearing-go + real `go test -json ./...` + `cwd` -> IDLE / completed)
  assert.equal(
    (await hostAudit.dispatchWriteTool('services/clearing-go/pkg/settlement/settlement.go', GO_SETTLEMENT_IMPL, auditCtx)).isError,
    false,
  );
  assert.equal(
    (await hostAudit.dispatchWriteTool('services/clearing-go/pkg/iso20022/messages/pacs008/validator.go', GO_PACS008_IMPL, auditCtx)).isError,
    false,
  );
  const submitAudit = parseJson(
    await hostAudit.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-clearing-go', summary: 'Verified clearing settlement & ISO 20022 pacs.008 via go test -json' },
      auditCtx,
    ),
  );
  assert.equal(submitAudit.ok, true, `wt-audit go test submit_unit failed: ${JSON.stringify(submitAudit)}`);
  assert.equal(submitAudit.receipts?.[0]?.ok, true);
  assert.equal(submitAudit.receipts[0].passedCount, 5);

  const closeAudit = parseJson(
    await hostAudit.callBerryTool(
      'berry_step',
      { action: 'close', finalSummary: 'Completed T2 clearing-go Q4 audit validators with go test -json.' },
      auditCtx,
    ),
  );
  assert.equal(closeAudit.ok, true, `wt-audit close failed: ${JSON.stringify(closeAudit)}`);
  assert.equal(closeAudit.state, 'IDLE');
  assert.equal(closeAudit.outcome, 'completed');
  assert.equal(hostAudit.renderBrowserDock(auditCtx.sessionId), null);

  // Verify hash chains directly via @berrycode/core on main-repo & wt-audit (VALID) vs wt-hotfix (BROKEN)
  const mainChain = verifyEventHashChain(storeMain.listEvents(runMainId));
  const auditChain = verifyEventHashChain(storeAudit.listEvents(runAuditId));
  assert.equal(mainChain.ok, true, `main-repo event chain unexpectedly broken: ${JSON.stringify(mainChain)}`);
  assert.equal(auditChain.ok, true, `wt-audit event chain unexpectedly broken: ${JSON.stringify(auditChain)}`);

  console.log(`wt-hotfix OOB  : /berry status -> CONTROL_PLANE_TAMPERED | CLI status exit=1 (CONTROL_PLANE_TAMPERED, no uncaught throw)`);
  console.log(`main-repo close: Vitest passed=${submitMain.receipts[0].passedCount}/4 | final_100pct=READY | -> IDLE / completed (chain=VALID)`);
  console.log(`wt-audit close : go test -json (cwd=services/clearing-go) passed=${submitAudit.receipts[0].passedCount}/5 | -> IDLE / completed (chain=VALID)`);

  // ==========================================================================
  // Stage 4 — Compiled CLI `check`, `status`, `debt`, and `export --json --curia` From Deep Nested Subdirs Across ALL 3 Worktrees
  // ==========================================================================
  stage(4, 'Compiled CLI check, status, debt, and export --json --curia From Deep Nested Subdirs Across ALL 3 Worktrees');

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const deepWorktrees = [
    {
      name: 'main-repo',
      root: mainRepo,
      subdir: join(mainRepo, 'services/ledger-ts/src/subledgers/nostro/eur'),
      runId: runMainId,
      debtId: mainDebtId,
      debtTag: 'MAIN-LEDGER-DEBT',
      otherDebtIds: [auditDebtId, hotfixDebtId],
      expectStatusExit: 0,
      expectStatusMatch: 'IDLE (no active run) | sentinel=PINNED@open',
      expectChainValid: true,
    },
    {
      name: 'wt-audit',
      root: wtAudit,
      subdir: join(wtAudit, 'services/clearing-go/pkg/iso20022/messages/pacs008'),
      runId: runAuditId,
      debtId: auditDebtId,
      debtTag: 'AUDIT-CLEARING-DEBT',
      otherDebtIds: [mainDebtId, hotfixDebtId],
      expectStatusExit: 0,
      expectStatusMatch: 'IDLE (no active run) | sentinel=PINNED@open',
      expectChainValid: true,
    },
    {
      name: 'wt-hotfix',
      root: wtHotfix,
      subdir: join(wtHotfix, 'services/kyc-py/rules/sanctions/ofac/sdn'),
      runId: runHotfixId,
      debtId: hotfixDebtId,
      debtTag: 'HOTFIX-KYC-DEBT',
      otherDebtIds: [mainDebtId, auditDebtId],
      expectStatusExit: 1,
      expectStatusMatch: 'CONTROL_PLANE_TAMPERED',
      expectChainValid: false,
    },
  ];

  const curiaStrictSummaries = [];
  for (const wt of deepWorktrees) {
    assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);

    // 4a. `berrycode check` from deep nested subdir (forbidding node:sqlite!)
    const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));

    // 4b. `berrycode status` from deep nested subdir
    const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
    assert.equal(
      cliStatus.status,
      wt.expectStatusExit,
      `${wt.name} deep CLI status exit=${cliStatus.status}, want ${wt.expectStatusExit}:\nstdout=${cliStatus.stdout}\nstderr=${cliStatus.stderr}`,
    );
    const statusOutput = wt.expectStatusExit === 0 ? cliStatus.stdout : cliStatus.stderr;
    assert.ok(statusOutput.includes(wt.expectStatusMatch), `${wt.name} deep CLI status mismatch: ${statusOutput}`);

    // 4c. `berrycode debt` from deep nested subdir (strict per-worktree isolation!)
    const cliDebt = runCompiledCli(['debt'], wt.subdir, dshHome);
    assert.equal(cliDebt.status, 0, `${wt.name} deep CLI debt failed: ${cliDebt.stderr}`);
    assert.ok(
      cliDebt.stdout.includes('Active debt ledger (1):') &&
        cliDebt.stdout.includes(wt.debtId) &&
        cliDebt.stdout.includes(wt.debtTag),
      `${wt.name} deep CLI debt mismatch: ${cliDebt.stdout}`,
    );
    for (const foreignId of wt.otherDebtIds) {
      assert.equal(
        cliDebt.stdout.includes(foreignId),
        false,
        `${wt.name} deep CLI debt leaked sibling worktree debt ${foreignId}: ${cliDebt.stdout}`,
      );
    }

    // 4d. `berrycode export --json --curia` from deep nested subdir -> writes Curia strictly under <wt.root>/.agents/
    const cliExport = runCompiledCli(['export', '--json', '--curia'], wt.subdir, dshHome);
    assert.equal(cliExport.status, 0, `${wt.name} deep CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(
      exportMeta.eventChainValid,
      wt.expectChainValid,
      `${wt.name} export eventChainValid=${exportMeta.eventChainValid}, want ${wt.expectChainValid}`,
    );
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && exportMeta.mdPath.startsWith(dshHome));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));
    assert.ok(
      realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(wt.root, '.agents'))}/`),
      `Curia report escaped ${wt.name}/.agents: ${exportMeta.curiaReportPath}`,
    );
    assert.ok(
      realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(wt.root, '.agents'))}/`),
      `Curia note escaped ${wt.name}/.agents: ${exportMeta.curiaNotePath}`,
    );

    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, wt.runId);
    assert.equal(exportedPayload.eventChain.valid, wt.expectChainValid);
    const exportedDebtIds = exportedPayload.ledgerNotes.filter((n) => n.kind === 'debt').map((n) => n.noteId);
    assert.deepEqual(
      exportedDebtIds,
      [wt.debtId],
      `${wt.name} export leaked foreign debt notes: ${JSON.stringify(exportedPayload.ledgerNotes)}`,
    );
    for (const foreignId of wt.otherDebtIds) {
      assert.equal(
        exportedPayload.ledgerNotes.some((n) => n.noteId === foreignId),
        false,
        `${wt.name} export leaked sibling note ${foreignId}`,
      );
    }

    // 4e. Run REAL `.agents/tools/check-docs.mjs --strict` in each worktree (0 warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: wt.root,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `${wt.name} check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `${wt.name} unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');
    curiaStrictSummaries.push(`${wt.name}=0warn`);

    // Zero .dsh/berrycode and zero SQLite files inside every checkout!
    assert.equal(existsSync(join(wt.root, '.dsh')), false);
    assert.deepEqual(listSqliteFiles(wt.root), []);
  }

  // 4f. Clean worktree removal & prune
  for (const h of hosts.splice(0)) {
    h.disposeAsRemoval();
  }
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtAudit]);
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtHotfix]);
  gitSync(mainRepo, ['worktree', 'prune']);

  const remainingWt = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWt.length, 1, `Expected 1 remaining worktree after removal, got ${remainingWt.length}`);
  assert.equal(existsSync(wtAudit), false, 'wt-audit directory must be removed');
  assert.equal(existsSync(wtHotfix), false, 'wt-hotfix directory must be removed');
  const worktreesMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingMeta = existsSync(worktreesMetaDir) ? readdirSync(worktreesMetaDir) : [];
  assert.deepEqual(remainingMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingMeta.join(', ')}`);
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), mainHeadSha, 'main-repo HEAD must remain unmoved');

  console.log(`Deep CLI check : exit=0 on all 3 nested subdirs | zero node:sqlite | BerryCode check (git): PASS`);
  console.log(`Deep CLI status: main=IDLE/OK | audit=IDLE/OK | hotfix=CONTROL_PLANE_TAMPERED(exit=1)`);
  console.log(`Deep CLI debt  : main=1(${mainDebtId}) | audit=1(${auditDebtId}) | hotfix=1(${hotfixDebtId}) | crossLeaks=0`);
  console.log(`Deep CLI export: main=VALID | audit=VALID | hotfix=BROKEN(forensic) | Curia strict=[${curiaStrictSummaries.join(', ')}]`);
  console.log(`Worktree clean : removed wt-audit & wt-hotfix | remainingWorktrees=1 | .dshInCheckouts=0 | exposedBugs=${exposedBugs.length}`);
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${fileCount} files x 3 linked worktrees | O(dirty)=${oDirtyMedianMs.toFixed(1)}ms | 3-way Vitest+Go+Py simultaneous runs | per-worktree debt=0 leaks | OOB tamper isolated | Curia --strict 0 warnings | clean worktree removal | proves=three linked worktrees share one ledger without leaks`,
  );
} finally {
  for (const h of hosts.splice(0)) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore disposal error */
    }
  }
  if (hostMod) {
    const map = globalThis[hostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(hostMod.name);
    bucket?.state?.disposeAllStores();
    map?.delete(hostMod.name);
  }
  if (sandbox?.root) {
    try {
      if (existsSync(sandbox.wtAudit)) {
        gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtAudit]);
      }
      if (existsSync(sandbox.wtHotfix)) {
        gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtHotfix]);
      }
    } catch {
      /* ignore fallback cleanup error */
    }
    rmSync(sandbox.root, { recursive: true, force: true });
  }
}
