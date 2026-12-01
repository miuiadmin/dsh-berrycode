#!/usr/bin/env node
/**
 * Large-Project Demo #61:
 * 4,000-File Fintech Ledger — Deep `git stash` Stack + Orphan-Branch Worktree +
 * Amend-Chain History Rewrite.
 *
 * Architecture:
 *   - A single main repo seeded via `git fast-import` with 4,000+ files and a
 *     20-commit `main` branch (ledger-ts TS+vitest, settle-go real `go test -json`,
 *     audit-py real `unittest`), plus a linked worktree `wt-release` created ON an
 *     orphan `release-notes` branch. Both checkouts share ONE external SQLite DB.
 *
 * Stages:
 *   1. Deep stash stack: 5 nested `git stash push -u` layers (layer 5 `-u -a` sweeps
 *      ignored too). Verify `refs/stash` is hidden from the branch list & crash refs
 *      & dirty detection; characterize `-u` (leaves ignored) vs `-u -a` (sweeps ignored).
 *      A real `git stash pop` CONFLICT (UU + AUTO_MERGE, no MERGE_HEAD) is characterized
 *      mid-conflict: the engine fails closed and rolls the UU back (stash entry survives).
 *      Stash-based WIP preservation across BerryCode crash recovery (engine + compiled CLI
 *      `rollback`): stash entries must survive rollback byte-untouched.
 *   2. Orphan branch: `git checkout --orphan release-notes` + commit -> unborn-like HEAD
 *      with existing objects. Characterize compiled CLI check/status + engine
 *      inspectGitHead/control-plane/snapshot on the unborn state, then add a linked
 *      worktree ON the orphan branch.
 *   3. Amend-chain: 5x `git commit --amend` rewriting `main` HEAD while a BerryCode T2 run
 *      is active on ANOTHER worktree (wt-release) sharing state.db. baseCommitSha stays
 *      resolvable; cross-worktree control-plane digest stays stable; crash refs pin old
 *      objects and `git gc --prune=now` keeps every crash-ref object (a dangling control
 *      blob IS pruned, proving gc really ran).
 *   4. T2 closeout (3 real built-in oracles, 0 custom verifiers, dynamic-secret
 *      SECRET_EXPOSURE caught) + compiled CLI check/status/export --json --curia +
 *      real check-docs.mjs --strict (0 warnings) + purity/cleanup audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with isolated temp repos + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-stash-orphan-amend-demo.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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

const COMMIT_COUNT = 20;
const CATALOG_PER_SERVICE = 1333; // 3 x 1333 = 3999 catalog files + core/root files => 4000+

// Dynamically assembled synthetic secrets (random per run) so Dogfood Diff Guard stays clean.
const RAND_HEX = randomBytes(8).toString('hex');
const SYNTH_LEDGER_API_KEY = ['sk', 'proj', `LedgerRoutingKey${RAND_HEX}`].join('-');
const SYNTH_SETTLE_TOKEN = ['ghp', `SettleMarginToken${RAND_HEX}`].join('_');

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
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo61=${tag}-${++importSeq}-${Date.now()}`);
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

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Fintech Ledger Maintainer',
  GIT_AUTHOR_EMAIL: 'ledger@berrycode.local',
  GIT_COMMITTER_NAME: 'Fintech Ledger Maintainer',
  GIT_COMMITTER_EMAIL: 'ledger@berrycode.local',
  GIT_EDITOR: 'true',
  EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  LC_ALL: 'C',
};

function gitSync(cwd, args, extraEnv = {}, timeout = 120_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

function gitWithInput(cwd, args, input) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY },
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function listMatchingFiles(dirRoot, pred) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (pred(ent.name, true)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (pred(ent.name, false)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  walk(dirRoot);
  return found.sort();
}

// ============================================================================
// Fintech Ledger domain templates (ledger-ts vitest / settle-go go test -json / audit-py unittest)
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
  "describe('DoubleEntryLedger fintech invariants', () => {",
  "  it('posts balanced multi-leg journals and tracks account balances', () => {",
  '    const ledger = new DoubleEntryLedger();',
  "    const r = ledger.post('JRN-2026-0001', [",
  "      { accountId: 'nostro:eur:01', currency: 'EUR', side: 'DEBIT', amountCents: 250000 },",
  "      { accountId: 'clearing:sepa:01', currency: 'EUR', side: 'CREDIT', amountCents: 200000 },",
  "      { accountId: 'fee:settlement:eur', currency: 'EUR', side: 'CREDIT', amountCents: 50000 },",
  '    ]);',
  "    expect(r).toEqual({ entryId: 'JRN-2026-0001', currency: 'EUR', totalCents: 250000, replayed: false });",
  "    expect(ledger.balanceOf('nostro:eur:01')).toBe(250000);",
  "    expect(ledger.balanceOf('clearing:sepa:01')).toBe(-200000);",
  '  });',
  '',
  "  it('rejects unbalanced journals without mutating balances', () => {",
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

const GO_SETTLE_STUB = [
  'package settle',
  '',
  'import "errors"',
  '',
  '// Transfer is a single interbank clearing instruction.',
  'type Transfer struct {',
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
  '// EvaluateBatch computes gross volume and the RTGS escalation threshold.',
  'func EvaluateBatch(items []Transfer, reserveCapCents int64) (NetPosition, error) {',
  '\treturn NetPosition{}, errors.New("not implemented")',
  '}',
  '',
].join('\n');

const GO_SETTLE_IMPL = [
  'package settle',
  '',
  'import "errors"',
  '',
  '// Transfer is a single interbank clearing instruction.',
  'type Transfer struct {',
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
  '// EvaluateBatch computes gross volume and the RTGS escalation threshold.',
  'func EvaluateBatch(items []Transfer, reserveCapCents int64) (NetPosition, error) {',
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

const GO_SETTLE_TEST = [
  'package settle',
  '',
  'import "testing"',
  '',
  'func TestEvaluateBatchWithinReserve(t *testing.T) {',
  '\tpos, err := EvaluateBatch([]Transfer{',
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
  '\tpos, err := EvaluateBatch([]Transfer{',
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
  '\tif _, err := EvaluateBatch([]Transfer{{DebtorBIC: "DEUTDEFF", CreditorBIC: "DEUTDEFF", AmountCents: 100}}, 5000); err == nil {',
  '\t\tt.Fatal("expected error for identical debtor/creditor BIC")',
  '\t}',
  '}',
  '',
  'func TestEvaluateBatchRejectsEmpty(t *testing.T) {',
  '\tif _, err := EvaluateBatch(nil, 5000); err == nil {',
  '\t\tt.Fatal("expected error for empty clearing batch")',
  '\t}',
  '}',
  '',
].join('\n');

const PY_AUDIT_STUB = [
  '"""Fintech transaction audit screener (stub)."""',
  '',
  '',
  'def screen_transaction(amount_cents, flags, jurisdiction):',
  '    raise NotImplementedError("not implemented")',
  '',
].join('\n');

const PY_AUDIT_IMPL = [
  '"""Fintech transaction audit screener."""',
  '',
  'SANCTIONS_PREFIX = "OFAC-SDN-"',
  'HIGH_VOLUME_CENTS = 100_000',
  '',
  '',
  'def screen_transaction(amount_cents, flags, jurisdiction):',
  '    reasons = []',
  '    score = 10',
  '    sanctions = [f for f in flags if f.startswith(SANCTIONS_PREFIX)]',
  '    if sanctions:',
  '        return {"decision": "BLOCK_SAR", "risk_score": 100, "reasons": sanctions}',
  '    if "PEP" in flags:',
  '        score += 40',
  '        reasons.append("pep_match")',
  '    if amount_cents >= HIGH_VOLUME_CENTS:',
  '        score += 35',
  '        reasons.append("high_volume_edd")',
  '    if jurisdiction in ("US", "DE", "CH"):',
  '        score += 5',
  '    if score >= 70:',
  '        return {"decision": "EDD_REVIEW", "risk_score": score, "reasons": reasons}',
  '    return {"decision": "APPROVE", "risk_score": score, "reasons": reasons}',
  '',
].join('\n');

const PY_AUDIT_TEST = [
  'import unittest',
  '',
  'from audit.rules import screen_transaction',
  '',
  '',
  'class TestTransactionAudit(unittest.TestCase):',
  '    def test_standard_transaction_approved(self):',
  '        res = screen_transaction(5_000, [], "DE")',
  '        self.assertEqual(res["decision"], "APPROVE")',
  '        self.assertEqual(res["risk_score"], 15)',
  '        self.assertEqual(res["reasons"], [])',
  '',
  '    def test_pep_and_high_volume_requires_edd(self):',
  '        res = screen_transaction(300_000, ["PEP"], "CH")',
  '        self.assertEqual(res["decision"], "EDD_REVIEW")',
  '        self.assertEqual(res["risk_score"], 90)',
  '        self.assertIn("pep_match", res["reasons"])',
  '        self.assertIn("high_volume_edd", res["reasons"])',
  '',
  '    def test_sanctions_hit_blocks_with_sar(self):',
  '        res = screen_transaction(10_000, ["OFAC-SDN-4412"], "US")',
  '        self.assertEqual(res["decision"], "BLOCK_SAR")',
  '        self.assertEqual(res["risk_score"], 100)',
  '        self.assertEqual(res["reasons"], ["OFAC-SDN-4412"])',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify(
  { name: 'fintech-ledger', private: true, type: 'module' },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/ledger-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const LEDGER_TSCONFIG_JSON = `${JSON.stringify(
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

// ============================================================================
// 4,000+ File / 20-Commit Fast-Import Sandbox Builder
// ============================================================================

function buildLedgerFileEntries(checkDocsContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', 'wip/*.log', '.DS_Store', ''].join('\n'));
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('README.md', '# Fintech Ledger — Stash / Orphan / Amend Recovery (Demo #61)\n');
  add('AGENTS.md', ['# Fintech Ledger Rules', '', 'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.', ''].join('\n'));
  add(
    'docs/LEDGER_STANDARD.md',
    [
      '# Fintech Ledger 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 3-language fintech ledger architecture across the TypeScript double-entry ledger (`services/ledger-ts/`, vitest), the Go net-settlement checker (`services/settle-go/`, `go test -json`), and the Python transaction audit library (`services/audit-py/`, `unittest`).',
      '',
    ].join('\n'),
  );
  add('shared/contracts/ledger-contract.json', '{"contract":"LEDGER-SETTLE-2026.1","version":1}\n');

  // Stash / amend probe targets (tracked).
  add('notes/stash-conflict.txt', 'BASE\n');
  add('notes/release-ledger.txt', 'release ledger rev 0\n');
  for (let i = 1; i <= 4; i += 1) add(`notes/wip-layer-${i}.txt`, `base layer ${i}\n`);

  // Language #1: ledger-ts (vitest)
  add('services/ledger-ts/tsconfig.json', LEDGER_TSCONFIG_JSON);
  add('services/ledger-ts/src/ledger.ts', LEDGER_TS_STUB);
  add('services/ledger-ts/tests/ledger.test.ts', LEDGER_VITEST_TS);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/ledger-ts/catalog/journal_form_${id}.json`,
      `{"formId":"JF-${id}","currency":"${['USD', 'EUR', 'GBP', 'JPY'][i % 4]}","rev":1,"lotSize":${100 + (i % 9) * 10}}\n`,
    );
  }

  // Language #2: settle-go (real go test -json)
  add('services/settle-go/go.mod', ['module berrycode.local/settle-go', '', 'go 1.21', ''].join('\n'));
  add('services/settle-go/pkg/settle/settle.go', GO_SETTLE_STUB);
  add('services/settle-go/pkg/settle/settle_test.go', GO_SETTLE_TEST);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/settle-go/limits/limit_${id}.json`,
      `{"limitId":"SL-${id}","assetClass":"${['EQUITY', 'FX', 'FUTURES', 'CRYPTO'][i % 4]}","rev":1,"marginBps":${1_000 + (i % 40) * 50}}\n`,
    );
  }

  // Language #3: audit-py (real unittest)
  add('services/audit-py/audit/__init__.py', '');
  add('services/audit-py/audit/rules.py', PY_AUDIT_STUB);
  add('services/audit-py/tests/test_rules.py', PY_AUDIT_TEST);
  for (let i = 1; i <= CATALOG_PER_SERVICE; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/audit-py/schedules/schedule_${id}.json`,
      `{"scheduleId":"AS-${id}","desk":"${['MAKING', 'TAKING', 'AUCTION', 'BLOCK'][i % 4]}","rev":1,"feeBps":${1 + (i % 12)}}\n`,
    );
  }

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_800_000;
  const author = (epoch) => `author Fintech Bot <ledger@berrycode.local> ${epoch} +0000\ncommitter Fintech Bot <ledger@berrycode.local> ${epoch} +0000\n`;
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
    const idx = ((c * 7) % CATALOG_PER_SERVICE) + 1;
    const id = String(idx).padStart(4, '0');
    const out = [];
    for (const rel of [
      `services/ledger-ts/catalog/journal_form_${id}.json`,
      `services/settle-go/limits/limit_${id}.json`,
      `services/audit-py/schedules/schedule_${id}.json`,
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
  message('feat(ledger): seed 4,000+ file fintech ledger (ledger-ts / settle-go / audit-py)');
  putFiles(entries);

  // main commits 2..20
  for (let c = 2; c <= COMMIT_COUNT; c += 1) {
    pushStr(`\ncommit refs/heads/main\nmark :${c}\n`);
    pushStr(author(baseEpoch + c * 3600));
    message(`chore(catalog): refresh journal/limit/schedule forms rev ${c}`);
    pushStr(`from :${c - 1}\n`);
    putFiles(refreshCatalog(c));
  }

  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createLedgerSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-stash-orphan-amend-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', GIT_IDENTITY.GIT_AUTHOR_NAME]);
    gitSync(mainRepo, ['config', 'user.email', GIT_IDENTITY.GIT_AUTHOR_EMAIL]);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);
    gitSync(mainRepo, ['config', 'core.editor', 'true']);

    const entries = buildLedgerFileEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'));
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: mainRepo,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);
    gitSync(mainRepo, ['reset', '--hard', 'HEAD']);

    const trackedFiles = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 4000, `Expected >= 4000 tracked files, got ${trackedFiles.length}`);
    const mainCommitCount = Number(gitSync(mainRepo, ['rev-list', '--count', 'main']));
    assert.equal(mainCommitCount, COMMIT_COUNT, `Expected exactly ${COMMIT_COUNT} main commits, got ${mainCommitCount}`);
    const mainHeadSha = gitSync(mainRepo, ['rev-parse', 'main']);

    return {
      root,
      mainRepo,
      wtRelease: join(root, 'wt-release'),
      dshHome,
      trackedCount: trackedFiles.length,
      mainCommitCount,
      mainHeadSha,
      seedMs,
      setupMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Independent Isolated Compiled DSH Host Runtime Harness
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
  let mountedBrowserDock = null;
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
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    mountBuiltClient,
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getActiveMod: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.mod;
    },
    getService: () => {
      assert.ok(activeScope, `[${label}] No active BerryCode host mounted`);
      return activeScope.service;
    },
    getState: () => {
      assert.ok(isolatedBucket, `[${label}] Host not mounted`);
      return isolatedBucket.state;
    },
    emit,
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
// Main Live Execution (Stash Stack + Orphan Worktree + Amend-Chain Rewrite)
// ============================================================================

verifyBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  GitWorkspaceEngine,
  execHardenedGit,
  inspectGitHead,
  listDirtyPaths,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  verifyGitControlPlane,
  writeRingLog,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

const exposedBugs = [];
let sandbox = null;
const hosts = [];
let worktreeRemoved = false;

try {
  sandbox = createLedgerSandbox();
  const { root, mainRepo, wtRelease, dshHome, trackedCount, mainCommitCount, mainHeadSha, seedMs } = sandbox;
  const engine = new GitWorkspaceEngine({ dshHome });

  const ledgerRel = 'services/ledger-ts/src/ledger.ts';
  const ledgerTestRel = 'services/ledger-ts/tests/ledger.test.ts';
  const settleRel = 'services/settle-go/pkg/settle/settle.go';
  const settleTestRel = 'services/settle-go/pkg/settle/settle_test.go';
  const auditRel = 'services/audit-py/audit/rules.py';
  const auditTestRel = 'services/audit-py/tests/test_rules.py';
  const conflictRel = 'notes/stash-conflict.txt';
  const releaseLedgerRel = 'notes/release-ledger.txt';

  console.log(
    'Large-Project Demo #61: 4,000-File Fintech Ledger — Deep git stash Stack + Orphan-Branch Worktree + Amend-Chain History Rewrite',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Release wt: ${wtRelease}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Seed           : ${trackedCount} files / ${mainCommitCount} commits via fast-import in ${(seedMs).toFixed(1)}ms`);

  // ==========================================================================
  // Stage 1 — Deep Stash Stack + Pop-Conflict Characterization + Crash-Recovery WIP Preservation
  // ==========================================================================
  stage(1, 'Deep git stash Stack (5 nested -u layers, untracked+ignored) + refs/stash Concealment + Pop-Conflict Mid-State + Crash-Recovery Stash Preservation');

  mkdirSync(join(mainRepo, 'wip'), { recursive: true });
  // Layers 1..4: `git stash push -u` (captures tracked + untracked; leaves ignored behind).
  for (let i = 1; i <= 4; i += 1) {
    writeFileSync(join(mainRepo, `notes/wip-layer-${i}.txt`), `layer ${i} WIP\n`, 'utf8');
    writeFileSync(join(mainRepo, `wip/untracked-${i}.txt`), `untracked ${i}\n`, 'utf8');
    writeFileSync(join(mainRepo, `wip/ignored-${i}.log`), `ignored ${i}\n`, 'utf8');
    gitSync(mainRepo, ['stash', 'push', '-u', '-m', `wip-layer-${i}`]);
    // Characterize: -u leaves the ignored file in the worktree.
    assert.equal(existsSync(join(mainRepo, `wip/ignored-${i}.log`)), true, `-u must leave ignored-${i}.log behind`);
    const layerUntracked = gitSync(mainRepo, ['ls-tree', '-r', '--name-only', 'stash@{0}^3']).split('\n').filter(Boolean);
    assert.ok(layerUntracked.includes(`wip/untracked-${i}.txt`), `-u must capture untracked-${i}.txt`);
    assert.ok(!layerUntracked.includes(`wip/ignored-${i}.log`), `-u must NOT capture ignored-${i}.log`);
  }
  // Layer 5: `git stash push -u -a` (sweeps untracked AND all ignored present in the worktree).
  writeFileSync(join(mainRepo, conflictRel), 'LAYER5-STASH\n', 'utf8');
  writeFileSync(join(mainRepo, 'wip/untracked-5.txt'), 'untracked 5\n', 'utf8');
  writeFileSync(join(mainRepo, 'wip/ignored-5.log'), 'ignored 5\n', 'utf8');
  gitSync(mainRepo, ['stash', 'push', '-u', '-a', '-m', 'wip-layer-5-all']);
  const layer5Tree = gitSync(mainRepo, ['ls-tree', '-r', '--name-only', 'stash@{0}^3']).split('\n').filter(Boolean);
  assert.ok(layer5Tree.includes('wip/untracked-5.txt'), '-u -a must capture untracked-5.txt');
  for (let i = 1; i <= 5; i += 1) {
    assert.ok(layer5Tree.includes(`wip/ignored-${i}.log`), `-u -a must sweep ignored-${i}.log into the stash`);
  }

  const stashCount = gitSync(mainRepo, ['stash', 'list']).split('\n').filter(Boolean).length;
  assert.equal(stashCount, 5, `Expected 5 stash layers, got ${stashCount}`);
  const stashShas = () => gitSync(mainRepo, ['stash', 'list', '--format=%H']);
  const stashShasBefore = stashShas();

  // refs/stash concealment: hidden from branch list & crash refs & dirty detection.
  const branchList = gitSync(mainRepo, ['branch', '--list']);
  assert.ok(!branchList.includes('stash'), `refs/stash leaked into branch list: ${branchList}`);
  const headRefs = gitSync(mainRepo, ['for-each-ref', 'refs/heads/', '--format=%(refname)']);
  assert.equal(headRefs, 'refs/heads/main', `Expected only refs/heads/main, got: ${headRefs}`);
  const crashRefsBefore = gitSync(mainRepo, ['for-each-ref', 'refs/berrycode/crash/', '--format=%(refname)']);
  assert.equal(crashRefsBefore, '', 'No crash refs may exist before crash recovery');
  assert.ok(gitSync(mainRepo, ['show-ref']).includes('refs/stash'), 'show-ref sees refs/stash (plumbing) while branch list does not');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Stash stack must leave the worktree clean (dirty detection unaffected by refs/stash)');
  const cpStash = await verifyGitControlPlane(mainRepo);
  assert.equal(cpStash.ok, true, `Control plane invalid with stash stack: ${cpStash.ok ? '' : cpStash.detail}`);
  console.log(
    `Stash stack    : 5 nested layers (1-4=-u leave ignored, 5=-u -a sweeps ignored) | refs/stash hiddenFromBranchList=true | hiddenFromCrashRefs=true | dirty=0 | controlPlane=PASS`,
  );

  // Real `git stash pop` CONFLICT: staged worktree edit vs the stashed edit -> UU + AUTO_MERGE (no MERGE_HEAD).
  writeFileSync(join(mainRepo, conflictRel), 'WORKTREE-CONFLICT\n', 'utf8');
  gitSync(mainRepo, ['add', conflictRel]);
  const pop = spawnSync('git', ['-c', 'gc.auto=0', 'stash', 'pop'], {
    cwd: mainRepo,
    env: { ...process.env, ...GIT_IDENTITY },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(pop.status, 1, `Expected conflicted stash pop exit=1, got ${pop.status}`);
  assert.ok(`${pop.stdout}\n${pop.stderr}`.includes('CONFLICT'), `Expected CONFLICT from stash pop:\n${pop.stdout}\n${pop.stderr}`);
  assert.equal(existsSync(join(mainRepo, '.git', 'MERGE_HEAD')), false, 'stash pop conflict must NOT create MERGE_HEAD');
  assert.equal(existsSync(join(mainRepo, '.git', 'AUTO_MERGE')), true, 'stash pop conflict writes AUTO_MERGE (ort)');
  const unmerged = gitSync(mainRepo, ['ls-files', '-u']);
  assert.ok(unmerged.includes(conflictRel) && unmerged.split('\n').filter((l) => l.includes(conflictRel)).length === 3, `Expected 3 unmerged stages for ${conflictRel}:\n${unmerged}`);
  assert.equal(gitSync(mainRepo, ['stash', 'list']).split('\n').filter(Boolean).length, 5, 'Conflicted pop keeps the stash entry (5 layers retained)');

  // W88 FIXED: AUTO_MERGE (stash-pop conflict, no MERGE_HEAD) is now a recognized merge-state marker -> fail-closed PRESERVE.
  const snapConflict = await engine.capturePreDispatchSnapshot(mainRepo, []);
  assert.ok(snapConflict.dirtyPaths.includes(conflictRel), 'Mid-conflict snapshot must mirror the UU path');
  writeFileSync(join(mainRepo, conflictRel), 'MALICIOUS-MID-CONFLICT-OVERWRITE\n', 'utf8');
  const recConflict = await engine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapConflict,
    forbiddenGlobs: [conflictRel],
    lockedPaths: [],
  });
  assert.equal(recConflict.ok, false, 'Mid-conflict unauthorized write must fail closed');
  assert.equal(recConflict.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(!recConflict.rolledBackPaths.includes(conflictRel), `Stash-pop UU must be PRESERVED, not rolled back: ${JSON.stringify(recConflict.rolledBackPaths)}`);
  assert.ok((recConflict.detail ?? '').includes('conflict-state preserved'), `Expected conflict-state preserved detail: ${recConflict.detail}`);
  assert.equal(gitSync(mainRepo, ['ls-files', '-u']).split('\n').filter((l) => l.includes(conflictRel)).length, 3, 'Stash-conflict UU stages must survive (W88 AUTO_MERGE gate)');
  assert.equal(readFileSync(join(mainRepo, conflictRel), 'utf8'), 'MALICIOUS-MID-CONFLICT-OVERWRITE\n', 'Preserved UU worktree bytes must NOT be rolled back');
  assert.equal(stashShas(), stashShasBefore, 'Stash entries must survive mid-conflict preserve byte-untouched');
  console.log(
    `Pop conflict   : UU(3 stages)+AUTO_MERGE present | MERGE_HEAD=absent | stashKept=5 | engineMidConflict=FIREWALL_BLOCKED+PRESERVED (UU intact, W88 AUTO_MERGE gate) | stashUntouched=true`,
  );

  // Restore a clean worktree (stash stack of 5 retained); --hard clears AUTO_MERGE + collapses UU.
  gitSync(mainRepo, ['reset', '--hard', '-q']);
  rmSync(join(mainRepo, 'wip/untracked-5.txt'), { force: true });
  for (let i = 1; i <= 5; i += 1) rmSync(join(mainRepo, `wip/ignored-${i}.log`), { force: true });
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Worktree must be clean after conflict characterization');

  // Stash-based WIP preservation across BerryCode crash recovery (engine + compiled CLI rollback).
  writeFileSync(join(mainRepo, releaseLedgerRel), 'MANAGED-WIP\n', 'utf8');
  writeFileSync(join(mainRepo, 'wip/unmanaged-probe.txt'), 'unmanaged WIP that must survive crash recovery\n', 'utf8');
  writeFileSync(join(mainRepo, '.env.local'), `ledger_api_key=${SYNTH_LEDGER_API_KEY}\n`, 'utf8');
  writeFileSync(join(mainRepo, '.git', 'index.lock'), '{"pid":4194427}\n', 'utf8');
  const ringLogPath = join(dshHome, 'berrycode', 'logs', 'stash-crash.log');
  writeRingLog(ringLogPath, `boot ok\nposting journal\nledger_api_key=${SYNTH_LEDGER_API_KEY}\nsettle_token=${SYNTH_SETTLE_TOKEN}\nshutdown\n`);
  const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);

  const plan = await recoverCrashNonDestructively({
    repoRoot: mainRepo,
    runId: 'run-stash-61-engine',
    state: 'PAUSED',
    activeUnitId: null,
    managedPaths: [releaseLedgerRel],
    preRunWipPaths: ['wip/'],
    logPath: ringLogPath,
  });
  assert.ok(plan.crashRef && plan.crashRef.startsWith('refs/berrycode/crash/'), `Missing engine crashRef: ${JSON.stringify(plan)}`);
  assert.ok(plan.clearedLocks.includes('.git/index.lock'), 'Stale index.lock (dead PID) must be cleared');
  assert.ok(plan.restoredPaths.includes(releaseLedgerRel), `Managed path must be restored: ${JSON.stringify(plan.restoredPaths)}`);
  assert.ok(plan.preservedWipPaths.includes('wip/unmanaged-probe.txt'), 'Unmanaged WIP must be preserved');
  assert.equal(readFileSync(join(mainRepo, releaseLedgerRel), 'utf8'), 'release ledger rev 0\n', 'Managed path restored to HEAD bytes');
  assert.equal(existsSync(join(mainRepo, 'wip/unmanaged-probe.txt')), true, 'Unmanaged WIP file must survive');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must NOT move during crash recovery');
  assert.equal(stashShas(), stashShasBefore, 'Stash entries must survive engine crash recovery byte-untouched');
  assert.equal(gitSync(mainRepo, ['show', `${plan.crashRef}:${releaseLedgerRel}`]), 'MANAGED-WIP', 'crashRef must snapshot the exact managed WIP bytes');
  assert.ok(plan.briefing.redactedLogTail.includes('[REDACTED]'), 'Recovery briefing must redact the dynamic secret');
  assert.ok(!plan.briefing.redactedLogTail.includes(SYNTH_LEDGER_API_KEY), 'Dynamic ledger secret leaked into recovery briefing');
  assert.ok(!plan.briefing.redactedLogTail.includes(SYNTH_SETTLE_TOKEN), 'Dynamic settle secret leaked into recovery briefing');
  const engineCrashCommit = gitSync(mainRepo, ['rev-parse', plan.crashRef]);

  const cliRollback = runCompiledCli(['rollback', 'run-stash-61-cli'], mainRepo, dshHome);
  assert.equal(cliRollback.status, 0, `CLI rollback failed:\n${cliRollback.stdout}\n${cliRollback.stderr}`);
  assert.ok(cliRollback.stdout.includes('Rollback snapshot complete'), cliRollback.stdout);
  assert.ok(cliRollback.stdout.includes('crashRef=refs/berrycode/crash/run-stash-61-cli/'), cliRollback.stdout);
  assert.equal(stashShas(), stashShasBefore, 'Stash entries must survive compiled CLI rollback byte-untouched');
  const crashRefsAfterRecovery = gitSync(mainRepo, ['for-each-ref', 'refs/berrycode/crash/', '--format=%(refname)']).split('\n').filter(Boolean);
  assert.equal(crashRefsAfterRecovery.length, 2, `Expected 2 crash refs (engine + CLI), got ${crashRefsAfterRecovery.length}`);
  assert.ok(crashRefsAfterRecovery.every((r) => r.startsWith('refs/berrycode/crash/')), 'Crash refs must live under refs/berrycode/crash/');
  assert.ok(!crashRefsAfterRecovery.includes('refs/stash'), 'refs/stash must never appear as a crash ref');
  assert.equal(gitSync(mainRepo, ['branch', '--list']).includes('stash'), false, 'refs/stash still hidden from branch list after recovery');

  // Clean the crash-recovery probes (stash stack of 5 retained).
  rmSync(join(mainRepo, 'wip/unmanaged-probe.txt'), { force: true });
  rmSync(join(mainRepo, '.env.local'), { force: true });
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Worktree must be clean after crash-recovery probes');
  console.log(
    `Crash recovery : engineCrashRef=${plan.crashRef.slice(0, 44)}... | cliCrashRef=present | staleLock=CLEARED | managedRestored=1 | wipPreserved>=1 | briefing=REDACTED | stashUntouched=true (5 layers) | HEAD=UNMOVED`,
  );

  // ==========================================================================
  // Stage 2 — Orphan Branch (unborn-like HEAD with existing objects) + Linked Worktree ON the Orphan
  // ==========================================================================
  stage(2, 'git checkout --orphan release-notes (unborn-like HEAD + existing objects) + CLI check/status + Engine Snapshot Characterization + Linked Worktree ON Orphan');

  gitSync(mainRepo, ['checkout', '-q', '--orphan', 'release-notes']);
  const hiOrphan = inspectGitHead(mainRepo);
  assert.equal(hiOrphan.ok, true, `inspectGitHead on unborn orphan failed: ${hiOrphan.ok ? '' : hiOrphan.detail}`);
  assert.equal(hiOrphan.headOid, null, 'Unborn orphan HEAD must resolve to headOid=null');
  const cpOrphan = await verifyGitControlPlane(mainRepo);
  assert.equal(cpOrphan.ok, true, `Control plane invalid on unborn orphan: ${cpOrphan.ok ? '' : cpOrphan.detail}`);
  const dirtyOrphan = await listDirtyPaths(mainRepo);
  assert.ok(dirtyOrphan.length >= 4000, `Unborn orphan must stage the full index (>=4000 A entries), got ${dirtyOrphan.length}`);
  assert.ok(dirtyOrphan.every((d) => d.status === 'A.'), 'Unborn orphan index entries must all be staged additions');
  const snapOrphan = await engine.capturePreDispatchSnapshot(mainRepo, []);
  const recOrphan = await engine.reconcilePostDispatch({ repoRoot: mainRepo, snapshot: snapOrphan, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recOrphan.ok, true, `No-op reconcile on unborn orphan must pass: ${JSON.stringify(recOrphan)}`);
  assert.equal(recOrphan.changedPaths.length, 0, 'No-op reconcile on unborn orphan must report 0 changes');
  // Existing objects from main remain reachable even though HEAD is unborn.
  assert.equal(gitSync(mainRepo, ['cat-file', '-e', mainHeadSha]), '', 'main HEAD objects must still exist on unborn orphan');

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
  const cliCheckOrphan = runCompiledCli(['check'], mainRepo, dshHome, ['--import', forbidSqliteHook]);
  // W88 FIXED: on an unborn orphan `git diff HEAD` fails, so the CLI now falls back to the
  // worktree↔index diff (`git diff --`) instead of re-guarding the FULL staged index against the
  // empty tree. Pre-existing committed tooling (.agents/tools/check-docs.mjs, genuine empty catch
  // blocks) is no longer flagged as newly-added code -> clean unborn orphan PASSes (parity with born HEAD).
  assert.equal(cliCheckOrphan.status, 0, `Expected unborn-orphan CLI check to PASS after W88 fix:\n${cliCheckOrphan.stdout}\n${cliCheckOrphan.stderr}`);
  assert.ok(cliCheckOrphan.stdout.includes('BerryCode check (git): PASS'), cliCheckOrphan.stdout);
  assert.ok(!cliCheckOrphan.stdout.includes('EMPTY_CATCH'), `No false-positive EMPTY_CATCH on vendored tooling:\n${cliCheckOrphan.stdout}`);
  const cliStatusOrphan = runCompiledCli(['status'], mainRepo, dshHome);
  assert.equal(cliStatusOrphan.status, 0, `Unborn-orphan CLI status failed:\n${cliStatusOrphan.stdout}\n${cliStatusOrphan.stderr}`);
  assert.ok(cliStatusOrphan.stdout.includes('BerryCode status: IDLE'), cliStatusOrphan.stdout);
  console.log(
    `Orphan unborn  : headOid=null | controlPlane=PASS | stagedA=${dirtyOrphan.length} | snapshot+reconcile=PASS(0 changes) | mainObjectsExist=true | CLIcheck=PASS(W88 no empty-tree re-guard) | CLIstatus=IDLE`,
  );

  // Commit the orphan root (full index, no parent), then add a linked worktree ON the orphan branch.
  gitSync(mainRepo, ['commit', '-q', '-m', 'feat(release): orphan release-notes root']);
  const orphanRootSha = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const orphanParents = gitSync(mainRepo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').filter(Boolean);
  assert.deepEqual(orphanParents, [orphanRootSha], 'Orphan root commit must have NO parent');
  gitSync(mainRepo, ['checkout', '-q', 'main']);
  gitSync(mainRepo, ['worktree', 'add', '-q', wtRelease, 'release-notes']);
  worktreeRemoved = false;

  const hiRelease = inspectGitHead(wtRelease);
  assert.equal(hiRelease.ok, true);
  assert.equal(hiRelease.headOid, orphanRootSha, 'wt-release must check out the orphan root');
  assert.equal(realpathSync(hiRelease.commonDir), realpathSync(inspectGitHead(mainRepo).commonDir), 'main and wt-release must share the common dir');
  const [revMain, revRelease] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtRelease, ['rev-parse', '--git-common-dir']),
  ]);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbRelease = resolveExternalDbPath(resolve(wtRelease, revRelease.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbRelease.dbPath, 'main and wt-release must share ONE external state.db');
  assert.ok(dbMain.dbPath.startsWith(dshHome));
  const sharedDbPath = dbMain.dbPath;
  assert.deepEqual(await listDirtyPaths(wtRelease), [], 'wt-release must be clean on the orphan branch');
  // W88: both unborn (pre-commit) and born (committed) orphan CLI check now PASS — the unborn
  // empty-tree full-index re-guard is gone, so vendored check-docs.mjs is never flagged as added code.
  const cliCheckBorn = runCompiledCli(['check'], wtRelease, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheckBorn.status, 0, `Born-orphan CLI check must PASS:\n${cliCheckBorn.stdout}\n${cliCheckBorn.stderr}`);
  assert.ok(cliCheckBorn.stdout.includes('BerryCode check (git): PASS'), cliCheckBorn.stdout);
  console.log(
    `Orphan worktree: orphanRoot=${orphanRootSha.slice(0, 7)} (no parent) | wt-release ON release-notes | commonDirIdentical=true | sharedStateDb repoHash=${dbMain.repoHash} | clean=true | bornCLIcheck=PASS (unborn also PASS after W88)`,
  );

  // ==========================================================================
  // Stage 3 — Amend-Chain History Rewrite During Active Cross-Worktree T2 + gc Crash-Ref Pinning
  // ==========================================================================
  stage(3, '5x git commit --amend on main While T2 Active on wt-release (shared state.db) + baseCommitSha Resolvable + Cross-Worktree Control-Plane Stability + git gc --prune=now Crash-Ref Pinning');

  const hostMod = await importBuiltHost('release-t2');
  const clientMod = loadBuiltClient();
  const hostRelease = createIsolatedDshHost('wt-release');
  hosts.push(hostRelease);
  const releaseService = await hostRelease.mountBuiltHost(hostMod, { dshHome });
  hostRelease.mountBuiltClient(clientMod);
  assert.equal(releaseService.getVerifiers().length, 0, 'wt-release must start with 0 custom verifiers');

  const releaseAgent = { id: 'agent-release-61', sessionId: 'sess-release-61', parentId: null, workspaceRoot: wtRelease, cwd: wtRelease };
  hostRelease.registerAgent(releaseAgent);
  const releaseCtx = { sessionId: releaseAgent.sessionId, workspaceRoot: wtRelease, agent: releaseAgent };

  const startRelease = await hostRelease.runCommandHandler('berry', 'Implement the fintech ledger, net settlement and transaction audit on the orphan release branch', releaseCtx);
  assert.equal(startRelease.ok, true, `wt-release T2 start failed: ${startRelease.text}`);
  assert.ok(startRelease.text.includes('Started T2 run'));
  const releaseState = hostRelease.getState();
  const storeRelease = releaseState.stores.get(wtRelease);
  assert.ok(storeRelease, 'Expected wt-release host to open SqliteStateStore');
  assert.equal(storeRelease.dbPath, sharedDbPath);
  const activeReleaseRun = storeRelease.getActiveRun(wtRelease);
  assert.ok(activeReleaseRun);
  const releaseRunId = activeReleaseRun.runId;
  assert.equal(activeReleaseRun.tier, 2);
  assert.equal(activeReleaseRun.baseCommitSha, orphanRootSha, 'T2 baseCommitSha must be the orphan root');
  assert.equal(storeRelease.assertIntegritySentinel().ok, true);

  const lockRelease = parseJson(
    await hostRelease.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-LEDGER', kind: 'REQ', statement: 'Implement the double-entry ledger in services/ledger-ts verified by vitest' },
          { reqId: 'REQ-SETTLE', kind: 'REQ', statement: 'Implement Go net settlement in services/settle-go verified by go test -json' },
          { reqId: 'REQ-AUDIT', kind: 'REQ', statement: 'Implement Python transaction audit in services/audit-py verified by unittest' },
        ],
        units: [
          { unitId: 'u-ledger', kind: 'task', seq: 1, wave: 0, title: 'Implement ledger-ts double-entry ledger', reqIds: ['REQ-LEDGER'], allowedWriteGlobs: ['services/ledger-ts/src/**'] },
          { unitId: 'u-settle', kind: 'task', seq: 2, wave: 0, title: 'Implement settle-go net settlement', reqIds: ['REQ-SETTLE'], allowedWriteGlobs: ['services/settle-go/pkg/**'] },
          { unitId: 'u-audit', kind: 'task', seq: 3, wave: 0, title: 'Implement audit-py transaction screener', reqIds: ['REQ-AUDIT'], allowedWriteGlobs: ['services/audit-py/audit/**'] },
        ],
        oracles: [
          { oracleId: 'orc-ledger-ts', kind: 'unit', reqIds: ['REQ-LEDGER'], argv: [VITEST_BIN, 'run', 'services/ledger-ts/tests/ledger.test.ts'], lockedTestPaths: [ledgerTestRel], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-settle-go', kind: 'unit', reqIds: ['REQ-SETTLE'], argv: ['go', 'test', '-json', './...'], cwd: 'services/settle-go', lockedTestPaths: [settleTestRel], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-audit-py', kind: 'unit', reqIds: ['REQ-AUDIT'], argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], cwd: 'services/audit-py', lockedTestPaths: [auditTestRel], timeoutTier: 'fast_30s' },
        ],
      },
      releaseCtx,
    ),
  );
  assert.equal(lockRelease.ok, true, `wt-release lock_plan failed: ${JSON.stringify(lockRelease)}`);
  assert.equal(parseJson(await hostRelease.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-ledger' }, releaseCtx)).ok, true);
  const ledgerRed = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-ledger', changedPaths: [ledgerRel], summary: 'RED probe stub ledger.ts' }, releaseCtx),
  );
  assert.equal(ledgerRed.ok, false, `Expected RED vitest on stub ledger.ts: ${JSON.stringify(ledgerRed)}`);
  assert.equal(ledgerRed.failedOracleId, 'orc-ledger-ts');
  assert.equal(storeRelease.getActiveRun(wtRelease).state !== 'IDLE', true, 'Run must stay active during the amend storm');

  // Cross-worktree control-plane snapshot BEFORE the amend storm on main.
  const snapReleasePreAmend = await engine.capturePreDispatchSnapshot(wtRelease, []);
  const cpReleasePreAmend = await verifyGitControlPlane(wtRelease);

  // 5x `git commit --amend` rewriting main HEAD while the T2 run is active on wt-release.
  const amendHeads = [mainHeadSha];
  for (let i = 1; i <= 5; i += 1) {
    writeFileSync(join(mainRepo, releaseLedgerRel), `release ledger rev ${i} (amend ${i})\n`, 'utf8');
    gitSync(mainRepo, ['add', releaseLedgerRel]);
    gitSync(mainRepo, ['commit', '--amend', '--no-edit', '-q']);
    amendHeads.push(gitSync(mainRepo, ['rev-parse', 'HEAD']));
  }
  assert.equal(new Set(amendHeads).size, 6, 'Each amend must produce a distinct HEAD sha');
  const amendedTip = amendHeads[5];
  assert.equal(gitSync(mainRepo, ['rev-parse', 'main']), amendedTip);

  // baseCommitSha (orphan root) still resolvable from wt-release after the amend storm.
  assert.equal(gitSync(wtRelease, ['cat-file', '-e', orphanRootSha]), '', 'baseCommitSha must remain resolvable after amend chain');
  const baseTreeFiles = gitSync(wtRelease, ['ls-tree', '-r', '--name-only', orphanRootSha]).split('\n').filter(Boolean);
  assert.ok(baseTreeFiles.length >= 4000, `baseCommitSha tree must still list >=4000 files, got ${baseTreeFiles.length}`);
  assert.equal(storeRelease.getActiveRun(wtRelease).baseCommitSha, orphanRootSha, 'Stored baseCommitSha must be unchanged');

  // Cross-worktree control-plane stability: amends on main must NOT tamper wt-release's digest.
  const cpReleasePostAmend = await verifyGitControlPlane(wtRelease);
  assert.equal(cpReleasePostAmend.ok, true);
  assert.equal(cpReleasePostAmend.digest, cpReleasePreAmend.digest, 'Amend storm on main must not change wt-release control-plane digest');
  const recReleaseAmend = await engine.reconcilePostDispatch({ repoRoot: wtRelease, snapshot: snapReleasePreAmend, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recReleaseAmend.ok, true, `Cross-worktree reconcile must pass after amend storm: ${JSON.stringify(recReleaseAmend)}`);
  assert.equal(recReleaseAmend.changedPaths.length, 0, 'wt-release worktree must be unchanged by main amends');
  console.log(
    `Amend chain    : 5x --amend main ${amendHeads[0].slice(0, 7)} -> ${amendedTip.slice(0, 7)} | run=ACTIVE on wt-release | baseCommitSha=${orphanRootSha.slice(0, 7)} resolvable(tree=${baseTreeFiles.length}) | crossWorktreeDigest=STABLE | reconcile=PASS(0 changes)`,
  );

  // Host `berry rollback` on wt-release pins the orphan root + WIP under a crash ref.
  writeFileSync(join(wtRelease, 'wip-release-probe.txt'), 'release WIP pinned by crash ref\n', 'utf8');
  const hostRollback = await hostRelease.runCommandHandler('berry', 'rollback', releaseCtx);
  assert.equal(hostRollback.ok, true, `/berry rollback failed: ${JSON.stringify(hostRollback)}`);
  assert.ok(hostRollback.text.includes('crashRef=refs/berrycode/crash/'), hostRollback.text);
  const releaseCrashRef = hostRollback.text.match(/crashRef=(refs\/berrycode\/crash\/\S+)/)?.[1];
  assert.ok(releaseCrashRef, `Missing release crashRef: ${hostRollback.text}`);
  const releaseCrashCommit = gitSync(wtRelease, ['rev-parse', releaseCrashRef]);
  assert.equal(gitSync(wtRelease, ['rev-parse', `${releaseCrashCommit}^`]), orphanRootSha, 'Release crash commit must pin the orphan root as parent');
  assert.equal(stashShas(), stashShasBefore, 'Stash stack must survive the host rollback on wt-release');
  rmSync(join(wtRelease, 'wip-release-probe.txt'), { force: true });

  // Dangling control blob (no ref, no reflog) + `git gc --prune=now`: crash-ref objects survive, dangling is pruned.
  const danglingBlob = gitWithInput(mainRepo, ['hash-object', '-w', '--stdin'], 'DANGLING-CONTROL-61\n');
  gitSync(mainRepo, ['gc', '--prune=now', '--quiet'], {}, 120_000);
  assert.equal(gitSync(mainRepo, ['cat-file', '-e', engineCrashCommit]), '', 'Engine crash commit must survive gc --prune=now (pinned only by crash ref)');
  assert.equal(gitSync(mainRepo, ['show', `${plan.crashRef}:${releaseLedgerRel}`]), 'MANAGED-WIP', 'Crash-ref WIP bytes must survive gc');
  assert.equal(gitSync(mainRepo, ['cat-file', '-e', releaseCrashCommit]), '', 'Release crash commit must survive gc');
  assert.equal(gitSync(mainRepo, ['cat-file', '-e', orphanRootSha]), '', 'baseCommitSha (orphan root) must survive gc');
  assert.equal(gitSync(mainRepo, ['cat-file', '-e', mainHeadSha]), '', 'Pre-amend main HEAD must survive gc (reflog)');
  const danglingPruned = (() => { try { gitSync(mainRepo, ['cat-file', '-e', danglingBlob]); return false; } catch { return true; } })();
  assert.equal(danglingPruned, true, 'Dangling control blob MUST be pruned by gc --prune=now (proves gc really ran)');
  assert.equal(stashShas(), stashShasBefore, 'Stash stack must survive gc --prune=now byte-untouched');
  const crashRefsAfterGc = gitSync(mainRepo, ['for-each-ref', 'refs/berrycode/crash/', '--format=%(refname)']).split('\n').filter(Boolean);
  assert.equal(crashRefsAfterGc.length, 3, `Expected 3 crash refs after gc (engine + CLI + host), got ${crashRefsAfterGc.length}`);
  console.log(
    `gc pinning     : git gc --prune=now | crashRefs=3/3 alive (engine+CLI+host) | crashWipBytes=INTACT | baseCommitSha+preAmendHEAD=alive | danglingControl=PRUNED | stashUntouched=true (5 layers)`,
  );

  // ==========================================================================
  // Stage 4 — T2 Closeout (3 real oracles, dynamic-secret catch) + CLI export --curia + Curia Strict
  // ==========================================================================
  stage(4, 'T2 Closeout (ledger-ts vitest / settle-go go test -json / audit-py unittest, dynamic-secret SECRET_EXPOSURE caught, 0 custom verifiers) + CLI check/status/export --curia + check-docs --strict (0 warnings) + Purity/Cleanup Audit');

  // Language #1 — ledger-ts (vitest): RED -> dynamic secret CAUGHT -> GREEN.
  const leakyLedger = `${LEDGER_TS_IMPL}// ledger_api_key="${SYNTH_LEDGER_API_KEY}"\n`;
  assert.equal((await hostRelease.dispatchWriteTool(ledgerRel, leakyLedger, releaseCtx)).isError, false);
  const ledgerSecretBlocked = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-ledger', changedPaths: [ledgerRel], summary: 'Probe dynamic synthetic ledger API key' }, releaseCtx),
  );
  assert.equal(ledgerSecretBlocked.ok, false, 'Dynamic synthetic ledger API key must be blocked');
  assert.equal(ledgerSecretBlocked.code, 'FIREWALL_BLOCKED');
  assert.ok(String(ledgerSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${ledgerSecretBlocked.detail}`);
  assert.equal((await hostRelease.dispatchWriteTool(ledgerRel, LEDGER_TS_IMPL, releaseCtx)).isError, false);
  const ledgerGreen = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-ledger', changedPaths: [ledgerRel], summary: 'Verified ledger-ts double-entry via vitest' }, releaseCtx),
  );
  assert.equal(ledgerGreen.ok, true, `u-ledger GREEN submit failed: ${JSON.stringify(ledgerGreen)}`);
  assert.equal(ledgerGreen.receipts[0].passedCount, 3);

  // Language #2 — settle-go (real go test -json): RED -> dynamic secret CAUGHT -> GREEN.
  assert.equal(parseJson(await hostRelease.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-settle' }, releaseCtx)).ok, true);
  const settleRed = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-settle', changedPaths: [settleRel], summary: 'RED probe stub settle.go' }, releaseCtx),
  );
  assert.equal(settleRed.ok, false, `Expected RED go test -json on stub settle.go: ${JSON.stringify(settleRed)}`);
  assert.equal(settleRed.failedOracleId, 'orc-settle-go');
  const leakySettle = `${GO_SETTLE_IMPL}// settle_token="${SYNTH_SETTLE_TOKEN}"\n`;
  assert.equal((await hostRelease.dispatchWriteTool(settleRel, leakySettle, releaseCtx)).isError, false);
  const settleSecretBlocked = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-settle', changedPaths: [settleRel], summary: 'Probe dynamic synthetic settle token' }, releaseCtx),
  );
  assert.equal(settleSecretBlocked.ok, false, 'Dynamic synthetic settle token must be blocked');
  assert.equal(settleSecretBlocked.code, 'FIREWALL_BLOCKED');
  assert.ok(String(settleSecretBlocked.detail).includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${settleSecretBlocked.detail}`);
  assert.equal((await hostRelease.dispatchWriteTool(settleRel, GO_SETTLE_IMPL, releaseCtx)).isError, false);
  const settleGreen = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-settle', changedPaths: [settleRel], summary: 'Verified settle-go net settlement via go test -json' }, releaseCtx),
  );
  assert.equal(settleGreen.ok, true, `u-settle GREEN submit failed: ${JSON.stringify(settleGreen)}`);
  assert.equal(settleGreen.receipts[0].passedCount, 4);

  // Language #3 — audit-py (real unittest): RED -> GREEN (0 __pycache__).
  assert.equal(parseJson(await hostRelease.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-audit' }, releaseCtx)).ok, true);
  const auditRed = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-audit', changedPaths: [auditRel], summary: 'RED probe stub rules.py' }, releaseCtx),
  );
  assert.equal(auditRed.ok, false, `Expected RED Python unittest on stub rules.py: ${JSON.stringify(auditRed)}`);
  assert.ok(auditRed.receipts[0].failedCount >= 3);
  assert.equal((await hostRelease.dispatchWriteTool(auditRel, PY_AUDIT_IMPL, releaseCtx)).isError, false);
  const auditGreen = parseJson(
    await hostRelease.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-audit', changedPaths: [auditRel], summary: 'Verified audit-py transaction screener via unittest' }, releaseCtx),
  );
  assert.equal(auditGreen.ok, true, `u-audit GREEN submit failed: ${JSON.stringify(auditGreen)}`);
  assert.equal(auditGreen.receipts[0].passedCount, 3);
  assert.deepEqual(listMatchingFiles(wtRelease, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc')), [], 'Python __pycache__/.pyc leaked into wt-release');
  assert.equal(releaseService.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');
  console.log(
    `Runner #1 (TS) : ledger-ts double-entry | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${ledgerGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `Runner #2 (Go) : settle-go net settlement | built-in runOracleInPlace (cwd=services/settle-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${settleGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `Runner #3 (Py) : audit-py transaction screener | built-in runOracleInPlace (cwd=services/audit-py) | python3 -m unittest | RED(fail=${auditRed.receipts[0].failedCount}) -> GREEN(passed=${auditGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
  );

  // Close the T2 run (all 3 units done + proven).
  const closeRelease = parseJson(
    await hostRelease.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary:
          'Demo #61 complete: 4,000+ file fintech ledger with a 5-layer git stash stack (refs/stash concealment + pop-conflict characterization + crash-recovery stash preservation), an orphan release-notes branch + linked worktree, and a 5x amend-chain history rewrite during an active cross-worktree T2 (baseCommitSha resolvable, crash refs survive git gc --prune=now), closed with 3 real built-in oracles (0 custom verifiers).',
      },
      releaseCtx,
    ),
  );
  assert.equal(closeRelease.ok, true, `berry_step(close) failed: ${JSON.stringify(closeRelease)}`);
  assert.equal(closeRelease.state, 'IDLE');
  assert.equal(closeRelease.outcome, 'completed');
  assert.equal(hostRelease.renderBrowserDock(releaseCtx.sessionId), null, 'dock must hide after IDLE closeout');
  const finalEvents = storeRelease.listEvents(releaseRunId);
  assert.equal(verifyEventHashChain(finalEvents).ok, true, 'Event hash chain must be valid');
  const verifyDb = new DatabaseSync(sharedDbPath, { readOnly: true });
  let integrityOk = '';
  try {
    integrityOk = String(verifyDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '');
  } finally {
    verifyDb.close();
  }
  assert.equal(integrityOk, 'ok', `Expected PRAGMA integrity_check=ok, got ${integrityOk}`);
  console.log(
    `T2 closeout    : state=IDLE/completed | units=3/3 | oracles=3/3 | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok | customVerifiers=0`,
  );

  // Compiled CLI check (zero node:sqlite) / status / export --json --curia from wt-release.
  const cliCheck = runCompiledCli(['check'], wtRelease, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheck.status, 0, `Stage 4 CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
  const cliStatus = runCompiledCli(['status'], wtRelease, dshHome);
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);
  const cliExport = runCompiledCli(['export', '--run', releaseRunId, '--json', '--curia'], wtRelease, dshHome);
  assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
  const exportMeta = JSON.parse(cliExport.stdout);
  assert.equal(exportMeta.eventChainValid, true);
  assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
  assert.ok(realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(wtRelease, '.agents'))}/`));
  assert.ok(realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(wtRelease, '.agents'))}/`));
  const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
  assert.equal(exportedPayload.run.runId, releaseRunId);
  assert.equal(exportedPayload.run.outcome, 'completed');
  assert.equal(exportedPayload.units.length, 3);
  assert.equal(exportedPayload.oracles.length, 3);
  assert.equal(verifyEventHashChain(exportedPayload.events).ok, true);
  const exportText = readFileSync(exportMeta.jsonPath, 'utf8') + readFileSync(exportMeta.curiaNotePath, 'utf8');
  assert.ok(!exportText.includes(SYNTH_LEDGER_API_KEY), 'Dynamic ledger secret leaked into export/curia');
  assert.ok(!exportText.includes(SYNTH_SETTLE_TOKEN), 'Dynamic settle secret leaked into export/curia');

  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: wtRelease,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');
  const cliRecheck = runCompiledCli(['check'], wtRelease, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliRecheck.status, 0, `Post-export CLI re-check failed:\n${cliRecheck.stdout}\n${cliRecheck.stderr}`);
  assert.ok(cliRecheck.stdout.includes('curia-docs'), `Expected curia-docs analyzer on exported notes:\n${cliRecheck.stdout}`);
  console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS');
  console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
  console.log(
    `CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=3/3 | curia=wt-release/.agents | secretLeaks=0`,
  );
  console.log(`Curia strict   : exit=0 | wt-release=0warn | 告警 0 条`);
  console.log('CLI re-check   : exit=0 | curia-docs analyzer=PASS (exported .agents notes strict-clean)');

  // Final purity audit across both checkouts + clean worktree removal.
  for (const [name, dir] of [['main-repo', mainRepo], ['wt-release', wtRelease]]) {
    assert.deepEqual(listMatchingFiles(dir, (n, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(n)), [], `SQLite leaked into ${name}`);
    assert.deepEqual(listMatchingFiles(dir, (n, isDir) => (isDir && n === '__pycache__') || n.endsWith('.pyc')), [], `__pycache__ leaked into ${name}`);
    assert.equal(existsSync(join(dir, '.dsh')), false, `Unexpected .dsh inside ${name}`);
  }
  const secretHits = listMatchingFiles(mainRepo, (n, isDir) => !isDir && /\.(?:ts|go|py|json|txt|md)$/i.test(n))
    .filter((rel) => { try { const t = readFileSync(join(mainRepo, rel), 'utf8'); return t.includes(SYNTH_LEDGER_API_KEY) || t.includes(SYNTH_SETTLE_TOKEN); } catch { return false; } });
  assert.deepEqual(secretHits, [], `Dynamic secrets leaked into main-repo files: ${secretHits.join(', ')}`);

  gitSync(mainRepo, ['worktree', 'remove', '--force', wtRelease]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);
  assert.equal(gitSync(mainRepo, ['rev-parse', 'main']), amendedTip, 'main HEAD must remain at the amended tip');
  assert.equal(stashShas(), stashShasBefore, 'Stash stack must remain intact at the end (5 layers)');
  assert.equal(gitSync(mainRepo, ['stash', 'list']).split('\n').filter(Boolean).length, 5, 'Expected 5 stash layers at the end');
  console.log(
    `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | secretLeaks=0 | worktreePruned=true (2->1) | wtMetaLeftovers=0 | mainHEAD=amendedTip | stashLayers=5 | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files/${mainCommitCount} commits | stashStack=5 (refs/stash concealed, pop-conflict characterized, crash-recovery preserved) | orphanReleaseNotes+worktree=PASS | amendChain=5 (baseCommitSha resolvable, gc crash-ref pinning) | T2(3-Lang, 0 custom verifiers) | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=stash stacks and orphan histories survive amend chains`,
  );
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox && !worktreeRemoved) {
    try {
      if (existsSync(sandbox.wtRelease)) gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtRelease]);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}