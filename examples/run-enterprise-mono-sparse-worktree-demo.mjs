#!/usr/bin/env node
/**
 * Large-Project Demo #41: 4,000-File Enterprise Mega-Repo With Dual Linked
 * `git worktree`s + Per-Worktree `git sparse-checkout --cone`
 * (`wt-payments` ONLY `domains/payments`, `wt-risk` ONLY `domains/risk`) +
 * 2 `160000` Submodules (`vendor/iso20022-spec`, `vendor/basel-rules`) +
 * All 4 Plugins (`dsh-berrycode` + `mutator` + `cockpit` + `parallel`) +
 * Unpacked Standalone `v0.1.6` `.tgz` Interop.
 *
 * Runs against REAL packed & unpacked standalone `dsh-berrycode-0.1.6.tgz` and
 * `berrycode-cli-0.1.6.tgz` outside the monorepo, with an isolated temp bare origin +
 * main checkout + 2 sparse linked worktrees + external `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-enterprise-mono-sparse-worktree-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const HOST_PKG_JSON = resolve(REPO_ROOT, 'packages/dsh-host/package.json');
const CLI_PKG_JSON = resolve(REPO_ROOT, 'packages/cli/package.json');
const PACK_RELEASE_SCRIPT = resolve(REPO_ROOT, 'scripts/pack-release.mjs');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const MUTATOR_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-mutator/src/index.ts');
const COCKPIT_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-cockpit/src/index.ts');
const PARALLEL_ENTRY = resolve(REPO_ROOT, 'extensions/dsh-berrycode-parallel/src/index.ts');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const PAYMENTS_FILE_COUNT = 600;
const RISK_FILE_COUNT = 600;
const LEGACY_FILE_COUNT = 2800;
const TOTAL_DOMAIN_FILES = PAYMENTS_FILE_COUNT + RISK_FILE_COUNT + LEGACY_FILE_COUNT;

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_TREASURY_KEY = ['sk', 'proj', 'EnterpriseSparseVaultKey410927'].join('-');

// Enable bare Node TypeScript resolution for local .js -> .ts specifiers inside packages/ & extensions/
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file://') &&
      (context.parentURL.includes('/packages/') || context.parentURL.includes('/extensions/'))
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
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE} (run pnpm run build first)`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(PACK_RELEASE_SCRIPT), `Missing pack-release.mjs: ${PACK_RELEASE_SCRIPT}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

function loadClassicClientBundle(clientPath) {
  let loaded;
  runInNewContext(readFileSync(clientPath, 'utf8'), {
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

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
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

function collectTreeEntries(dirRoot) {
  const dirs = [];
  const files = [];
  const symlinks = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        symlinks.push(abs);
      } else if (st.isDirectory()) {
        dirs.push(abs);
        walk(abs);
      } else {
        files.push(abs);
      }
    }
  };
  walk(dirRoot);
  return { dirs, files, symlinks };
}

function hasPathSegment(root, absPath, segment) {
  return relative(root, absPath).split(sep).includes(segment);
}

function assertZeroRuntimeDeps(pkgJsonPath) {
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const entries = Object.entries(pkg[field] ?? {});
    assert.equal(entries.length, 0, `Expected zero ${field} in ${pkgJsonPath}, got: ${JSON.stringify(entries)}`);
  }
}

function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  if (!existsSync(dirRoot)) return found;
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

function runUnpackedCli(cliBinPath, args, cwd, dshHome, extraNodeArgs = []) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, cliBinPath, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 25_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function queryOracleRow(dbPath, runId, oracleId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT proof_status, v8_diff_coverage, cwd, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

function checkSqliteIntegrity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    return Object.values(row ?? {})[0];
  } finally {
    db.close();
  }
}

// ============================================================================
// Domain Source Templates (Payments Go + TS, Risk Python + TS, Legacy 2,800)
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# 4,000-File Enterprise Monorepo Dual-Sparse-Worktree Architecture Manifest',
  'layers:',
  '  - name: payments',
  '    globs:',
  '      - "domains/payments/**"',
  '    forbid_imports:',
  '      - "domains/legacy/"',
  '      - "domains/risk/"',
  '  - name: risk',
  '    globs:',
  '      - "domains/risk/**"',
  '    forbid_imports:',
  '      - "domains/legacy/"',
  '      - "domains/payments/"',
  '  - name: legacy',
  '    globs:',
  '      - "domains/legacy/**"',
  '    forbid_imports: []',
  'canonical_owners:',
  '  routeClearingFee: domains/payments/clearing-ts/src/fee-router.mjs',
  '  meetsClearingThreshold: domains/payments/clearing-ts/src/clearing-limit.mjs',
  '  evaluateExposureGuard: domains/risk/policy-ts/src/exposure-guard.mjs',
  'public_api:',
  '  domains/payments/clearing-ts/src/fee-router.mjs: [routeClearingFee]',
  '  domains/payments/clearing-ts/src/clearing-limit.mjs: [meetsClearingThreshold]',
  '  domains/risk/policy-ts/src/exposure-guard.mjs: [evaluateExposureGuard]',
  '',
].join('\n');

// --- Payments TS: Fee Router (integrated via dsh-berrycode-parallel slot) ---
const PAY_FEE_ROUTER_V1 = [
  'export function routeClearingFee(corridor, amountCents) {',
  '  return { version: 1, corridor, amountCents, feeBps: 0 };',
  '}',
  '',
].join('\n');

const PAY_FEE_ROUTER_V2 = [
  'export function routeClearingFee(corridor, amountCents) {',
  '  const normalized = String(corridor).trim().toUpperCase();',
  '  if (!Number.isInteger(amountCents) || amountCents <= 0) {',
  '    throw new RangeError("amountCents must be a positive integer");',
  '  }',
  '  const feeBps = normalized === "SEPA_INST" ? 5 : 15;',
  '  const feeCents = Math.max(1, Math.round((amountCents * feeBps) / 10_000));',
  '  return { version: 2, corridor: normalized, amountCents, feeBps, feeCents };',
  '}',
  '',
].join('\n');

const PAY_FEE_ROUTER_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('routeClearingFee v2 computes corridor-specific feeBps and feeCents', async () => {",
  "  const { routeClearingFee } = await import(new URL('../src/fee-router.mjs', import.meta.url));",
  "  assert.deepEqual(routeClearingFee('sepa_inst', 100_000), {",
  "    version: 2, corridor: 'SEPA_INST', amountCents: 100_000, feeBps: 5, feeCents: 50,",
  '  });',
  "  assert.deepEqual(routeClearingFee('SWIFT_WIRE', 200_000), {",
  "    version: 2, corridor: 'SWIFT_WIRE', amountCents: 200_000, feeBps: 15, feeCents: 300,",
  '  });',
  "  assert.throws(() => routeClearingFee('SEPA_INST', 0), RangeError);",
  '});',
  '',
].join('\n');

// --- Payments TS: Clearing Limit (chained Rung-5 dsh-berrycode-mutator 100% V8) ---
const PAY_CLEARING_LIMIT_SRC = [
  'export function meetsClearingThreshold(amountCents, thresholdCents) {',
  '  const qualified = amountCents >= thresholdCents;',
  '  return qualified ? "PRIORITY_RTGS" : "BATCH_ACH";',
  '}',
  '',
].join('\n');

const PAY_CLEARING_LIMIT_WEAK_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('meetsClearingThreshold routes high vs low amounts (weak: misses exact boundary)', async () => {",
  "  const { meetsClearingThreshold } = await import(new URL('../src/clearing-limit.mjs', import.meta.url));",
  "  assert.equal(meetsClearingThreshold(500_000, 100_000), 'PRIORITY_RTGS');",
  "  assert.equal(meetsClearingThreshold(25_000, 100_000), 'BATCH_ACH');",
  '});',
  '',
].join('\n');

const PAY_CLEARING_LIMIT_STRONG_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('meetsClearingThreshold pins exact >= threshold boundary (kills >= -> > mutant)', async () => {",
  "  const { meetsClearingThreshold } = await import(new URL('../src/clearing-limit.mjs', import.meta.url));",
  "  assert.equal(meetsClearingThreshold(500_000, 100_000), 'PRIORITY_RTGS');",
  "  assert.equal(meetsClearingThreshold(100_000, 100_000), 'PRIORITY_RTGS');",
  "  assert.equal(meetsClearingThreshold(99_999, 100_000), 'BATCH_ACH');",
  '});',
  '',
].join('\n');

// --- Payments Go: ISO-20022 Settlement Netting (`go test -json ./...`) ---
const GO_MOD_CONTENT = 'module example.com/enterprise/payments/settlement\n\ngo 1.21\n';

const GO_SETTLEMENT_STUB = [
  'package ledger',
  '',
  'type Transfer struct {',
  '\tID          string',
  '\tAmountCents int64',
  '}',
  '',
  'func NetSettlement(transfers []Transfer) (int64, error) {',
  '\treturn -1, nil',
  '}',
  '',
].join('\n');

const GO_SETTLEMENT_IMPL = [
  'package ledger',
  '',
  'import "errors"',
  '',
  'type Transfer struct {',
  '\tID          string',
  '\tAmountCents int64',
  '}',
  '',
  'func NetSettlement(transfers []Transfer) (int64, error) {',
  '\tseen := make(map[string]struct{}, len(transfers))',
  '\tvar total int64',
  '\tfor _, tx := range transfers {',
  '\t\tif tx.ID == "" {',
  '\t\t\treturn 0, errors.New("transfer id required")',
  '\t\t}',
  '\t\tif tx.AmountCents <= 0 {',
  '\t\t\treturn 0, errors.New("amount must be positive")',
  '\t\t}',
  '\t\tif _, dup := seen[tx.ID]; dup {',
  '\t\t\tcontinue',
  '\t\t}',
  '\t\tseen[tx.ID] = struct{}{}',
  '\t\ttotal += tx.AmountCents',
  '\t}',
  '\treturn total, nil',
  '}',
  '',
].join('\n');

const GO_SETTLEMENT_TEST = [
  'package ledger',
  '',
  'import "testing"',
  '',
  'func TestNetSettlementNormal(t *testing.T) {',
  '\tgot, err := NetSettlement([]Transfer{{ID: "TX-1", AmountCents: 1200}, {ID: "TX-2", AmountCents: 3800}})',
  '\tif err != nil || got != 5000 {',
  '\t\tt.Fatalf("expected 5000, nil; got %d, %v", got, err)',
  '\t}',
  '}',
  '',
  'func TestNetSettlementIdempotent(t *testing.T) {',
  '\tgot, err := NetSettlement([]Transfer{{ID: "TX-9", AmountCents: 2500}, {ID: "TX-9", AmountCents: 2500}})',
  '\tif err != nil || got != 2500 {',
  '\t\tt.Fatalf("expected deduplicated 2500, nil; got %d, %v", got, err)',
  '\t}',
  '}',
  '',
  'func TestNetSettlementRejectsNonPositive(t *testing.T) {',
  '\tif _, err := NetSettlement([]Transfer{{ID: "TX-BAD", AmountCents: -50}}); err == nil {',
  '\t\tt.Fatalf("expected error for negative amount")',
  '\t}',
  '}',
  '',
].join('\n');

// --- Risk TS: Exposure Guard (integrated via dsh-berrycode-parallel slot + 100% V8) ---
const RISK_EXPOSURE_GUARD_V1 = [
  'export function evaluateExposureGuard(exposureCents, limitCents) {',
  '  return { version: 1, allowed: false, utilizationBps: 0 };',
  '}',
  '',
].join('\n');

const RISK_EXPOSURE_GUARD_V2 = [
  'export function evaluateExposureGuard(exposureCents, limitCents) {',
  '  if (limitCents <= 0 || exposureCents < 0) {',
  '    throw new RangeError("invalid exposure inputs");',
  '  }',
  '  const utilizationBps = Math.round((exposureCents * 10_000) / limitCents);',
  '  const allowed = exposureCents <= limitCents;',
  '  return { version: 2, allowed, utilizationBps };',
  '}',
  '',
].join('\n');

const RISK_EXPOSURE_GUARD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('evaluateExposureGuard v2 enforces exact <= cap and validates inputs', async () => {",
  "  const { evaluateExposureGuard } = await import(new URL('../src/exposure-guard.mjs', import.meta.url));",
  '  assert.deepEqual(evaluateExposureGuard(75_000, 100_000), { version: 2, allowed: true, utilizationBps: 7500 });',
  '  assert.deepEqual(evaluateExposureGuard(100_000, 100_000), { version: 2, allowed: true, utilizationBps: 10000 });',
  '  assert.deepEqual(evaluateExposureGuard(125_000, 100_000), { version: 2, allowed: false, utilizationBps: 12500 });',
  '  assert.throws(() => evaluateExposureGuard(-1, 100_000), RangeError);',
  '  assert.throws(() => evaluateExposureGuard(10, 0), RangeError);',
  '});',
  '',
].join('\n');

// --- Risk Python: Basel III Risk Scoring (`python3 -m unittest`) ---
const PY_PROJECT_TOML = '[project]\nname = "enterprise-risk-scoring"\nversion = "0.1.0"\n';

const PY_SCORING_STUB = [
  'def compute_risk_tier(score: int, exposure_usd: int) -> str:',
  '    return "UNIMPLEMENTED"',
  '',
].join('\n');

const PY_SCORING_IMPL = [
  'def compute_risk_tier(score: int, exposure_usd: int) -> str:',
  '    if score < 0 or score > 1000 or exposure_usd < 0:',
  '        raise ValueError("invalid score or exposure")',
  '    if score >= 800 or exposure_usd >= 10_000_000:',
  '        return "CRITICAL_HOLD"',
  '    if score >= 450 or exposure_usd >= 2_500_000:',
  '        return "MANUAL_REVIEW"',
  '    return "AUTO_APPROVE"',
  '',
].join('\n');

const PY_SCORING_TEST = [
  'import unittest',
  'from scoring import compute_risk_tier',
  '',
  '',
  'class TestBaselRiskScoring(unittest.TestCase):',
  '    def test_auto_approve_low_risk(self):',
  '        self.assertEqual(compute_risk_tier(220, 500_000), "AUTO_APPROVE")',
  '',
  '    def test_manual_review_and_critical_hold(self):',
  '        self.assertEqual(compute_risk_tier(500, 1_000_000), "MANUAL_REVIEW")',
  '        self.assertEqual(compute_risk_tier(850, 100_000), "CRITICAL_HOLD")',
  '        self.assertEqual(compute_risk_tier(100, 12_000_000), "CRITICAL_HOLD")',
  '',
  '    def test_rejects_out_of_bounds_inputs(self):',
  '        with self.assertRaises(ValueError):',
  '            compute_risk_tier(-5, 100)',
  '        with self.assertRaises(ValueError):',
  '            compute_risk_tier(1001, 100)',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// Fast-Import 4,000-File Repo + 2 Local 160000 Submodules + Bare Origin Seeder
// ============================================================================

function createFastImportStream(entries, commitMessage) {
  const chunks = [];
  chunks.push(
    Buffer.from(
      [
        'commit refs/heads/main',
        'mark :1',
        'author Enterprise Sparse Maintainer <platform@berrycode.local> 1735689600 +0000',
        'committer Enterprise Sparse Maintainer <platform@berrycode.local> 1735689600 +0000',
        `data ${Buffer.byteLength(commitMessage, 'utf8')}`,
        commitMessage,
        '',
      ].join('\n'),
      'utf8',
    ),
  );
  for (const [relPath, content, mode = '100644'] of entries) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    chunks.push(Buffer.from(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`, 'utf8'));
    chunks.push(buf);
    chunks.push(Buffer.from('\n', 'utf8'));
  }
  chunks.push(Buffer.from('\ndone\n', 'utf8'));
  return Buffer.concat(chunks);
}

function seedSubmoduleOrigin(dir, name, version) {
  mkdirSync(dir, { recursive: true });
  gitSync(dir, ['init', '-b', 'main']);
  gitSync(dir, ['config', 'user.name', 'Enterprise Spec Maintainer']);
  gitSync(dir, ['config', 'user.email', 'specs@berrycode.local']);
  writeFileSync(join(dir, 'README.md'), `# ${name} (${version})\n\nImmutable \`160000\` Git submodule fixture.\n`, 'utf8');
  writeFileSync(join(dir, 'spec.mjs'), `export const SPEC_NAME = ${JSON.stringify(name)};\nexport const SPEC_VERSION = ${JSON.stringify(version)};\n`, 'utf8');
  gitSync(dir, ['add', '.']);
  gitSync(dir, ['commit', '-q', '-m', `feat(spec): release ${name} ${version}`]);
  return gitSync(dir, ['rev-parse', 'HEAD']);
}

function buildEnterprise4000Entries() {
  const entries = [];
  const checkDocsBuf = readFileSync(CHECK_DOCS_SRC);

  // Root files (NO relative markdown links to cone-excluded `.agents/` or `docs/` so sparse worktrees pass Curia --strict!)
  entries.push([
    'README.md',
    '# Enterprise Mega-Repo (4,000 Files / Dual Sparse Worktrees / 2 Submodules)\n\nDomains: `domains/payments` (600), `domains/risk` (600), `domains/legacy` (2,800) plus `160000` submodules `vendor/iso20022-spec` and `vendor/basel-rules`.\n',
  ]);
  entries.push([
    'AGENTS.md',
    '# AGENTS.md — Enterprise Sparse Monorepo\n\n- Payments sparse cone: `domains/payments`\n- Risk sparse cone: `domains/risk`\n- Legacy excluded domain: `domains/legacy`\n- Curia verification: `node .agents/tools/check-docs.mjs --strict`\n',
  ]);
  entries.push(['.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML]);
  entries.push(['.agents/tools/check-docs.mjs', checkDocsBuf, '100755']);
  entries.push([
    '.agents/README.md',
    '# Curia Workspace Index\n\nType: guide\nStatus: current\nUpdated: 2026-11-30\n\n一句话说明：企业多域稀疏工作树仓的 Curia 文档目录说明，覆盖 `research/` 与 `notes/implemented/` 战报导出。\n\n## 目录约定\n\n- `research/`：离线导出的运行战报。\n- `notes/implemented/`：已落地运行决策记录。\n',
  ]);
  entries.push([
    '.agents/notes/implemented/2026-11-30-bootstrap-sparse-monorepo.md',
    '# Agent Note: Bootstrap 4,000-File Dual-Sparse-Worktree Monorepo\n\nStatus: implemented\n\n## Problem\n\nEstablish an isolated 4,000-file enterprise monorepo with independent per-worktree sparse-checkout cones and immutable 160000 vendor submodules.\n\n## Decision\n\nPartition tracked source files into `domains/payments` (600), `domains/risk` (600), and `domains/legacy` (2,800), with `wt-payments` and `wt-risk` using per-worktree cone rules.\n\n## Alternatives considered\n\n- Full checkouts per worktree: rejected due to redundant materialization of 2,800 legacy files.\n\n## Consequences\n\nBoth linked worktrees isolate builds and debt while sharing one external `state.db`.\n\n## Related\n\n- [Enterprise Sparse Monorepo Architecture](../../../docs/ARCHITECTURE.md)\n',
  ]);
  entries.push([
    'docs/ARCHITECTURE.md',
    '# Enterprise Sparse Monorepo Architecture\n\nType: standard\nStatus: current\nVersion: 1.0.0\nUpdated: 2026-11-30\n\n一句话说明：定义 4,000 文件三域单仓与双稀疏关联工作树的边界、语言工具链及不可变子模块约束。\n\n## 域划分与工作树隔离\n\n- `domains/payments`（600 文件）：Go 清算净额引擎与 TypeScript 费率/限额服务，由 `wt-payments` 稀疏检出。\n- `domains/risk`（600 文件）：Python Basel III 评分引擎与 TypeScript 敞口守卫，由 `wt-risk` 稀疏检出。\n- `domains/legacy`（2,800 文件）：历史遗留桥接代码，在两个稀疏工作树中均被锥形排除。\n- `vendor/iso20022-spec` 与 `vendor/basel-rules`：不可变 `160000` Git 子模块。\n',
  ]);

  // 1. domains/payments — EXACTLY 600 files
  const paymentFixed = [
    ['domains/payments/settlement-go/go.mod', GO_MOD_CONTENT],
    ['domains/payments/settlement-go/ledger/settlement.go', GO_SETTLEMENT_STUB],
    ['domains/payments/settlement-go/ledger/settlement_test.go', GO_SETTLEMENT_TEST],
    ['domains/payments/clearing-ts/src/fee-router.mjs', PAY_FEE_ROUTER_V1],
    ['domains/payments/clearing-ts/tests/fee-router.test.mjs', PAY_FEE_ROUTER_TEST],
    ['domains/payments/clearing-ts/src/clearing-limit.mjs', PAY_CLEARING_LIMIT_SRC],
    ['domains/payments/clearing-ts/tests/clearing-limit.test.mjs', PAY_CLEARING_LIMIT_WEAK_TEST],
  ];
  for (const item of paymentFixed) entries.push(item);
  const payFillerCount = PAYMENTS_FILE_COUNT - paymentFixed.length;
  for (let i = 1; i <= payFillerCount; i += 1) {
    const id = String(i).padStart(3, '0');
    entries.push([
      `domains/payments/modules/pay-mod-${id}.mjs`,
      `export const PAYMENT_MOD_${id} = { id: 'pay-${id}', tier: ${(i % 4) + 1} };\n`,
    ]);
  }

  // 2. domains/risk — EXACTLY 600 files
  const riskFixed = [
    ['domains/risk/scoring-py/pyproject.toml', PY_PROJECT_TOML],
    ['domains/risk/scoring-py/scoring.py', PY_SCORING_STUB],
    ['domains/risk/scoring-py/tests/test_scoring.py', PY_SCORING_TEST],
    ['domains/risk/policy-ts/src/exposure-guard.mjs', RISK_EXPOSURE_GUARD_V1],
    ['domains/risk/policy-ts/tests/exposure-guard.test.mjs', RISK_EXPOSURE_GUARD_TEST],
  ];
  for (const item of riskFixed) entries.push(item);
  const riskFillerCount = RISK_FILE_COUNT - riskFixed.length;
  for (let i = 1; i <= riskFillerCount; i += 1) {
    const id = String(i).padStart(3, '0');
    entries.push([
      `domains/risk/modules/risk-mod-${id}.mjs`,
      `export const RISK_MOD_${id} = { id: 'risk-${id}', weightBps: ${100 + (i % 900)} };\n`,
    ]);
  }

  // 3. domains/legacy — EXACTLY 2,800 files (excluded from BOTH wt-payments and wt-risk!)
  for (let i = 1; i <= LEGACY_FILE_COUNT; i += 1) {
    const shard = String(Math.floor((i - 1) / 200) + 1).padStart(2, '0');
    const id = String(i).padStart(4, '0');
    entries.push([
      `domains/legacy/shard-${shard}/legacy-${id}.mjs`,
      `export const LEGACY_REC_${id} = ${i};\n`,
    ]);
  }

  return entries;
}

// ============================================================================
// Independent Unpacked DSH Host Runtime Harness (1 per sparse linked worktree)
// ============================================================================

function createWorktreeHost(label) {
  const listeners = new Map();
  const commandsMap = new Map();
  const toolsMap = new Map();
  const guards = [];
  const routes = new Map();
  const cleanups = [];
  let registeredProjection = null;
  let mountedBrowserDock = null;
  let isolatedBucket = null;
  let tokenSeq = 0;
  let goalSeq = 0;
  let workflowHandler = async () => {
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-${label}-${++goalSeq}`, objective: opts.objective, status: 'active' }),
      get: () => undefined,
      update: async (opts) => ({ id: opts.goalId, status: opts.action }),
    },
    workflowEngine: { start: (opts) => workflowHandler(opts) },
    sessionProjections: {
      register: (proj) => {
        registeredProjection = proj;
        return () => {
          if (registeredProjection === proj) registeredProjection = null;
        };
      },
      appendPluginRecord: () => {},
    },
    http: {
      get: (path, handler) => {
        routes.set(path, handler);
        return () => routes.delete(path);
      },
    },
    llm: {
      listModels: async () => [
        { id: 'claude-sonnet-4-5', family: 'claude' },
        { id: 'gpt-5-codex', family: 'openai' },
      ],
    },
    subagents: {
      startActivation: async () => ({ id: `sub-${label}-1` }),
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
      guard: (fn) => {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
      get: (toolName) => toolsMap.get(toolName),
    },
  };

  const ctx = {
    ...services,
    get: (svcName) => services[svcName],
    provide: (svcName, val) => {
      services[svcName] = val;
      ctx[svcName] = val;
    },
    inject: (deps, cb) => {
      if (deps.every((d) => d in services)) return cb(ctx);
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
    for (const fn of [...(listeners.get('tools/pre-execute') ?? [])]) {
      const decision = await fn(exec);
      if (decision?.kind === 'deny') {
        return {
          isError: true,
          content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }),
        };
      }
    }
    for (const guard of [...guards]) {
      const decision = guard(exec);
      if (decision) {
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
    label,
    ctx,
    routes,
    mountUnpackedHost: (mod, config) => {
      // Isolate HMR retainer bucket so BOTH concurrent sparse worktree hosts run independently
      globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
      const service = mod.apply(ctx, config);
      isolatedBucket = mod.acquireRetainedState(mod.name);
      globalThis[mod.HMR_RETAINER_SYMBOL]?.delete(mod.name);
      return service;
    },
    mountUnpackedClient: (clientMod) => {
      const connection = {
        getSessionProjection: (sid, key) => (registeredProjection?.id === key ? registeredProjection.project(sid) : null),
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
      clientMod.apply({
        connection,
        conversation,
        get: (svcName) =>
          svcName === 'connection' || svcName === '@deepseek-ai/dsh-client-connection'
            ? connection
            : svcName === 'conversation' || svcName === '@deepseek-ai/dsh-client-ui-conversation'
              ? conversation
              : undefined,
      });
    },
    renderBrowserDock: (sessionId) => (mountedBrowserDock ? mountedBrowserDock.render({ sessionId }) : null),
    getRegisteredProjection: () => registeredProjection,
    getState: () => {
      assert.ok(isolatedBucket, `[${label}] Host not mounted`);
      return isolatedBucket.state;
    },
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    emit: (ev, ...args) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args);
    },
    runCommandHandler: async (cmdName, args, execCtx) =>
      commandsMap.get(cmdName).handler({
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
        args,
      }),
    runCommand: async (cmdName, args, execCtx) => commandsMap.get(cmdName).execute(execCtx, args),
    callTool: async (toolName, args, execCtx) => {
      const def = toolsMap.get(toolName);
      const exec = {
        token: `${label}-tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => def.execute(args, exec));
    },
    writeFileViaTool: async (repoRoot, relPath, content, execCtx) => {
      const exec = {
        token: `${label}-tok-${++tokenSeq}`,
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, async () => {
        const abs = join(repoRoot, relPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
      isolatedBucket?.state?.disposeAllStores();
      mountedBrowserDock = null;
    },
  };
}

// ============================================================================
// Main Live 4-Stage Execution
// ============================================================================

async function main() {
  ensureBuiltArtifacts();

  const [coreMod, enginesMod, mutatorMod, cockpitMod, parallelMod] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    import(pathToFileURL(MUTATOR_ENTRY).href),
    import(pathToFileURL(COCKPIT_ENTRY).href),
    import(pathToFileURL(PARALLEL_ENTRY).href),
  ]);

  for (const ext of [mutatorMod, cockpitMod, parallelMod]) {
    assert.deepEqual([...ext.inject], ['berrycode'], `${ext.name} must declare inject=['berrycode']`);
  }

  const exposedBugs = [];
  let tempRoot = null;
  let hostPay = null;
  let hostRisk = null;
  const extDisposers = [];

  try {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-sparse-wt-demo-')));
    const originRepo = join(tempRoot, 'origin.git');
    const subIsoOrigin = join(tempRoot, 'sub-iso20022-origin');
    const subBaselOrigin = join(tempRoot, 'sub-basel-origin');
    const mainRepo = join(tempRoot, 'main-repo');
    const wtPayments = join(tempRoot, 'wt-payments');
    const wtRisk = join(tempRoot, 'wt-risk');
    const dshHome = join(tempRoot, 'dsh-home');
    const releaseDir = join(tempRoot, 'release-tarballs');
    const unpackDir = join(tempRoot, 'unpacked');
    const hostUnpackDir = join(unpackDir, 'host');
    const cliUnpackDir = join(unpackDir, 'cli');
    const slotsPayDir = join(tempRoot, 'slots-payments');
    const slotsRiskDir = join(tempRoot, 'slots-risk');

    for (const dir of [
      originRepo,
      mainRepo,
      dshHome,
      releaseDir,
      hostUnpackDir,
      cliUnpackDir,
      slotsPayDir,
      slotsRiskDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    const hostPkg = JSON.parse(readFileSync(HOST_PKG_JSON, 'utf8'));
    const cliPkg = JSON.parse(readFileSync(CLI_PKG_JSON, 'utf8'));
    const version = hostPkg.version;
    assert.ok(typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version), `Invalid dsh-berrycode version: ${version}`);
    assert.equal(cliPkg.version, version, `Expected @berrycode/cli version ${version}, got ${cliPkg.version}`);
    console.log(
      `Large-Project Demo #41: 4,000-File Enterprise Mega-Repo (Dual Linked git worktrees + Per-Worktree git sparse-checkout --cone + 2x 160000 Submodules + All 4 Plugins + Unpacked v${version} .tgz Interop)`,
    );
    console.log(`Temp Origin    : ${originRepo}`);
    console.log(`Temp Main repo : ${mainRepo}`);
    console.log(`Temp wt-pay    : ${wtPayments}`);
    console.log(`Temp wt-risk   : ${wtRisk}`);
    console.log(`External DSH   : ${dshHome}`);

    // ========================================================================
    // Stage 1 — 4,000-File Repo + Dual Linked Worktrees With Independent Per-Worktree `git sparse-checkout --cone`
    // ========================================================================
    stage(1, '4,000-File Repo + Dual Linked Worktrees With Independent Per-Worktree git sparse-checkout --cone');

    const seedT0 = performance.now();
    // 1a. Seed bare origin + 2 local upstream repos for 160000 submodules
    gitSync(originRepo, ['init', '--bare', '-b', 'main']);
    const isoHeadSha = seedSubmoduleOrigin(subIsoOrigin, 'vendor/iso20022-spec', '2026.1');
    const baselHeadSha = seedSubmoduleOrigin(subBaselOrigin, 'vendor/basel-rules', '3.1.0');

    // 1b. Fast-import 4,000 domain files (payments=600, risk=600, legacy=2,800) + root Curia/arch metadata into mainRepo
    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Enterprise Sparse Maintainer']);
    gitSync(mainRepo, ['config', 'user.email', 'platform@berrycode.local']);
    const importStream = createFastImportStream(
      buildEnterprise4000Entries(),
      'feat(enterprise): seed 4,000-file payments/risk/legacy monorepo',
    );
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: mainRepo,
      input: importStream,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
    });
    gitSync(mainRepo, ['checkout', '-q', '-f', 'main']);

    // 1c. Add 2 real `160000` submodules and push main to isolated temp bare origin
    gitSync(mainRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subIsoOrigin, 'vendor/iso20022-spec']);
    gitSync(mainRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subBaselOrigin, 'vendor/basel-rules']);
    gitSync(mainRepo, ['commit', '-q', '-m', 'chore(vendor): pin vendor/iso20022-spec and vendor/basel-rules 160000 submodules']);
    gitSync(mainRepo, ['remote', 'add', 'origin', originRepo]);
    gitSync(mainRepo, ['push', '-q', '-u', 'origin', 'main']);
    const mainHeadSha = gitSync(mainRepo, ['rev-parse', 'HEAD']);

    // 1d. Create dual linked git worktrees with independent per-worktree `git sparse-checkout set --cone`!
    const wtT0 = performance.now();
    gitSync(mainRepo, ['worktree', 'add', '-q', '-b', 'feat/payments-sparse', wtPayments]);
    gitSync(mainRepo, ['worktree', 'add', '-q', '-b', 'feat/risk-sparse', wtRisk]);
    gitSync(wtPayments, ['sparse-checkout', 'set', '--cone', 'domains/payments']);
    gitSync(wtRisk, ['sparse-checkout', 'set', '--cone', 'domains/risk']);
    const wtMs = Math.round(performance.now() - wtT0);
    const seedMs = Math.round(performance.now() - seedT0);

    // Verify 4,000 domain files + 2 real `160000` submodules in mainRepo
    const allTracked = gitSync(mainRepo, ['ls-files']).split(/\r?\n/).filter(Boolean);
    const trackedPay = allTracked.filter((f) => f.startsWith('domains/payments/'));
    const trackedRisk = allTracked.filter((f) => f.startsWith('domains/risk/'));
    const trackedLegacy = allTracked.filter((f) => f.startsWith('domains/legacy/'));
    assert.equal(trackedPay.length, PAYMENTS_FILE_COUNT, `Expected ${PAYMENTS_FILE_COUNT} payments files, got ${trackedPay.length}`);
    assert.equal(trackedRisk.length, RISK_FILE_COUNT, `Expected ${RISK_FILE_COUNT} risk files, got ${trackedRisk.length}`);
    assert.equal(trackedLegacy.length, LEGACY_FILE_COUNT, `Expected ${LEGACY_FILE_COUNT} legacy files, got ${trackedLegacy.length}`);
    assert.equal(trackedPay.length + trackedRisk.length + trackedLegacy.length, TOTAL_DOMAIN_FILES);

    const lsTreeSubs = gitSync(mainRepo, ['ls-tree', '-r', 'HEAD'])
      .split(/\r?\n/)
      .filter((l) => l.startsWith('160000 commit '));
    assert.equal(lsTreeSubs.length, 2, `Expected 2 160000 submodules, got ${lsTreeSubs.join(', ')}`);
    assert.ok(lsTreeSubs.includes(`160000 commit ${isoHeadSha}\tvendor/iso20022-spec`));
    assert.ok(lsTreeSubs.includes(`160000 commit ${baselHeadSha}\tvendor/basel-rules`));

    // Verify per-worktree `<gitDir>/info/sparse-checkout` & `<gitDir>/config.worktree` & disk materialization
    const gitCommonDir = realpathSync(resolve(mainRepo, gitSync(mainRepo, ['rev-parse', '--git-common-dir'])));
    const payGitDir = realpathSync(resolve(wtPayments, gitSync(wtPayments, ['rev-parse', '--git-dir'])));
    const riskGitDir = realpathSync(resolve(wtRisk, gitSync(wtRisk, ['rev-parse', '--git-dir'])));
    assert.equal(realpathSync(resolve(wtPayments, gitSync(wtPayments, ['rev-parse', '--git-common-dir']))), gitCommonDir);
    assert.equal(realpathSync(resolve(wtRisk, gitSync(wtRisk, ['rev-parse', '--git-common-dir']))), gitCommonDir);
    assert.notEqual(payGitDir, riskGitDir);
    assert.equal(existsSync(join(gitCommonDir, 'info', 'sparse-checkout')), false, 'Common gitDir must NOT have shared sparse-checkout');
    assert.equal(existsSync(join(payGitDir, 'info', 'sparse-checkout')), true, 'wt-payments must have per-worktree info/sparse-checkout');
    assert.equal(existsSync(join(riskGitDir, 'info', 'sparse-checkout')), true, 'wt-risk must have per-worktree info/sparse-checkout');
    assert.equal(existsSync(join(payGitDir, 'config.worktree')), true, 'wt-payments must have config.worktree');
    assert.equal(existsSync(join(riskGitDir, 'config.worktree')), true, 'wt-risk must have config.worktree');

    const payConeRules = readFileSync(join(payGitDir, 'info', 'sparse-checkout'), 'utf8');
    const riskConeRules = readFileSync(join(riskGitDir, 'info', 'sparse-checkout'), 'utf8');
    assert.ok(payConeRules.includes('/domains/payments/') && !payConeRules.includes('/domains/risk/'), payConeRules);
    assert.ok(riskConeRules.includes('/domains/risk/') && !riskConeRules.includes('/domains/payments/'), riskConeRules);

    // Physical cone isolation on disk
    assert.equal(existsSync(join(wtPayments, 'domains/payments')), true);
    assert.equal(existsSync(join(wtPayments, 'domains/risk')), false);
    assert.equal(existsSync(join(wtPayments, 'domains/legacy')), false);
    assert.equal(existsSync(join(wtPayments, 'vendor/iso20022-spec')), false);
    assert.equal(existsSync(join(wtPayments, 'vendor/basel-rules')), false);

    assert.equal(existsSync(join(wtRisk, 'domains/risk')), true);
    assert.equal(existsSync(join(wtRisk, 'domains/payments')), false);
    assert.equal(existsSync(join(wtRisk, 'domains/legacy')), false);
    assert.equal(existsSync(join(wtRisk, 'vendor/iso20022-spec')), false);
    assert.equal(existsSync(join(wtRisk, 'vendor/basel-rules')), false);

    // Inspect CE_SKIP_WORKTREE (`S `) counts in both sparse worktrees
    const countIndexFlags = (cwd) => {
      const raw = execFileSync('git', ['ls-files', '-v', '-z'], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      const items = raw.split('\0').filter(Boolean);
      return {
        total: items.length,
        skip: items.filter((e) => e.startsWith('S ')),
        materialized: items.filter((e) => e.startsWith('H ')),
      };
    };
    const payFlags = countIndexFlags(wtPayments);
    const riskFlags = countIndexFlags(wtRisk);
    assert.ok(payFlags.skip.length >= 3402, `Expected >= 3,402 CE_SKIP_WORKTREE in wt-payments, got ${payFlags.skip.length}`);
    assert.ok(riskFlags.skip.length >= 3402, `Expected >= 3,402 CE_SKIP_WORKTREE in wt-risk, got ${riskFlags.skip.length}`);
    assert.equal(gitSync(wtPayments, ['status', '--porcelain=v2']), '', 'Expected clean git status in wt-payments');
    assert.equal(gitSync(wtRisk, ['status', '--porcelain=v2']), '', 'Expected clean git status in wt-risk');

    // 1e. Verify `verifyGitControlPlane` & `GitWorkspaceEngine` on main, wt-payments, wt-risk!
    const tCpMain0 = performance.now();
    const cpMain = await enginesMod.verifyGitControlPlane(mainRepo);
    const cpMainMs = performance.now() - tCpMain0;

    const tCpPay0 = performance.now();
    const cpPay = await enginesMod.verifyGitControlPlane(wtPayments);
    const cpPayMs = performance.now() - tCpPay0;

    const tCpRisk0 = performance.now();
    const cpRisk = await enginesMod.verifyGitControlPlane(wtRisk);
    const cpRiskMs = performance.now() - tCpRisk0;

    if (!cpPay.ok) {
      exposedBugs.push(
        `[BUG-PER-WT-SPARSE-CP] verifyGitControlPlane(wt-payments) failed on clean per-worktree sparse-checkout --cone domains/payments: ${cpPay.detail}`,
      );
    }
    if (!cpRisk.ok) {
      exposedBugs.push(
        `[BUG-PER-WT-SPARSE-CP] verifyGitControlPlane(wt-risk) failed on clean per-worktree sparse-checkout --cone domains/risk: ${cpRisk.detail}`,
      );
    }
    assert.equal(cpMain.ok, true, `verifyGitControlPlane(mainRepo) failed: ${cpMain.detail}`);
    assert.equal(cpPay.ok, true, `verifyGitControlPlane(wt-payments) failed: ${cpPay.detail}`);
    assert.equal(cpRisk.ok, true, `verifyGitControlPlane(wt-risk) failed: ${cpRisk.detail}`);
    assert.equal(new Set([cpMain.digest, cpPay.digest, cpRisk.digest]).size, 3, 'All 3 checkouts must produce distinct control-plane digests');

    // Probe clean `listDirtyPaths()` on main vs BOTH sparse linked worktrees (exposes cone-excluded 160000 submodule false .M bug!)
    const mainDirty = await enginesMod.listDirtyPaths(mainRepo);
    const payDirty = await enginesMod.listDirtyPaths(wtPayments);
    const riskDirty = await enginesMod.listDirtyPaths(wtRisk);
    assert.deepEqual(mainDirty, [], `Expected clean mainRepo listDirtyPaths, got: ${JSON.stringify(mainDirty)}`);

    const subPaths = new Set(['vendor/iso20022-spec', 'vendor/basel-rules']);
    if (payDirty.length > 0 || riskDirty.length > 0) {
      assert.ok(
        [...payDirty, ...riskDirty].every((d) => subPaths.has(d.path) && d.status === '.M'),
        `Unexpected non-submodule dirty entries on clean sparse worktrees: pay=${JSON.stringify(payDirty)}, risk=${JSON.stringify(riskDirty)}`,
      );
      exposedBugs.push(
        `[BUG-SPARSE-WT-SUBMODULE-DIRTY] packages/engines/src/git-workspace.ts:262-276 listDirtyInternal() does not consult parseSparseCone(gitDir, commonDir, configRaw) when checking HEAD 160000 gitlinks: in clean per-worktree sparse-checkout linked worktrees (wt-payments cone=domains/payments, wt-risk cone=domains/risk; \`git status --porcelain=v2\` empty), cone-excluded submodules (${[...subPaths].join(', ')}) have CE_SKIP_WORKTREE and absent working-tree directories, causing fs.lstatSync(fullPath) to throw ENOENT and catch { dirty = true } to falsely report them as dirty \`.M\` entries. Observed listDirtyPaths(wt-payments)=${JSON.stringify(payDirty)} | listDirtyPaths(wt-risk)=${JSON.stringify(riskDirty)}`,
      );
    }

    // 1f. Verify in-cone `git update-index --skip-worktree` tamper IS caught on BOTH wt-payments AND wt-risk!
    const probeInConeTamper = async (wtRoot, relTarget, label) => {
      gitSync(wtRoot, ['update-index', '--skip-worktree', relTarget]);
      let tampered;
      try {
        tampered = await enginesMod.verifyGitControlPlane(wtRoot);
      } finally {
        gitSync(wtRoot, ['update-index', '--no-skip-worktree', relTarget]);
      }
      const restored = await enginesMod.verifyGitControlPlane(wtRoot);
      if (tampered.ok) {
        exposedBugs.push(
          `[BUG-SPARSE-INCONE-BYPASS] verifyGitControlPlane(${label}) failed to catch malicious in-cone \`git update-index --skip-worktree ${relTarget}\`!`,
        );
      }
      assert.equal(tampered.ok, false, `${label} must reject in-cone --skip-worktree tamper on ${relTarget}`);
      assert.ok(
        tampered.detail?.includes(relTarget),
        `${label} tamper detail must mention ${relTarget}, got: ${tampered.detail}`,
      );
      assert.equal(restored.ok, true, `${label} must pass after --no-skip-worktree restore: ${restored.detail}`);
    };
    await probeInConeTamper(wtPayments, 'domains/payments/modules/pay-mod-001.mjs', 'wt-payments');
    await probeInConeTamper(wtRisk, 'domains/risk/modules/risk-mod-001.mjs', 'wt-risk');

    // 1g. Benchmark GitWorkspaceEngine capture + reconcile + unauthorized rollback across BOTH sparse linked worktrees!
    const gitEngine = new enginesMod.GitWorkspaceEngine({ dshHome });
    const benchCycles = [];
    for (const [wtRoot, relEdit, allowedGlob, lockedTest] of [
      [wtPayments, 'domains/payments/modules/pay-mod-002.mjs', 'domains/payments/**', 'domains/payments/clearing-ts/tests/fee-router.test.mjs'],
      [wtRisk, 'domains/risk/modules/risk-mod-002.mjs', 'domains/risk/**', 'domains/risk/policy-ts/tests/exposure-guard.test.mjs'],
      [wtPayments, 'domains/payments/modules/pay-mod-003.mjs', 'domains/payments/**', 'domains/payments/clearing-ts/tests/fee-router.test.mjs'],
      [wtRisk, 'domains/risk/modules/risk-mod-003.mjs', 'domains/risk/**', 'domains/risk/policy-ts/tests/exposure-guard.test.mjs'],
    ]) {
      const orig = readFileSync(join(wtRoot, relEdit), 'utf8');
      const t0 = performance.now();
      const snap = await gitEngine.capturePreDispatchSnapshot(wtRoot, [lockedTest]);
      writeFileSync(join(wtRoot, relEdit), `${orig}// sparse-o-dirty-probe\n`, 'utf8');
      const rec = await gitEngine.reconcilePostDispatch({
        repoRoot: wtRoot,
        snapshot: snap,
        lockedPaths: [lockedTest],
        forbiddenGlobs: [],
        allowedWriteGlobs: [allowedGlob],
      });
      benchCycles.push(performance.now() - t0);
      assert.equal(rec.ok, true, `GitWorkspaceEngine reconcile failed on ${wtRoot}: ${JSON.stringify(rec)}`);
      assert.equal(rec.controlPlaneTampered, false);
      assert.deepEqual(rec.changedPaths, [relEdit]);
      writeFileSync(join(wtRoot, relEdit), orig, 'utf8');
    }
    const medianDirtyMs = median(benchCycles);
    assert.ok(medianDirtyMs < perfBudget(1500), `Expected O(dirty) median < 1500ms on 4,000-file sparse worktrees, got ${medianDirtyMs.toFixed(1)}ms`);

    // Verify unauthorized write rollback on wt-payments
    const payLockedRel = 'domains/payments/clearing-ts/tests/fee-router.test.mjs';
    const payLockedOrig = readFileSync(join(wtPayments, payLockedRel), 'utf8');
    const rbSnap = await gitEngine.capturePreDispatchSnapshot(wtPayments, [payLockedRel]);
    writeFileSync(join(wtPayments, payLockedRel), `${payLockedOrig}// unauthorized tamper\n`, 'utf8');
    const rbRec = await gitEngine.reconcilePostDispatch({
      repoRoot: wtPayments,
      snapshot: rbSnap,
      lockedPaths: [payLockedRel],
      forbiddenGlobs: [],
      allowedWriteGlobs: ['domains/payments/clearing-ts/src/**'],
    });
    assert.equal(rbRec.ok, false);
    assert.equal(rbRec.controlPlaneTampered, false);
    assert.ok(rbRec.rolledBackPaths.includes(payLockedRel));
    assert.equal(readFileSync(join(wtPayments, payLockedRel), 'utf8'), payLockedOrig);

    // Dynamic synthetic secret diff-guard check (zero literal secret in source)
    const secretDiff = [
      'diff --git a/domains/payments/modules/pay-mod-001.mjs b/domains/payments/modules/pay-mod-001.mjs',
      '--- a/domains/payments/modules/pay-mod-001.mjs',
      '+++ b/domains/payments/modules/pay-mod-001.mjs',
      '@@ -1 +1,2 @@',
      ' export const PAYMENT_MOD_001 = { id: "pay-001", tier: 2 };',
      `+export const VAULT_API_KEY = "${SYNTH_TREASURY_KEY}";`,
    ].join('\n');
    const secretGuard = enginesMod.runDiffGuard({
      repoRoot: wtPayments,
      changedPaths: ['domains/payments/modules/pay-mod-001.mjs'],
      diffText: secretDiff,
    });
    assert.equal(secretGuard.ok, false);
    assert.ok(secretGuard.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));

    console.log(
      `Scale verified : ${TOTAL_DOMAIN_FILES} domain files (payments=${PAYMENTS_FILE_COUNT}, risk=${RISK_FILE_COUNT}, legacy=${LEGACY_FILE_COUNT}; ${allTracked.length} total tracked) + 2x 160000 submodules (iso20022-spec, basel-rules) | seed=${(seedMs).toFixed(1)}ms (wt=${(wtMs).toFixed(1)}ms)`,
    );
    console.log(
      `Sparse cones   : wt-payments=domains/payments(skip=${payFlags.skip.length}, onDisk=payments-only) | wt-risk=domains/risk(skip=${riskFlags.skip.length}, onDisk=risk-only) | perWorktreeInfo=2/2`,
    );
    console.log(
      `Control plane  : main=PASS(${cpMainMs.toFixed(1)}ms) | wt-payments=PASS(${cpPayMs.toFixed(1)}ms, 0 false skip-worktree) | wt-risk=PASS(${cpRiskMs.toFixed(1)}ms, 0 false skip-worktree) | inConeTamper(both)=CAUGHT`,
    );
    console.log(
      `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${Math.max(...benchCycles).toFixed(1)}ms | lockedRollback=PASS | diffGuardSecret=CAUGHT | sparseSubmoduleDirtyBug=${exposedBugs.length > 0 ? 'EXPOSED' : 'CLEAN'}`,
    );

    // ========================================================================
    // Stage 2 — Unpacked Standalone `dsh-berrycode-0.1.6.tgz` + `berrycode-cli-0.1.6.tgz` +
    //           All 4 Plugins (`mutator`/`cockpit`/`parallel`) Running Concurrently Across Both Sparse Worktrees
    // ========================================================================
    stage(
      2,
      `Unpacked Standalone dsh-berrycode-${version}.tgz + berrycode-cli-${version}.tgz + All 4 Plugins Concurrently Across Both Sparse Worktrees`,
    );

    // 2a. Pack & unpack REAL standalone tarballs outside the monorepo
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

    const checksumCmd = process.platform === 'darwin' ? 'shasum' : 'sha256sum';
    const checksumArgs = process.platform === 'darwin' ? ['-a', '256', '-c', 'SHA256SUMS.txt'] : ['-c', 'SHA256SUMS.txt'];
    const checksumProc = spawnSync(checksumCmd, checksumArgs, { cwd: releaseDir, encoding: 'utf8', timeout: 15_000 });
    assert.equal(checksumProc.status, 0, `${checksumCmd} failed:\n${checksumProc.stdout}\n${checksumProc.stderr}`);
    assert.ok(checksumProc.stdout.includes(`${hostTgzName}: OK`));
    assert.ok(checksumProc.stdout.includes(`${cliTgzName}: OK`));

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

    const unpackedClientMod = loadClassicClientBundle(unpackedHostClient);
    const [unpackedHostModPay, unpackedHostModRisk] = await Promise.all([
      import(`${pathToFileURL(unpackedHostIndex).href}?demo41=pay-${Date.now()}`),
      import(`${pathToFileURL(unpackedHostIndex).href}?demo41=risk-${Date.now()}`),
    ]);

    // 2b. Mount TWO concurrent unpacked v0.1.6 Hosts + ALL 3 extensions (mutator, cockpit, parallel) + Browser Dock!
    hostPay = createWorktreeHost('wt-payments');
    hostRisk = createWorktreeHost('wt-risk');
    const svcPay = hostPay.mountUnpackedHost(unpackedHostModPay, { dshHome });
    const svcRisk = hostRisk.mountUnpackedHost(unpackedHostModRisk, { dshHome });
    hostPay.mountUnpackedClient(unpackedClientMod);
    hostRisk.mountUnpackedClient(unpackedClientMod);

    // Mount dsh-berrycode-mutator on BOTH hosts (payments clearing-limit >= boundary + risk exposure-guard <= boundary)
    extDisposers.push(
      hostPay.ctx.inject(mutatorMod.inject, (c) =>
        mutatorMod.apply(c, {
          oracleIds: ['orc-pay-clearing'],
          targetPaths: ['domains/payments/clearing-ts/src/clearing-limit.mjs'],
          maxMutants: 4,
        }),
      ),
      hostRisk.ctx.inject(mutatorMod.inject, (c) =>
        mutatorMod.apply(c, {
          oracleIds: ['orc-risk-exposure'],
          targetPaths: ['domains/risk/policy-ts/src/exposure-guard.mjs'],
          maxMutants: 4,
        }),
      ),
    );

    // Mount dsh-berrycode-cockpit on BOTH hosts behind strict read-only Proxies
    const cockpitAccessedKeys = new Set();
    const mountReadOnlyCockpit = (host) =>
      host.ctx.inject(cockpitMod.inject, (c) => {
        const raw = c.get('berrycode');
        const readOnlyBerrycode = new Proxy(
          { getActiveRunSummary: (sid) => raw.getActiveRunSummary(sid) },
          {
            get(target, prop, receiver) {
              if (typeof prop === 'string') {
                cockpitAccessedKeys.add(prop);
                if (prop !== 'getActiveRunSummary') {
                  throw new Error(`dsh-berrycode-cockpit attempted forbidden BerrycodeService.${prop} access`);
                }
              }
              return Reflect.get(target, prop, receiver);
            },
          },
        );
        return cockpitMod.apply({ berrycode: readOnlyBerrycode, http: c.http, effect: c.effect });
      });
    extDisposers.push(mountReadOnlyCockpit(hostPay), mountReadOnlyCockpit(hostRisk));

    // Mount dsh-berrycode-parallel on BOTH sparse linked worktrees
    extDisposers.push(
      hostPay.ctx.inject(parallelMod.inject, (c) =>
        parallelMod.apply(c, { repoRoot: wtPayments, baseDir: slotsPayDir, maxSlots: 2 }),
      ),
      hostRisk.ctx.inject(parallelMod.inject, (c) =>
        parallelMod.apply(c, { repoRoot: wtRisk, baseDir: slotsRiskDir, maxSlots: 2 }),
      ),
    );

    assert.deepEqual(svcPay.getVerifiers().map((v) => v.id), ['dsh-berrycode-mutator']);
    assert.deepEqual(svcRisk.getVerifiers().map((v) => v.id), ['dsh-berrycode-mutator']);
    assert.equal(hostPay.routes.has('/api/berrycode.v1/status'), true);
    assert.equal(hostRisk.routes.has('/api/berrycode.v1/status'), true);
    assert.notEqual(svcPay.getWorkspaceSlot(), null);
    assert.notEqual(svcRisk.getWorkspaceSlot(), null);

    // 2c. Start BOTH Runs concurrently (wt-payments T3 UltraCode + wt-risk T2 BerryCode)!
    const sessionPay = 'sess-sparse-pay';
    const sessionRisk = 'sess-sparse-risk';
    const payCtx = {
      sessionId: sessionPay,
      workspaceRoot: wtPayments,
      agent: { id: 'lead-pay', sessionId: sessionPay, workspaceRoot: wtPayments, cwd: wtPayments, model: 'claude-sonnet-4-5' },
    };
    const riskCtx = {
      sessionId: sessionRisk,
      workspaceRoot: wtRisk,
      agent: { id: 'lead-risk', sessionId: sessionRisk, workspaceRoot: wtRisk, cwd: wtRisk, model: 'claude-sonnet-4-5' },
    };

    const [startPayRes, startRiskRes] = await Promise.all([
      hostPay.runCommandHandler('ultracode', 'Deliver sparse wt-payments clearing, mutator boundary, and Go settlement netting', payCtx),
      hostRisk.runCommandHandler('berry', 'start "Deliver sparse wt-risk exposure guard and Python Basel III risk scoring"', riskCtx),
    ]);
    assert.equal(startPayRes.ok, true, `wt-payments /ultracode start failed: ${startPayRes.text}`);
    assert.equal(startRiskRes.ok, true, `wt-risk /berry start failed: ${startRiskRes.text}`);

    const storePay = hostPay.getState().stores.get(wtPayments);
    const storeRisk = hostRisk.getState().stores.get(wtRisk);
    assert.ok(storePay && storeRisk, 'Both sparse worktrees must open SqliteStateStore');

    // Verify shared external state.db via --git-common-dir & ZERO .dsh/sqlite inside checkouts!
    const expectedDb = enginesMod.resolveExternalDbPath(gitCommonDir, dshHome);
    assert.equal(storePay.dbPath, expectedDb.dbPath);
    assert.equal(storeRisk.dbPath, expectedDb.dbPath);
    assert.equal(existsSync(join(mainRepo, '.dsh')), false);
    assert.equal(existsSync(join(wtPayments, '.dsh')), false);
    assert.equal(existsSync(join(wtRisk, '.dsh')), false);

    const activePayRun = storePay.getActiveRun(wtPayments);
    const activeRiskRun = storeRisk.getActiveRun(wtRisk);
    assert.ok(activePayRun && activeRiskRun);
    const payRunId = activePayRun.runId;
    const riskRunId = activeRiskRun.runId;
    assert.notEqual(payRunId, riskRunId);
    assert.equal(activePayRun.tier, 3);
    assert.equal(activeRiskRun.tier, 2);

    let falseTamperCount = 0;
    const assertBothSentinelsClean = (phaseLabel) => {
      for (const [name, st] of [
        ['wt-payments', storePay],
        ['wt-risk', storeRisk],
      ]) {
        const chk = st.assertIntegritySentinel();
        if (!chk.ok) {
          falseTamperCount += 1;
          exposedBugs.push(`[BUG-FALSE-TAMPER] ${name} (${phaseLabel}): ${chk.detail}`);
        }
        assert.equal(chk.ok, true, `False CONTROL_PLANE_TAMPERED on ${name} (${phaseLabel}): ${chk.detail}`);
      }
    };
    assertBothSentinelsClean('dual-boot');

    // 2d. Lock plans on BOTH sparse worktrees (wt-payments T3 preflight+clarify+lock_plan, wt-risk T2 lock_plan)
    hostPay.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, unpackedHostModPay.PREFLIGHT_WORKFLOW_SCRIPT);
      hostPay.emit('session/event', { type: 'tool/executed', agentId: 'pre-pay-1', toolName: 'read', payload: { callId: 'pp-1' } });
      hostPay.emit('session/event', { type: 'tool/executed', agentId: 'pre-pay-2', toolName: 'grep', payload: { callId: 'pp-2' } });
      hostPay.emit('session/event', { type: 'tool/executed', agentId: 'pre-pay-3', toolName: 'glob', payload: { callId: 'pp-3' } });
      return {
        id: 'wf-preflight-wt-payments',
        agentsStarted: 3,
        result: Promise.resolve({
          codebaseSummary: 'Sparse linked worktree wt-payments (600 files materialized from 4,000-file enterprise monorepo)',
          blockingQuestions: [{ id: 'Q1', question: 'Confirm parallel slot fee router, Rung-5 >= clearing limit, and Go settlement netting?' }],
          autoResolvedDecisions: [
            { topic: 'Sparse cone isolation', decision: 'Operate strictly inside domains/payments cone', evidence: 'AGENTS.md:1' },
          ],
        }),
      };
    });
    const preflightPay = parseJson(await hostPay.callTool('berry_plan', { action: 'preflight' }, payCtx));
    assert.equal(preflightPay.ok, true, `preflight failed: ${JSON.stringify(preflightPay)}`);
    hostPay.emit('session/event', {
      type: 'ask_user/resolved',
      sessionId: sessionPay,
      payload: { answers: [{ id: 'Q1', answer: 'Deliver parallel fee router, 100% V8 Rung-5 mutator clearing limit, and Go settlement netting' }] },
    });
    assert.equal(
      parseJson(
        await hostPay.callTool(
          'berry_plan',
          {
            action: 'record_clarification',
            items: [{ reqId: 'CLAR-PAY', statement: 'Enforce sparse cone isolation, 100% V8 Rung-5 mutator kill, and Go go test -json' }],
          },
          payCtx,
        ),
      ).ok,
      true,
    );

    const [lockPay, lockRisk] = await Promise.all([
      hostPay.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-PAY-FEE', kind: 'REQ', statement: 'Integrate fee-router v2 via dsh-berrycode-parallel slot' },
            { reqId: 'REQ-PAY-LIMIT', kind: 'REQ', statement: 'Pin >= clearing threshold under chained Rung-5 mutator with 100% V8 coverage' },
            { reqId: 'REQ-PAY-GO', kind: 'REQ', statement: 'Implement Go ISO-20022 NetSettlement verified by built-in go test -json ./...' },
          ],
          units: [
            {
              unitId: 'u-pay-fee',
              kind: 'task',
              seq: 1,
              wave: 0,
              title: 'Integrate routeClearingFee v2 via parallel slot',
              reqIds: ['CLAR-PAY', 'REQ-PAY-FEE'],
              allowedWriteGlobs: ['domains/payments/clearing-ts/src/fee-router.mjs'],
            },
            {
              unitId: 'u-pay-clearing',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Verify meetsClearingThreshold boundary under Rung-5 mutator',
              reqIds: ['REQ-PAY-LIMIT'],
              allowedWriteGlobs: ['domains/payments/clearing-ts/src/clearing-limit.mjs'],
            },
            {
              unitId: 'u-pay-settlement-go',
              kind: 'task',
              seq: 3,
              wave: 2,
              title: 'Implement Go NetSettlement in domains/payments/settlement-go/ledger/settlement.go',
              reqIds: ['REQ-PAY-GO'],
              allowedWriteGlobs: ['domains/payments/settlement-go/ledger/settlement.go'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-pay-fee',
              reqIds: ['CLAR-PAY', 'REQ-PAY-FEE'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'domains/payments/clearing-ts/tests/fee-router.test.mjs'],
              lockedTestPaths: ['domains/payments/clearing-ts/tests/fee-router.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-pay-clearing',
              reqIds: ['REQ-PAY-LIMIT'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'domains/payments/clearing-ts/tests/clearing-limit.test.mjs'],
              lockedTestPaths: ['domains/payments/clearing-ts/tests/clearing-limit.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-pay-go',
              reqIds: ['REQ-PAY-GO'],
              kind: 'unit',
              cwd: 'domains/payments/settlement-go',
              argv: ['go', 'test', '-json', './...'],
              lockedTestPaths: ['domains/payments/settlement-go/ledger/settlement_test.go'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        payCtx,
      ),
      hostRisk.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-RISK-EXP', kind: 'REQ', statement: 'Integrate exposure-guard v2 via dsh-berrycode-parallel slot with 100% V8 + mutator' },
            { reqId: 'REQ-RISK-PY', kind: 'REQ', statement: 'Implement Python Basel III compute_risk_tier verified by built-in unittest' },
          ],
          units: [
            {
              unitId: 'u-risk-exposure',
              kind: 'task',
              seq: 1,
              wave: 0,
              title: 'Integrate evaluateExposureGuard v2 via parallel slot',
              reqIds: ['REQ-RISK-EXP'],
              allowedWriteGlobs: ['domains/risk/policy-ts/src/exposure-guard.mjs'],
            },
            {
              unitId: 'u-risk-scoring-py',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Implement Python Basel III scoring in domains/risk/scoring-py/scoring.py',
              reqIds: ['REQ-RISK-PY'],
              allowedWriteGlobs: ['domains/risk/scoring-py/scoring.py'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-risk-exposure',
              reqIds: ['REQ-RISK-EXP'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'domains/risk/policy-ts/tests/exposure-guard.test.mjs'],
              lockedTestPaths: ['domains/risk/policy-ts/tests/exposure-guard.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-risk-py',
              reqIds: ['REQ-RISK-PY'],
              kind: 'unit',
              cwd: 'domains/risk/scoring-py',
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              lockedTestPaths: ['domains/risk/scoring-py/tests/test_scoring.py'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        riskCtx,
      ),
    ]);
    assert.equal(parseJson(lockPay).ok, true, `wt-payments lock_plan failed: ${lockPay.content}`);
    assert.equal(parseJson(lockRisk).ok, true, `wt-risk lock_plan failed: ${lockRisk.content}`);

    // Verify unpacked CLI `status` sees BOTH concurrent active runs independently across sparse worktrees!
    const cliActivePayStatus = runUnpackedCli(unpackedCliBin, ['status'], wtPayments, dshHome);
    const cliActiveRiskStatus = runUnpackedCli(unpackedCliBin, ['status'], wtRisk, dshHome);
    assert.equal(cliActivePayStatus.status, 0, cliActivePayStatus.stderr);
    assert.equal(cliActiveRiskStatus.status, 0, cliActiveRiskStatus.stderr);
    assert.ok(
      cliActivePayStatus.stdout.includes(`run=${payRunId}`) && cliActivePayStatus.stdout.includes('state=EXECUTING'),
      cliActivePayStatus.stdout,
    );
    assert.ok(
      cliActiveRiskStatus.stdout.includes(`run=${riskRunId}`) && cliActiveRiskStatus.stdout.includes('state=EXECUTING'),
      cliActiveRiskStatus.stdout,
    );

    // Verify Cockpit HTTP telemetry + Browser Dock concurrently across BOTH sparse worktrees!
    const payHttp = hostPay.routes.get('/api/berrycode.v1/status')({
      method: 'GET',
      path: '/api/berrycode.v1/status',
      query: { sessionId: sessionPay },
    });
    const riskHttp = hostRisk.routes.get('/api/berrycode.v1/status')({
      method: 'GET',
      path: '/api/berrycode.v1/status',
      query: { sessionId: sessionRisk },
    });
    assert.equal(payHttp.status, 200);
    assert.equal(riskHttp.status, 200);
    const payHttpBody = JSON.parse(payHttp.body);
    const riskHttpBody = JSON.parse(riskHttp.body);
    assert.equal(payHttpBody.readOnly, true);
    assert.equal(riskHttpBody.readOnly, true);
    assert.equal(payHttpBody.summary.runId, payRunId);
    assert.equal(riskHttpBody.summary.runId, riskRunId);
    assert.equal(payHttpBody.summary.state, 'EXECUTING');
    assert.equal(riskHttpBody.summary.state, 'EXECUTING');
    assert.equal(hostPay.routes.get('/api/berrycode.v1/status')({ method: 'POST', path: '/api/berrycode.v1/status', query: { sessionId: sessionPay } }).status, 405);
    assert.equal(hostRisk.routes.get('/api/berrycode.v1/status')({ method: 'GET', path: '/api/berrycode.v1/status', query: {} }).status, 400);
    assert.deepEqual([...cockpitAccessedKeys], ['getActiveRunSummary']);

    const payDock = hostPay.renderBrowserDock(sessionPay);
    const riskDock = hostRisk.renderBrowserDock(sessionRisk);
    assert.ok(payDock && riskDock);

    // 2e. Record DISTINCT per-worktree debt notes & prove 0 cross-worktree debt leakage in shared state.db!
    const payDebtId = 'debt-pay-iso-cutover';
    const riskDebtId = 'debt-risk-basel-floor';
    storePay.upsertLedgerNote(wtPayments, {
      noteId: payDebtId,
      kind: 'debt',
      scopePath: 'domains/payments/clearing-ts/src/fee-router.mjs',
      title: 'DEBT: Retire legacy SEPA fee table after Q4 ISO-20022 cutover',
      summary: 'Temporary corridor fallback for wt-payments sparse worktree',
      ceiling: 'max 1 temporary corridor branch',
      dueAt: null,
      maxFileLoc: null,
      upgradePlan: 'Switch exclusively to dynamic corridor tariff table',
      status: 'active',
    });
    storeRisk.upsertLedgerNote(wtRisk, {
      noteId: riskDebtId,
      kind: 'debt',
      scopePath: 'domains/risk/policy-ts/src/exposure-guard.mjs',
      title: 'DEBT: Calibrate Basel III output floor for wt-risk',
      summary: 'Static utilization ceiling pending IRB recalibration in wt-risk',
      ceiling: 'max 1 static floor threshold',
      dueAt: null,
      maxFileLoc: null,
      upgradePlan: 'Replace static cap with model-driven IRB floor',
      status: 'active',
    });

    assert.deepEqual(storePay.listLedgerNotes(wtPayments, 'debt').map((n) => n.noteId), [payDebtId]);
    assert.deepEqual(storeRisk.listLedgerNotes(wtRisk, 'debt').map((n) => n.noteId), [riskDebtId]);
    assert.deepEqual(storePay.searchLedgerNotes('DEBT', undefined, 2048, wtPayments).map((n) => n.noteId), [payDebtId]);
    assert.deepEqual(storeRisk.searchLedgerNotes('DEBT', undefined, 2048, wtRisk).map((n) => n.noteId), [riskDebtId]);
    assert.deepEqual(storePay.listLedgerNotes(mainRepo, 'debt'), []);

    // 2f. Concurrent `dsh-berrycode-parallel` isolated slots across BOTH sparse linked worktrees!
    assert.equal(parseJson(await hostPay.callTool('berry_step', { action: 'claim_unit', unitId: 'u-pay-fee' }, payCtx)).ok, true);
    assert.equal(parseJson(await hostRisk.callTool('berry_step', { action: 'claim_unit', unitId: 'u-risk-exposure' }, riskCtx)).ok, true);

    const slotPortPay = svcPay.getWorkspaceSlot();
    const slotPortRisk = svcRisk.getWorkspaceSlot();
    const [slotPay, slotRisk] = await Promise.all([
      slotPortPay.acquireSlot(payRunId, 'u-pay-fee'),
      slotPortRisk.acquireSlot(riskRunId, 'u-risk-exposure'),
    ]);
    // Verify each parallel slot preserves its parent sparse worktree cone!
    assert.equal(existsSync(join(slotPay.slotPath, 'domains/payments/clearing-ts/src/fee-router.mjs')), true);
    assert.equal(existsSync(join(slotPay.slotPath, 'domains/risk')), false);
    assert.equal(existsSync(join(slotPay.slotPath, 'domains/legacy')), false);
    assert.equal(existsSync(join(slotRisk.slotPath, 'domains/risk/policy-ts/src/exposure-guard.mjs')), true);
    assert.equal(existsSync(join(slotRisk.slotPath, 'domains/payments')), false);
    assert.equal(existsSync(join(slotRisk.slotPath, 'domains/legacy')), false);

    writeFileSync(join(slotPay.slotPath, 'domains/payments/clearing-ts/src/fee-router.mjs'), PAY_FEE_ROUTER_V2, 'utf8');
    writeFileSync(join(slotRisk.slotPath, 'domains/risk/policy-ts/src/exposure-guard.mjs'), RISK_EXPOSURE_GUARD_V2, 'utf8');

    // Reject failing verify callback on slotPay before integrating
    assert.deepEqual(await slotPortPay.integrateSlot(slotPay.slotPath, async () => false), { ok: false });
    assert.ok(readFileSync(join(wtPayments, 'domains/payments/clearing-ts/src/fee-router.mjs'), 'utf8').includes('version: 1'));

    // Integrate BOTH slots concurrently (verified inside each slot worktree -> commits to distinct branches!)
    const [integPay, integRisk] = await Promise.all([
      slotPortPay.integrateSlot(slotPay.slotPath, async (cwd) => {
        execFileSync(process.execPath, ['--test', 'domains/payments/clearing-ts/tests/fee-router.test.mjs'], { cwd, stdio: 'pipe' });
        return true;
      }),
      slotPortRisk.integrateSlot(slotRisk.slotPath, async (cwd) => {
        execFileSync(process.execPath, ['--test', 'domains/risk/policy-ts/tests/exposure-guard.test.mjs'], { cwd, stdio: 'pipe' });
        return true;
      }),
    ]);
    assert.equal(integPay.ok, true, 'slotPortPay.integrateSlot failed');
    assert.equal(integRisk.ok, true, 'slotPortRisk.integrateSlot failed');
    assert.match(integPay.commitSha, /^[0-9a-f]{40}$/);
    assert.match(integRisk.commitSha, /^[0-9a-f]{40}$/);
    await Promise.all([slotPay.release(), slotRisk.release()]);
    assert.equal(existsSync(slotPay.slotPath), false);
    assert.equal(existsSync(slotRisk.slotPath), false);

    // Submit BOTH parallel-integrated units concurrently (`orc-risk-exposure` also runs chained Rung-5 mutator + 100% V8!)
    const [subPayFeeRes, subRiskExpRes] = await Promise.all([
      hostPay.callTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-pay-fee',
          changedPaths: ['domains/payments/clearing-ts/src/fee-router.mjs'],
          commitSha: integPay.commitSha,
        },
        payCtx,
      ),
      hostRisk.callTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-risk-exposure',
          changedPaths: ['domains/risk/policy-ts/src/exposure-guard.mjs'],
          commitSha: integRisk.commitSha,
          enforceCoverage: true,
          minCoverage: 1.0,
        },
        riskCtx,
      ),
    ]);
    const subPayFee = parseJson(subPayFeeRes);
    const subRiskExp = parseJson(subRiskExpRes);
    assert.equal(subPayFee.ok, true, `u-pay-fee submit failed: ${JSON.stringify(subPayFee)}`);
    assert.equal(subRiskExp.ok, true, `u-risk-exposure submit failed: ${JSON.stringify(subRiskExp)}`);
    assert.equal(subRiskExp.receipts[0].v8DiffCoverage, 1);
    assert.ok(subRiskExp.receipts[0].summary.includes('Rung 5 fast_30s mutator: killed'), subRiskExp.receipts[0].summary);
    assertBothSentinelsClean('post-parallel-concurrent');

    // 2g. Chained Rung-5 `dsh-berrycode-mutator` (`100%` V8) in `wt-payments`: weak test CAUGHT -> human `/berry amend` -> pinned boundary PASS!
    assert.equal(parseJson(await hostPay.callTool('berry_step', { action: 'claim_unit', unitId: 'u-pay-clearing' }, payCtx)).ok, true);
    const weakClearingSubmit = parseJson(
      await hostPay.callTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-pay-clearing',
          changedPaths: ['domains/payments/clearing-ts/src/clearing-limit.mjs'],
          checkFlaky: true,
        },
        payCtx,
      ),
    );
    assert.equal(weakClearingSubmit.ok, false);
    assert.equal(weakClearingSubmit.code, 'ORACLE_FAILED');
    assert.equal(weakClearingSubmit.receipts.length, 1, 'Chained mutator catch must NOT trigger spurious flaky probes');
    assert.equal(weakClearingSubmit.receipts[0].v8DiffCoverage, 1);
    assert.ok(
      weakClearingSubmit.receipts[0].summary.includes('domains/payments/clearing-ts/src/clearing-limit.mjs:2(>= -> >)'),
      weakClearingSubmit.receipts[0].summary,
    );
    assert.equal(readFileSync(join(wtPayments, 'domains/payments/clearing-ts/src/clearing-limit.mjs'), 'utf8'), PAY_CLEARING_LIMIT_SRC);

    // Human `/berry amend` -> `berry_plan(amend)` -> strengthen test -> `berry_plan(lock_plan)` -> re-submit PASS (`100%` V8)!
    hostPay.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, unpackedHostModPay.ASSESSMENT_WORKFLOW_SCRIPT);
      return {
        id: 'wf-a3-pin-clearing-limit',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'CONTINUE',
          requirementAudit: [
            { reqId: 'REQ-PAY-LIMIT', status: 'IN_PROGRESS', evidenceRef: 'domains/payments/clearing-ts/src/clearing-limit.mjs:2', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    assert.ok(
      (await hostPay.runCommand('berry', 'amend "Pin exact >= clearing threshold boundary in clearing-limit.test.mjs"', payCtx)).includes(
        'Human amend token issued',
      ),
    );
    assert.equal(
      parseJson(
        await hostPay.callTool(
          'berry_plan',
          {
            action: 'amend',
            newObjective: 'Deliver sparse wt-payments with pinned >= clearing threshold boundary and Go settlement netting',
            impactedUnitIds: [],
          },
          payCtx,
        ),
      ).ok,
      true,
    );
    writeFileSync(join(wtPayments, 'domains/payments/clearing-ts/tests/clearing-limit.test.mjs'), PAY_CLEARING_LIMIT_STRONG_TEST, 'utf8');
    assert.equal(
      parseJson(
        await hostPay.callTool(
          'berry_plan',
          {
            action: 'lock_plan',
            oracles: [
              {
                oracleId: 'orc-pay-clearing',
                reqIds: ['REQ-PAY-LIMIT'],
                kind: 'unit',
                argv: [process.execPath, '--test', 'domains/payments/clearing-ts/tests/clearing-limit.test.mjs'],
                lockedTestPaths: ['domains/payments/clearing-ts/tests/clearing-limit.test.mjs'],
                timeoutTier: 'fast_30s',
              },
            ],
          },
          payCtx,
        ),
      ).ok,
      true,
    );
    assert.equal(parseJson(await hostPay.callTool('berry_step', { action: 'claim_unit', unitId: 'u-pay-clearing' }, payCtx)).ok, true);
    const strongClearingSubmit = parseJson(
      await hostPay.callTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-pay-clearing',
          changedPaths: ['domains/payments/clearing-ts/src/clearing-limit.mjs'],
          enforceCoverage: true,
          minCoverage: 1.0,
        },
        payCtx,
      ),
    );
    assert.equal(strongClearingSubmit.ok, true, `Strong clearing-limit submit failed: ${JSON.stringify(strongClearingSubmit)}`);
    assert.equal(strongClearingSubmit.receipts[0].v8DiffCoverage, 1);
    assert.ok(
      strongClearingSubmit.receipts[0].summary.includes('Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)'),
      strongClearingSubmit.receipts[0].summary,
    );
    assert.equal(Number(queryOracleRow(expectedDb.dbPath, payRunId, 'orc-pay-clearing')?.v8_diff_coverage), 1);
    assertBothSentinelsClean('post-mutator');

    console.log(
      `Release unpack : ${hostTgzName} + ${cliTgzName} (${releaseTag}) | SHA256=OK | node_modules=0 | symlinks=0 | runtimeDeps=0`,
    );
    console.log(
      `Shared state.db: repoHash=${expectedDb.repoHash.slice(0, 12)} | dualSparseIdentical=true | falseTamperCount=${falseTamperCount} | debtIsolated=true (${payDebtId} vs ${riskDebtId})`,
    );
    console.log(
      `All 4 plugins  : dsh-berrycode(${releaseTag} .tgz) + cockpit(GET=200/POST=405/400, proxy=[getActiveRunSummary]) + parallel(dual sparse slots integrated: pay=${integPay.commitSha.slice(0, 8)}, risk=${integRisk.commitSha.slice(0, 8)}) + mutator`,
    );
    console.log(
      `Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | ${strongClearingSubmit.receipts[0].summary}`,
    );

    // ========================================================================
    // Stage 3 — Real Go (`go test -json`) in `wt-payments` + Real Python (`unittest`) in `wt-risk` + Real TS (`node --test`) -> Dual P1–P4 Closeouts
    // ========================================================================
    stage(
      3,
      'Real Go (go test -json) in wt-payments + Real Python (unittest) in wt-risk + Real TS (node --test) -> Dual P1-P4 Closeouts',
    );

    // 3a. Claim both polyglot units concurrently and prove RED receipts first!
    assert.equal(parseJson(await hostPay.callTool('berry_step', { action: 'claim_unit', unitId: 'u-pay-settlement-go' }, payCtx)).ok, true);
    assert.equal(parseJson(await hostRisk.callTool('berry_step', { action: 'claim_unit', unitId: 'u-risk-scoring-py' }, riskCtx)).ok, true);

    const [goRedRes, pyRedRes] = await Promise.all([
      hostPay.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-pay-settlement-go', changedPaths: ['domains/payments/settlement-go/ledger/settlement.go'] },
        payCtx,
      ),
      hostRisk.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-risk-scoring-py', changedPaths: ['domains/risk/scoring-py/scoring.py'] },
        riskCtx,
      ),
    ]);
    const goRed = parseJson(goRedRes);
    const pyRed = parseJson(pyRedRes);
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub settlement.go: ${JSON.stringify(goRed)}`);
    assert.equal(pyRed.ok, false, `Expected RED python3 -m unittest on stub scoring.py: ${JSON.stringify(pyRed)}`);
    assert.ok(goRed.receipts[0].failedCount >= 1, `Expected Go failedCount >= 1, got ${JSON.stringify(goRed.receipts[0])}`);
    assert.ok(pyRed.receipts[0].failedCount >= 1, `Expected Python failedCount >= 1, got ${JSON.stringify(pyRed.receipts[0])}`);

    // 3b. Implement real Go + real Python via host write tools (passing pre/post firewall guards!) -> GREEN!
    assert.equal(
      (await hostPay.writeFileViaTool(wtPayments, 'domains/payments/settlement-go/ledger/settlement.go', GO_SETTLEMENT_IMPL, payCtx)).isError,
      false,
    );
    assert.equal(
      (await hostRisk.writeFileViaTool(wtRisk, 'domains/risk/scoring-py/scoring.py', PY_SCORING_IMPL, riskCtx)).isError,
      false,
    );

    const [goGreenRes, pyGreenRes] = await Promise.all([
      hostPay.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-pay-settlement-go', changedPaths: ['domains/payments/settlement-go/ledger/settlement.go'] },
        payCtx,
      ),
      hostRisk.callTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-risk-scoring-py', changedPaths: ['domains/risk/scoring-py/scoring.py'] },
        riskCtx,
      ),
    ]);
    const goGreen = parseJson(goGreenRes);
    const pyGreen = parseJson(pyGreenRes);
    assert.equal(goGreen.ok, true, `Expected GREEN go test -json: ${JSON.stringify(goGreen)}`);
    assert.equal(pyGreen.ok, true, `Expected GREEN python3 -m unittest: ${JSON.stringify(pyGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 3, `Expected 3 passed Go tests, got ${JSON.stringify(goGreen.receipts[0])}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3, `Expected 3 passed Python tests, got ${JSON.stringify(pyGreen.receipts[0])}`);
    assert.equal(goGreen.state, 'VERIFYING');
    assert.equal(pyGreen.state, 'VERIFYING');

    // Confirm branch/worktree isolation: mainRepo still has original stubs & zero __pycache__ in wt-risk!
    assert.ok(readFileSync(join(mainRepo, 'domains/payments/settlement-go/ledger/settlement.go'), 'utf8').includes('return -1, nil'));
    assert.ok(readFileSync(join(mainRepo, 'domains/risk/scoring-py/scoring.py'), 'utf8').includes('UNIMPLEMENTED'));
    const riskPycaches = listMatchingFiles(wtRisk, (name, isDir) => isDir && name === '__pycache__');
    assert.deepEqual(riskPycaches, [], `Expected 0 __pycache__ in wt-risk, got ${riskPycaches.join(', ')}`);

    // 3c. Dual P1–P4 Closeouts (wt-payments T3 host-direct assessment + close; wt-risk T2 assess + close)!
    hostPay.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, unpackedHostModPay.ASSESSMENT_WORKFLOW_SCRIPT);
      hostPay.emit('session/event', { type: 'tool/executed', agentId: 'close-pay-1', toolName: 'read', payload: { callId: 'cp-1' } });
      hostPay.emit('session/event', { type: 'tool/executed', agentId: 'close-pay-2', toolName: 'grep', payload: { callId: 'cp-2' } });
      return {
        id: 'wf-closeout-wt-payments-p4',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'CLAR-PAY', status: 'VERIFIED_100', evidenceRef: 'domains/payments/clearing-ts/src/clearing-limit.mjs:1', gap: '' },
            { reqId: 'REQ-PAY-FEE', status: 'VERIFIED_100', evidenceRef: 'domains/payments/clearing-ts/src/fee-router.mjs:1', gap: '' },
            { reqId: 'REQ-PAY-LIMIT', status: 'VERIFIED_100', evidenceRef: 'domains/payments/clearing-ts/src/clearing-limit.mjs:2', gap: '' },
            { reqId: 'REQ-PAY-GO', status: 'VERIFIED_100', evidenceRef: 'domains/payments/settlement-go/ledger/settlement.go:10', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    hostRisk.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, unpackedHostModRisk.ASSESSMENT_WORKFLOW_SCRIPT);
      hostRisk.emit('session/event', { type: 'tool/executed', agentId: 'close-risk-1', toolName: 'read', payload: { callId: 'cr-1' } });
      hostRisk.emit('session/event', { type: 'tool/executed', agentId: 'close-risk-2', toolName: 'grep', payload: { callId: 'cr-2' } });
      return {
        id: 'wf-closeout-wt-risk-p4',
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: [
            { reqId: 'REQ-RISK-EXP', status: 'VERIFIED_100', evidenceRef: 'domains/risk/policy-ts/src/exposure-guard.mjs:1', gap: '' },
            { reqId: 'REQ-RISK-PY', status: 'VERIFIED_100', evidenceRef: 'domains/risk/scoring-py/scoring.py:1', gap: '' },
          ],
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });

    const [assessPayRes, assessRiskRes] = await Promise.all([
      hostPay.callTool('berry_step', { action: 'assess', checkpoint: 'final_closeout' }, payCtx),
      hostRisk.callTool('berry_step', { action: 'assess', checkpoint: 'final_closeout' }, riskCtx),
    ]);
    const assessPay = parseJson(assessPayRes);
    const assessRisk = parseJson(assessRiskRes);
    assert.equal(assessPay.ok, true, `wt-payments assess failed: ${assessPayRes.content}`);
    assert.equal(assessRisk.ok, true, `wt-risk assess failed: ${assessRiskRes.content}`);
    assert.equal(assessPay.verdict, 'READY_FOR_100PCT_CLOSEOUT', `Unexpected wt-payments assess verdict: ${assessPayRes.content}`);
    assert.equal(assessRisk.verdict, 'READY_FOR_100PCT_CLOSEOUT', `Unexpected wt-risk assess verdict: ${assessRiskRes.content}`);

    const [closePayRes, closeRiskRes] = await Promise.all([
      hostPay.callTool(
        'berry_step',
        {
          action: 'close',
          finalSummary: 'wt-payments sparse worktree closed P1-P4 with parallel TS fee router, 100% V8 Rung-5 mutator, and Go go test -json.',
        },
        payCtx,
      ),
      hostRisk.callTool(
        'berry_step',
        {
          action: 'close',
          finalSummary: 'wt-risk sparse worktree closed P1-P4 with parallel 100% V8 TS exposure guard and Python unittest Basel III scoring.',
        },
        riskCtx,
      ),
    ]);
    const closePay = parseJson(closePayRes);
    const closeRisk = parseJson(closeRiskRes);
    assert.equal(closePay.ok, true, `wt-payments close failed: ${JSON.stringify(closePay)}`);
    assert.equal(closeRisk.ok, true, `wt-risk close failed: ${JSON.stringify(closeRisk)}`);
    assert.equal(closePay.state, 'IDLE');
    assert.equal(closePay.outcome, 'completed');
    assert.equal(closeRisk.state, 'IDLE');
    assert.equal(closeRisk.outcome, 'completed');
    assertBothSentinelsClean('dual-closeout');

    // Verify SHA-256 event hash chains & SQLite integrity
    const payEvents = storePay.listEvents(payRunId);
    const riskEvents = storeRisk.listEvents(riskRunId);
    const payChain = coreMod.verifyEventHashChain(payEvents);
    const riskChain = coreMod.verifyEventHashChain(riskEvents);
    assert.equal(payChain.ok, true, `wt-payments event chain broken: ${JSON.stringify(payChain)}`);
    assert.equal(riskChain.ok, true, `wt-risk event chain broken: ${JSON.stringify(riskChain)}`);
    assert.equal(checkSqliteIntegrity(expectedDb.dbPath), 'ok');

    console.log(
      `wt-payments Go : built-in runOracleInPlace (cwd=domains/payments/settlement-go) | go test -json ./... | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount})`,
    );
    console.log(
      `wt-risk Python : built-in runOracleInPlace (cwd=domains/risk/scoring-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}) | __pycache__=0`,
    );
    console.log(
      `Dual TS V8     : wt-payments(orc-pay-fee PASS, orc-pay-clearing V8=100%+Rung5) | wt-risk(orc-risk-exposure V8=100%+Rung5)`,
    );
    console.log(
      `Dual closeouts : wt-payments=T3(3/3 units, 3/3 oracles, IDLE/completed, chain=${payEvents.length}/VALID) + wt-risk=T2(2/2 units, 2/2 oracles, IDLE/completed, chain=${riskEvents.length}/VALID) | PRAGMA integrity_check=ok`,
    );

    // ========================================================================
    // Stage 4 — Unpacked CLI `check` / `status` / `debt` / `export --json --curia` Across Both Sparse Worktrees + Clean Pruning + `check-docs.mjs --strict` (`0` warnings)
    // ========================================================================
    stage(
      4,
      'Unpacked CLI check / status / debt / export --json --curia Across Both Sparse Worktrees + Clean Pruning + check-docs.mjs --strict (0 warnings)',
    );

    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    const sparseTargets = [
      {
        name: 'wt-payments',
        root: wtPayments,
        nestedCwd: join(wtPayments, 'domains/payments/clearing-ts/src'),
        runId: payRunId,
        ownDebt: payDebtId,
        foreignDebt: riskDebtId,
        expectedUnits: 3,
      },
      {
        name: 'wt-risk',
        root: wtRisk,
        nestedCwd: join(wtRisk, 'domains/risk/policy-ts/src'),
        runId: riskRunId,
        ownDebt: riskDebtId,
        foreignDebt: payDebtId,
        expectedUnits: 2,
      },
    ];

    const curiaSummaries = [];
    for (const target of sparseTargets) {
      // 4a. Unpacked CLI `check` (with node:sqlite forbidden!) from nested subdir inside sparse worktree
      const cliCheck = runUnpackedCli(unpackedCliBin, ['check'], target.nestedCwd, dshHome, ['--import', forbidSqliteHook]);
      assert.equal(cliCheck.status, 0, `${target.name} unpacked CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
      assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
      assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);

      // 4b. Unpacked CLI `status`
      const cliStatus = runUnpackedCli(unpackedCliBin, ['status'], target.nestedCwd, dshHome);
      assert.equal(cliStatus.status, 0, `${target.name} unpacked CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
      assert.ok(cliStatus.stdout.includes('IDLE') && cliStatus.stdout.includes('sentinel=PINNED@open'), cliStatus.stdout);

      // 4c. Unpacked CLI `debt` (strict per-worktree isolation: 0 cross-worktree leaks!)
      const cliDebt = runUnpackedCli(unpackedCliBin, ['debt'], target.nestedCwd, dshHome);
      assert.equal(cliDebt.status, 0, `${target.name} unpacked CLI debt failed:\n${cliDebt.stdout}\n${cliDebt.stderr}`);
      assert.ok(cliDebt.stdout.includes(target.ownDebt), `${target.name} debt missing ${target.ownDebt}:\n${cliDebt.stdout}`);
      assert.equal(cliDebt.stdout.includes(target.foreignDebt), false, `${target.name} debt leaked ${target.foreignDebt}:\n${cliDebt.stdout}`);

      // 4d. Unpacked CLI `export --json --curia`
      const cliExport = runUnpackedCli(unpackedCliBin, ['export', '--json', '--curia'], target.nestedCwd, dshHome);
      assert.equal(cliExport.status, 0, `${target.name} unpacked CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
      const exportMeta = JSON.parse(cliExport.stdout);
      assert.equal(exportMeta.eventChainValid, true);
      assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath));
      assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
      assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));
      assert.ok(exportMeta.curiaReportPath.startsWith(join(target.root, '.agents')));

      const exportedData = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
      assert.equal(exportedData.run.runId, target.runId);
      assert.equal(exportedData.eventChain.valid, true);
      assert.equal(exportedData.units.length, target.expectedUnits);
      assert.deepEqual(exportedData.ledgerNotes.filter((n) => n.kind === 'debt').map((n) => n.noteId), [target.ownDebt]);

      // 4e. Run REAL `check-docs.mjs --strict` (0 warnings!) on the sparse worktree's exported Curia tree
      const checkDocs = spawnSync(process.execPath, [join(mainRepo, '.agents/tools/check-docs.mjs'), '--strict'], {
        cwd: target.root,
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(checkDocs.status, 0, `${target.name} check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
      assert.ok(checkDocs.stdout.includes('告警 0 条'), `${target.name} unexpected check-docs output:\n${checkDocs.stdout}`);
      assert.equal(checkDocs.stderr.trim(), '');
      curiaSummaries.push(`${target.name}=0warn`);

      // Zero .dsh or .sqlite pollution inside sparse worktrees
      assert.equal(existsSync(join(target.root, '.dsh')), false);
      assert.deepEqual(listMatchingFiles(target.root, (name) => /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name)), []);
    }

    // Also run `check-docs.mjs --strict` on `mainRepo` (full checkout with .agents/ + docs/)!
    const mainCheckDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: mainRepo,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(mainCheckDocs.status, 0, `main-repo check-docs.mjs --strict failed:\n${mainCheckDocs.stdout}\n${mainCheckDocs.stderr}`);
    assert.ok(mainCheckDocs.stdout.includes('告警 0 条'), mainCheckDocs.stdout);
    assert.equal(mainCheckDocs.stderr.trim(), '');
    curiaSummaries.unshift('main-repo=0warn');

    // 4f. Clean teardown of all 4 plugins + sparse linked worktrees + `git worktree prune` + final purity audit
    const runDisposer = (item) => {
      if (typeof item === 'function') item();
      else if (item && typeof item.dispose === 'function') item.dispose();
    };
    while (extDisposers.length > 0) runDisposer(extDisposers.pop());
    hostPay.dispose();
    hostRisk.dispose();
    hostPay = null;
    hostRisk = null;

    gitSync(mainRepo, ['worktree', 'remove', '--force', wtPayments]);
    gitSync(mainRepo, ['worktree', 'remove', '--force', wtRisk]);
    gitSync(mainRepo, ['worktree', 'prune']);

    const remainingWorktrees = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '));
    assert.equal(remainingWorktrees.length, 1, `Expected 1 remaining worktree after pruning, got ${remainingWorktrees.length}`);
    assert.equal(existsSync(wtPayments), false);
    assert.equal(existsSync(wtRisk), false);
    const worktreesMetaDir = join(mainRepo, '.git', 'worktrees');
    const leftoverMeta = existsSync(worktreesMetaDir) ? readdirSync(worktreesMetaDir) : [];
    assert.deepEqual(leftoverMeta, [], `Expected 0 leftover .git/worktrees entries, got ${leftoverMeta.join(', ')}`);

    // Verify mainRepo HEAD, origin.git, and both 160000 submodules remain 100% intact & clean!
    assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), mainHeadSha);
    assert.equal(gitSync(originRepo, ['rev-parse', 'refs/heads/main']), mainHeadSha);
    const finalSubs = gitSync(mainRepo, ['ls-tree', '-r', 'HEAD'])
      .split(/\r?\n/)
      .filter((l) => l.startsWith('160000 commit '));
    assert.ok(finalSubs.includes(`160000 commit ${isoHeadSha}\tvendor/iso20022-spec`));
    assert.ok(finalSubs.includes(`160000 commit ${baselHeadSha}\tvendor/basel-rules`));
    assert.deepEqual(await enginesMod.listDirtyPaths(mainRepo), []);
    assert.deepEqual(listMatchingFiles(mainRepo, (name) => /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name)), []);

    console.log(
      `Unpacked CLI   : check(exit=0, zero node:sqlite, PASS) | status(IDLE/completed) | debt(0 cross-leaks) | export(--json --curia VALID) across both sparse worktrees`,
    );
    console.log(`Curia strict   : exit=0 | ${curiaSummaries.join(', ')} | 告警 0 条`);
    console.log(
      `Purity audit   : worktreePruned=true (remaining=1, .git/worktrees=0) | mainHEAD=UNTOUCHED | originHEAD=UNTOUCHED | 2x160000=INTACT | sqliteInRepo=0 | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) {
      console.log(`Exposed bug    : ${bug}`);
    }

    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | 4000 files (600 pay + 600 risk + 2800 legacy) + 2x 160000 submodules + 2 sparse linked worktrees | O(dirty)=${medianDirtyMs.toFixed(1)}ms | unpacked v${version} .tgz + 4/4 plugins | Go+Python+TS(100% V8 Rung-5) | Curia 0 warnings | zero repo pollution | proves=4k-file mega-repo unpacks and runs dual sparse worktrees`,
    );
  } finally {
    while (extDisposers.length > 0) {
      try {
        const item = extDisposers.pop();
        if (typeof item === 'function') item();
        else if (item && typeof item.dispose === 'function') item.dispose();
      } catch {
        /* best-effort cleanup */
      }
    }
    try {
      hostPay?.dispose();
    } catch {
      /* best-effort cleanup */
    }
    try {
      hostRisk?.dispose();
    } catch {
      /* best-effort cleanup */
    }
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

await main();
