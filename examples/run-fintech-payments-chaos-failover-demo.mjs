#!/usr/bin/env node
/**
 * Large-Project Demo #29: 1,500-File Cross-Border Fintech Payments & Ledger Platform
 * Under Full Chaos Engineering (Unborn -> 1,500-File Evolution + Multi-Branch
 * `main`/`feature/sepa`/`hotfix/fx` + Dead-PID Atomic Takeover + All 4 Plugins +
 * Standalone Unpacked `.tgz` Interop).
 *
 * Runs against REAL packed & unpacked standalone `dsh-berrycode-<ver>.tgz` and
 * `berrycode-cli-<ver>.tgz` outside the monorepo, with an isolated temp Git repo +
 * external `$DSH_HOME`, 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-fintech-payments-chaos-failover-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const tStart = performance.now();
const hr = () => console.log('─'.repeat(78));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SWIFT_API_SECRET = ['sk', 'proj', 'FintechSwiftClearingKey290184'].join('-');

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
    timeout: 25_000,
  }).trim();
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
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

function runUnpackedCli(cliBinPath, args, cwd, dshHome, extraNodeArgs = []) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, cliBinPath, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 25_000,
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

function queryUnitRow(dbPath, runId, unitId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT status, retry_rung, commit_sha FROM work_units WHERE run_id = ? AND unit_id = ?')
      .get(runId, unitId);
  } finally {
    db.close();
  }
}

function listLocalBranches(repoRoot) {
  return gitSync(repoRoot, ['branch', '--list', '--format=%(refname:short)'])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

function listHiddenCrashRefs(repoRoot) {
  const out = gitSync(repoRoot, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/berrycode/crash/']);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [refName, sha] = line.split(/\s+/);
      return { refName, sha };
    });
}

// ============================================================================
// Binary ISO-20022 DER Certificate Generator (Non-UTF-8 + NUL Bytes)
// ============================================================================

function makeIso20022DerCert(serialByte = 0x01, keyTag = 0xa7) {
  // Valid ASN.1 DER SEQUENCE header (0x30 0x82) + NUL/high-bit binary payload so Git treats it as binary
  return Buffer.from([
    0x30, 0x82, 0x00, 0x38, 0x30, 0x82, 0x00, 0x24, // DER Certificate + TBSCertificate headers
    0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x04, 0x00, // v3 + serial prefix with NUL byte
    0x20, 0x22, serialByte, 0x30, 0x0d, 0x06, 0x09, // ISO-20022 serial + alg OID
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, // rsaEncryption / sha256WithRSAEncryption
    0x0b, 0x05, 0x00, 0xff, 0xfe, 0x80, 0x7f, keyTag, // raw non-UTF-8 bytes + keyTag
    0x49, 0x53, 0x4f, 0x32, 0x30, 0x30, 0x32, 0x32, // "ISO20022" marker
    0x00, 0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, // binary signature tail
  ]);
}

// ============================================================================
// Domain Source Templates (6 Cross-Border Fintech Modules)
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Cross-Border Fintech Payments & Ledger Platform Architecture Manifest',
  'layers:',
  '  - name: payments-core',
  '    globs:',
  '      - "modules/payments-core/src/**"',
  '    forbid_imports:',
  '      - "modules/iso20022-certs/prod/"',
  '  - name: sepa-rails',
  '    globs:',
  '      - "modules/sepa-rails/src/**"',
  '    forbid_imports:',
  '      - "modules/iso20022-certs/prod/"',
  '  - name: ledger-posting',
  '    globs:',
  '      - "modules/ledger-posting/src/**"',
  '    forbid_imports:',
  '      - "modules/iso20022-certs/prod/"',
  'canonical_owners:',
  '  routeSepaTransfer: modules/sepa-rails/src/sepa-router.mjs',
  '  hasClearingClearance: modules/payments-core/src/clearing-guard.mjs',
  'public_api:',
  '  modules/sepa-rails/src/sepa-router.mjs: [routeSepaTransfer]',
  '  modules/payments-core/src/clearing-guard.mjs: [hasClearingClearance]',
  '',
].join('\n');

const UNBORN_SLOP_BOOTSTRAP = [
  'export function parseIsoBootstrapHeader(raw) {',
  '  try {',
  '    return JSON.parse(raw);',
  '  } catch (err) {}',
  '  return null;',
  '}',
  '',
].join('\n');

const UNBORN_CLEAN_BOOTSTRAP = [
  'export function parseIsoBootstrapHeader(raw) {',
  '  if (typeof raw !== "string" || raw.trim().length === 0) {',
  '    throw new Error("ISO-20022 bootstrap header must be non-empty JSON");',
  '  }',
  '  return JSON.parse(raw);',
  '}',
  '',
].join('\n');

// SEPA router edited via dsh-berrycode-parallel isolated worktree slot
const SEPA_ROUTER_V1 = [
  'export function routeSepaTransfer(iban, amountCents) {',
  '  return { version: 1, rail: "SEPA_SCT", iban, amountCents, instant: false };',
  '}',
  '',
].join('\n');

const SEPA_ROUTER_V2 = [
  'export function routeSepaTransfer(iban, amountCents) {',
  '  const normalized = String(iban).replace(/\\s+/g, "").toUpperCase();',
  '  const instant = amountCents > 0 && amountCents <= 10_000_000;',
  '  return {',
  '    version: 2,',
  '    rail: instant ? "SEPA_INST" : "SEPA_SCT",',
  '    iban: normalized,',
  '    amountCents,',
  '    instant,',
  '  };',
  '}',
  '',
].join('\n');

const SEPA_ROUTER_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('routeSepaTransfer v2 routes <=100k EUR to SEPA_INST and larger transfers to SEPA_SCT', async () => {",
  "  const { routeSepaTransfer } = await import(new URL('../src/sepa-router.mjs', import.meta.url));",
  "  assert.deepEqual(routeSepaTransfer('de89 3704 0044 0532 0130 00', 250_000), {",
  "    version: 2, rail: 'SEPA_INST', iban: 'DE89370400440532013000', amountCents: 250_000, instant: true,",
  '  });',
  "  assert.deepEqual(routeSepaTransfer('FR7630006000011234567890189', 25_000_000), {",
  "    version: 2, rail: 'SEPA_SCT', iban: 'FR7630006000011234567890189', amountCents: 25_000_000, instant: false,",
  '  });',
  '});',
  '',
].join('\n');

// Critical clearing clearance guard for chained Rung-5 dsh-berrycode-mutator (100% V8!)
const CLEARING_GUARD_INITIAL = [
  '/** Critical clearing rail guard: entity risk tier must meet or exceed required clearing tier. */',
  'export function hasClearingClearance(tier, requiredTier = 2) {',
  '  return tier >= requiredTier;',
  '}',
  '',
].join('\n');

const CLEARING_GUARD_WEAK_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('hasClearingClearance allows high tier and denies low tier (weak: skips exact boundary)', async () => {",
  "  const { hasClearingClearance } = await import(new URL('../src/clearing-guard.mjs', import.meta.url));",
  '  assert.equal(hasClearingClearance(4, 2), true);',
  '  assert.equal(hasClearingClearance(1, 2), false);',
  '});',
  '',
].join('\n');

const CLEARING_GUARD_STRONG_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('hasClearingClearance pins exact >= clearing tier boundary and rejects below threshold', async () => {",
  "  const { hasClearingClearance } = await import(new URL('../src/clearing-guard.mjs', import.meta.url));",
  '  assert.equal(hasClearingClearance(4, 2), true);',
  '  assert.equal(hasClearingClearance(2, 2), true);',
  '  assert.equal(hasClearingClearance(1, 2), false);',
  '});',
  '',
].join('\n');

// Flaky 2-probe fixtures (unrelated Nostro tag flake vs changed-surface ledger recon race)
const NOSTRO_TAG_MJS = [
  'export function formatNostroAccountTag(bic) {',
  '  return `nostro-${String(bic).toUpperCase()}`;',
  '}',
  '',
].join('\n');

function buildUnrelatedNostroFlakeTest(counterPath) {
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    '',
    `const COUNTER_FILE = ${JSON.stringify(counterPath)};`,
    '',
    "test('formatNostroAccountTag tolerates transient external swift-directory jitter', async () => {",
    "  const { formatNostroAccountTag } = await import(new URL('../src/nostro-tag.mjs', import.meta.url));",
    "  const prev = existsSync(COUNTER_FILE) ? Number(readFileSync(COUNTER_FILE, 'utf8').trim()) : 0;",
    '  const next = prev + 1;',
    "  writeFileSync(COUNTER_FILE, String(next), 'utf8');",
    '  if (next === 1) {',
    "    assert.fail('transient external SWIFT directory cache jitter');",
    '  }',
    "  assert.equal(formatNostroAccountTag('deutdeff'), 'nostro-DEUTDEFF');",
    '});',
    '',
  ].join('\n');
}

const LEDGER_RECON_INITIAL = [
  'export function computeNetLedgerCents(grossCents, feeBps = 25) {',
  '  return grossCents;',
  '}',
  '',
].join('\n');

function buildRacyLedgerRecon(counterPath) {
  return [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    '',
    `const RACE_COUNTER = ${JSON.stringify(counterPath)};`,
    '',
    'export function computeNetLedgerCents(grossCents, feeBps = 25) {',
    "  const prev = existsSync(RACE_COUNTER) ? Number(readFileSync(RACE_COUNTER, 'utf8').trim()) : 0;",
    '  const next = prev + 1;',
    "  writeFileSync(RACE_COUNTER, String(next), 'utf8');",
    '  if (next === 1) return grossCents;',
    '  const fee = Math.round((grossCents * feeBps) / 10_000);',
    '  return grossCents - fee;',
    '}',
    '',
  ].join('\n');
}

const LEDGER_RECON_CLEAN = [
  'export function computeNetLedgerCents(grossCents, feeBps = 25) {',
  '  const fee = Math.round((grossCents * feeBps) / 10_000);',
  '  return grossCents - fee;',
  '}',
  '',
].join('\n');

const LEDGER_RECON_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  '',
  "test('computeNetLedgerCents deducts deterministic cross-border clearing fee bps', async () => {",
  "  const { computeNetLedgerCents } = await import(new URL('../src/ledger-recon.mjs', import.meta.url));",
  '  assert.equal(computeNetLedgerCents(100_000, 25), 99_750);',
  '  assert.equal(computeNetLedgerCents(200_000, 50), 199_000);',
  '});',
  '',
].join('\n');

const FX_SPREAD_MAIN = [
  'export function quoteFxSpot(midRate, spreadBps = 15) {',
  '  return Number((midRate * (1 + spreadBps / 10_000)).toFixed(6));',
  '}',
  '',
].join('\n');

const FX_SPREAD_HOTFIX = [
  'export function quoteFxSpot(midRate, spreadBps = 10) {',
  '  if (!Number.isFinite(midRate) || midRate <= 0) throw new RangeError("midRate must be positive");',
  '  return Number((midRate * (1 + spreadBps / 10_000)).toFixed(6));',
  '}',
  '',
].join('\n');

// ============================================================================
// 1,500-File Cross-Border Fintech Payments Monorepo Builder (6 Modules)
// ============================================================================

function buildFintech1500Entries(unrelatedFlakeCounterPath) {
  const entries = [];
  const addText = (relPath, content) => entries.push([relPath, Buffer.from(content, 'utf8')]);
  const addBin = (relPath, buf) => entries.push([relPath, buf]);

  // Root metadata (3 files)
  addText('README.md', '# Cross-Border Fintech Payments & Ledger Platform (Demo #29 — 1,500 Files)\n');
  addText('package.json', `${JSON.stringify({ name: '@fintech/payments-platform', version: '1.0.0', type: 'module' }, null, 2)}\n`);
  addText('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);

  // Module 1: modules/payments-core (252 files)
  addText('modules/payments-core/src/bootstrap.mjs', UNBORN_CLEAN_BOOTSTRAP);
  addText('modules/payments-core/src/clearing-guard.mjs', CLEARING_GUARD_INITIAL);
  addText('modules/payments-core/tests/clearing-guard.test.mjs', CLEARING_GUARD_WEAK_TEST);
  for (let i = 1; i <= 249; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/payments-core/src/channels/pay-channel-${id}.mjs`,
      `export const PAY_CHANNEL_${id} = { code: 'PAY-${id}', currency: '${['EUR', 'USD', 'GBP', 'CHF'][i % 4]}', active: true };\n`,
    );
  }

  // Module 2: modules/fx-engine (250 files)
  addText('modules/fx-engine/src/fx-spread.mjs', FX_SPREAD_MAIN);
  for (let i = 1; i <= 249; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/fx-engine/src/pairs/fx-pair-${id}.mjs`,
      `export const FX_PAIR_${id} = { pair: '${['EURUSD', 'EURGBP', 'USDJPY', 'EURCHF'][i % 4]}', desk: 'desk-${id}', pipScale: 10000 };\n`,
    );
  }

  // Module 3: modules/sepa-rails (250 files)
  addText('modules/sepa-rails/src/sepa-router.mjs', SEPA_ROUTER_V1);
  addText('modules/sepa-rails/tests/sepa-router.test.mjs', SEPA_ROUTER_TEST);
  for (let i = 1; i <= 248; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/sepa-rails/src/bics/sepa-bic-${id}.mjs`,
      `export const SEPA_BIC_${id} = { bic: 'FINTEU${id}XXX', instSupported: ${i % 2 === 0 ? 'true' : 'false'} };\n`,
    );
  }

  // Module 4: modules/iso20022-certs (245 files — real binary DER certs + XML schemas)
  const prodRootCert = makeIso20022DerCert(0x01, 0xa7);
  addBin('modules/iso20022-certs/prod/sepa-root-ca.der', prodRootCert);
  addBin('modules/iso20022-certs/prod/swift-signing-ca.der', makeIso20022DerCert(0x02, 0xb8));
  for (let i = 1; i <= 20; i += 1) {
    const id = String(i).padStart(2, '0');
    addBin(`modules/iso20022-certs/prod/bank-cert-${id}.der`, makeIso20022DerCert(i + 2, (0xc0 + i) & 0xff));
  }
  for (let i = 1; i <= 223; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/iso20022-certs/schemas/pacs008-profile-${id}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?>\n<Document profile="pacs.008.001.10" id="P${id}"><FIToFICstmrCdtTrf/></Document>\n`,
    );
  }

  // Module 5: modules/ledger-posting (250 files)
  addText('modules/ledger-posting/src/nostro-tag.mjs', NOSTRO_TAG_MJS);
  addText('modules/ledger-posting/tests/legacy-nostro-flake.test.mjs', buildUnrelatedNostroFlakeTest(unrelatedFlakeCounterPath));
  addText('modules/ledger-posting/src/ledger-recon.mjs', LEDGER_RECON_INITIAL);
  addText('modules/ledger-posting/tests/ledger-recon.test.mjs', LEDGER_RECON_TEST);
  for (let i = 1; i <= 246; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/ledger-posting/src/accounts/gl-account-${id}.mjs`,
      `export const GL_ACCOUNT_${id} = { glCode: '10${id}', side: '${i % 2 === 0 ? 'DEBIT' : 'CREDIT'}', currency: 'EUR' };\n`,
    );
  }

  // Module 6: modules/compliance-audit (250 files)
  for (let i = 1; i <= 250; i += 1) {
    const id = String(i).padStart(3, '0');
    addText(
      `modules/compliance-audit/src/rules/aml-rule-${id}.mjs`,
      `export const AML_RULE_${id} = { ruleId: 'AML-${id}', thresholdEur: ${10_000 + i * 100}, mandatory: true };\n`,
    );
  }

  assert.ok(entries.length >= 1500, `Expected >= 1,500 files across 6 modules, got ${entries.length}`);
  return { entries, prodRootCert };
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const appendInline = (relPath, buf) => {
    pushStr(`M 100644 inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  };

  const baseEpoch = 1_720_000_000;
  // Commit :1 on main (1,500-file base monorepo)
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Fintech Release Bot <payments@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Fintech Release Bot <payments@berrycode.local> ${baseEpoch} +0000\n`);
  const msg1 = Buffer.from('chore: seed 1,500-file cross-border fintech payments monorepo across 6 modules\n', 'utf8');
  pushStr(`data ${msg1.length}\n`);
  chunks.push(msg1);
  for (const [relPath, buf] of entries) appendInline(relPath, buf);
  pushStr('\n');

  // Branch feature/sepa from :1 with SEPA rail prep commit :2
  const sepaNote = Buffer.from('export const SEPA_BRANCH_TAG = "feature/sepa-inst-v2";\n', 'utf8');
  const msgSepa = Buffer.from('feat(sepa): initialize feature/sepa instant clearing branch\n', 'utf8');
  pushStr('commit refs/heads/feature/sepa\nmark :2\n');
  pushStr(`author Fintech Release Bot <payments@berrycode.local> ${baseEpoch + 600} +0000\n`);
  pushStr(`committer Fintech Release Bot <payments@berrycode.local> ${baseEpoch + 600} +0000\n`);
  pushStr(`data ${msgSepa.length}\n`);
  chunks.push(msgSepa);
  pushStr('from :1\n');
  appendInline('modules/sepa-rails/src/branch-tag.mjs', sepaNote);
  pushStr('\n');

  // Branch hotfix/fx from :1 with FX spread hotfix commit :3
  const fxBuf = Buffer.from(FX_SPREAD_HOTFIX, 'utf8');
  const msgFx = Buffer.from('fix(fx): tighten default cross-border FX spread and validate positive midRate\n', 'utf8');
  pushStr('commit refs/heads/hotfix/fx\nmark :3\n');
  pushStr(`author Fintech Release Bot <payments@berrycode.local> ${baseEpoch + 1200} +0000\n`);
  pushStr(`committer Fintech Release Bot <payments@berrycode.local> ${baseEpoch + 1200} +0000\n`);
  pushStr(`data ${msgFx.length}\n`);
  chunks.push(msgFx);
  pushStr('from :1\n');
  appendInline('modules/fx-engine/src/fx-spread.mjs', fxBuf);
  pushStr('\n');

  pushStr('done\n');
  return Buffer.concat(chunks);
}

// ============================================================================
// Mock Cordis / DSH Host Harness (Mounts Unpacked dsh-berrycode + 3 Extensions)
// ============================================================================

function createDemoHost() {
  const listeners = new Map();
  const toolsMap = new Map();
  const commandsMap = new Map();
  const routes = new Map();
  const guards = [];
  const cleanups = [];
  let registeredProjection = null;
  let tokenSeq = 0;
  let goalSeq = 0;
  let workflowHandler = async () => {
    throw new Error('Unexpected workflowEngine.start() call');
  };

  const services = {
    agents: { get: () => undefined, list: () => [], bySession: () => undefined },
    systemPrompt: { context: () => () => {} },
    goals: {
      create: async (opts) => ({ id: `goal-fintech-${++goalSeq}`, objective: opts.objective, status: 'active' }),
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
      startActivation: async () => ({ id: 'sub-fintech-worker-1' }),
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
    ctx,
    routes,
    getRegisteredProjection: () => registeredProjection,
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
        token: `tok-${++tokenSeq}`,
        name: toolName,
        arguments: args,
        sessionId: execCtx.sessionId,
        cwd: execCtx.workspaceRoot,
        agent: execCtx.agent,
      };
      return dispatch(exec, () => def.execute(args, exec));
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

function writeViaTool(host, repoRoot, relPath, content, execCtx) {
  return host.dispatchTool('write', { file_path: relPath, content }, execCtx, async () => {
    const abs = join(repoRoot, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    return { isError: false, content: `wrote ${relPath}` };
  });
}

// ============================================================================
// Main 4-Stage Chaos Engineering Execution
// ============================================================================

const tmpBeforeAux = new Set(
  readdirSync(tmpdir()).filter((f) => f.startsWith('berry-mutator-') || f.startsWith('berry-slot-')),
);
const exposedBugs = [];

let tempRoot;
let hostA;
let hostB;
let lastHostMod;
let disposeMutator;
let cockpitHandle;
let disposeParallel;
let extraStoreHandle;

try {
  console.log('=== Large-Project Demo #29: 1,500-File Cross-Border Fintech Payments Chaos Failover ===');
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

  // Create isolated temp root outside monorepo (repo + external $DSH_HOME + release tarballs + unpacked .tgz + slots)
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-fintech-chaos-demo-')));
  const repoRoot = join(tempRoot, 'repo');
  const dshHome = join(tempRoot, 'dsh-home');
  const releaseDir = join(tempRoot, 'release-tarballs');
  const unpackDir = join(tempRoot, 'unpacked');
  const hostUnpackDir = join(unpackDir, 'host');
  const cliUnpackDir = join(unpackDir, 'cli');
  const slotsDir = join(tempRoot, 'parallel-slots');
  const probeStateDir = join(tempRoot, 'probe-state');
  for (const dir of [repoRoot, dshHome, releaseDir, hostUnpackDir, cliUnpackDir, slotsDir, probeStateDir]) {
    mkdirSync(dir, { recursive: true });
  }

  // Pack & unpack REAL standalone release .tgz tarballs outside the monorepo!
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
  let bootSeq = 0;
  const importUnpackedHost = async (tag) =>
    import(`${pathToFileURL(unpackedHostIndex).href}?demo29=${tag}-${++bootSeq}-${Date.now()}`);

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  console.log(`Temp Git repo  : ${repoRoot}`);
  console.log(`External DSH   : ${dshHome}`);
  console.log(`Slots base dir : ${slotsDir}`);
  console.log(`Release unpack : ${hostTgzName} + ${cliTgzName} (${releaseTag}) | SHA256=OK | node_modules=0 | symlinks=0`);

  // ==========================================================================
  // Stage 1 — Unborn 0-Commit Bootstrap -> 1,500-File Multi-Branch Payments Monorepo
  // ==========================================================================
  stage(1, 'Unborn 0-Commit Bootstrap -> 1,500-File Multi-Branch Payments Monorepo');

  gitSync(repoRoot, ['init', '-b', 'main']);
  gitSync(repoRoot, ['config', 'user.name', 'Fintech Chaos Maintainer']);
  gitSync(repoRoot, ['config', 'user.email', 'payments@berrycode.local']);

  // Confirm repo is genuinely unborn (0 commits)
  let unbornHeadFailed = false;
  try {
    gitSync(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    unbornHeadFailed = true;
  }
  assert.equal(unbornHeadFailed, true, 'Expected freshly initialized Git repo to have unborn HEAD (0 commits)');

  // 1a. Place untracked EMPTY_CATCH slop file on unborn 0-commit repo -> unpacked `berrycode check` MUST catch it!
  const slopFileAbs = join(repoRoot, 'modules/payments-core/src/bootstrap-slop.mjs');
  mkdirSync(dirname(slopFileAbs), { recursive: true });
  writeFileSync(slopFileAbs, UNBORN_SLOP_BOOTSTRAP, 'utf8');

  const unbornSlopCheck = runUnpackedCli(unpackedCliBin, ['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(unbornSlopCheck.status, 1, `Expected unborn EMPTY_CATCH to fail check:\n${unbornSlopCheck.stdout}`);
  assert.ok(unbornSlopCheck.stdout.includes('EMPTY_CATCH'), unbornSlopCheck.stdout);
  assert.ok(unbornSlopCheck.stdout.includes('modules/payments-core/src/bootstrap-slop.mjs'), unbornSlopCheck.stdout);

  // 1b. Replace slop with clean untracked bootstrap code -> unpacked `berrycode check` PASSES on unborn 0-commit repo!
  rmSync(slopFileAbs, { force: true });
  writeFileSync(join(repoRoot, 'modules/payments-core/src/bootstrap.mjs'), UNBORN_CLEAN_BOOTSTRAP, 'utf8');

  const unbornPassCheck = runUnpackedCli(unpackedCliBin, ['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(unbornPassCheck.status, 0, `Expected unborn clean check PASS:\n${unbornPassCheck.stdout}\n${unbornPassCheck.stderr}`);
  assert.ok(unbornPassCheck.stdout.includes('BerryCode check (git): PASS'), unbornPassCheck.stdout);
  assert.ok(unbornPassCheck.stdout.includes('diff-guard: PASS'), unbornPassCheck.stdout);

  // Confirm still unborn & zero DB created by `berrycode check`
  const gitCommonDir = resolve(repoRoot, gitSync(repoRoot, ['rev-parse', '--git-common-dir']));
  const { dbPath: liveDbPath } = enginesMod.resolveExternalDbPath(gitCommonDir, dshHome);
  assert.equal(existsSync(liveDbPath), false, 'berrycode check on unborn repo must NOT create state.db');
  console.log(
    'Unborn 0-commit: untracked EMPTY_CATCH=CAUGHT(exit=1) -> fixed -> unpacked berrycode check=PASS(exit=0, zero node:sqlite, 0 commits)',
  );

  // Clean untracked bootstrap scratch before fast-import creates the 1,500-file multi-branch monorepo
  rmSync(join(repoRoot, 'modules'), { recursive: true, force: true });

  // 1c. Commit 1,500 real payment/FX/SEPA/ISO-20022/ledger/compliance files across 6 modules + create branches `feature/sepa` & `hotfix/fx`
  const unrelatedFlakeCounterPath = join(probeStateDir, 'nostro-flake.count');
  const ledgerRaceCounterPath = join(probeStateDir, 'ledger-race.count');
  const { entries: fintechEntries, prodRootCert: origRootCertBuf } = buildFintech1500Entries(unrelatedFlakeCounterPath);
  const importStream = createFastImportStream(fintechEntries);
  const seedT0 = performance.now();
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repoRoot, input: importStream, stdio: ['pipe', 'pipe', 'pipe'] });
  gitSync(repoRoot, ['checkout', '-f', 'feature/sepa']);
  const seedMs = Math.round(performance.now() - seedT0);

  const trackedFiles = gitSync(repoRoot, ['ls-files']).split(/\r?\n/).filter(Boolean);
  assert.ok(trackedFiles.length >= 1500, `Expected >= 1500 tracked files, got ${trackedFiles.length}`);
  for (const modPrefix of [
    'modules/payments-core/',
    'modules/fx-engine/',
    'modules/sepa-rails/',
    'modules/iso20022-certs/',
    'modules/ledger-posting/',
    'modules/compliance-audit/',
  ]) {
    assert.ok(trackedFiles.some((f) => f.startsWith(modPrefix)), `Missing module ${modPrefix}`);
  }
  assert.deepEqual(listLocalBranches(repoRoot), ['feature/sepa', 'hotfix/fx', 'main']);
  assert.equal(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/sepa');
  const mainHeadSha = gitSync(repoRoot, ['rev-parse', 'main']);
  const sepaHeadSha = gitSync(repoRoot, ['rev-parse', 'feature/sepa']);
  const fxHeadSha = gitSync(repoRoot, ['rev-parse', 'hotfix/fx']);
  assert.notEqual(sepaHeadSha, mainHeadSha);
  assert.notEqual(fxHeadSha, mainHeadSha);
  assert.notEqual(sepaHeadSha, fxHeadSha);

  console.log(
    `Fintech scale  : ${trackedFiles.length} tracked files (>= 1,500) across 6 modules | branches=[main, feature/sepa, hotfix/fx] | seed=${(seedMs).toFixed(1)}ms`,
  );

  // 1d. Benchmark O(dirty) pre-dispatch snapshot + post-dispatch reconcile (< 1500ms median on 1,500 files!) + synthetic secret check
  const gitEngine = new enginesMod.GitWorkspaceEngine({ dshHome });
  const benchRel = 'modules/payments-core/src/channels/pay-channel-001.mjs';
  const benchOrig = readFileSync(join(repoRoot, benchRel), 'utf8');
  const runDirtyCycle = async (label) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, ['modules/payments-core/tests/clearing-guard.test.mjs']);
    writeFileSync(join(repoRoot, benchRel), `${benchOrig}// o-dirty-${label}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: snap,
      allowedWriteGlobs: ['modules/payments-core/src/**'],
      forbiddenGlobs: ['modules/iso20022-certs/prod/**'],
      lockedPaths: ['modules/payments-core/tests/clearing-guard.test.mjs'],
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
  assert.ok(medianDirtyMs < perfBudget(1500), `Expected O(dirty) median < 1500ms on 1,500 files, got ${medianDirtyMs.toFixed(1)}ms`);

  // Verify synthetic dynamically assembled fintech secret is caught by Rung 1 Diff Guard without printing secret value
  const synthSecretDiff = [
    'diff --git a/modules/fx-engine/src/fx-spread.mjs b/modules/fx-engine/src/fx-spread.mjs',
    '--- a/modules/fx-engine/src/fx-spread.mjs',
    '+++ b/modules/fx-engine/src/fx-spread.mjs',
    '@@ -1,2 +1,3 @@',
    `+export const SWIFT_KEY = "${SYNTH_SWIFT_API_SECRET}";`,
    '',
  ].join('\n');
  const secretDg = enginesMod.runDiffGuard({
    repoRoot,
    diffText: synthSecretDiff,
    changedPaths: ['modules/fx-engine/src/fx-spread.mjs'],
  });
  assert.equal(secretDg.ok, false);
  assert.ok(secretDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms (< 1500ms across 5 cycles on ${trackedFiles.length} files) | SWIFT secret DiffGuard=CAUGHT`,
  );

  // ==========================================================================
  // Stage 2 — Live-PID Lock Rejection -> Dead-PID Atomic Lease Takeover
  // (`RUN_LOCKED_BY_OTHER_SESSION` -> `isPidAlive: () => false` Takeover) +
  // Multi-Branch Hidden `refs/berrycode/crash/*` Isolation
  // ==========================================================================
  stage(
    2,
    'Live-PID Lock Rejection -> Dead-PID Atomic Lease Takeover + Multi-Branch Hidden refs/berrycode/crash/* Isolation',
  );

  // 2a. Boot UNPACKED standalone dsh-berrycode Host A on `feature/sepa`
  const hostModA = await importUnpackedHost('session-a');
  lastHostMod = hostModA;
  assert.equal(hostModA.name, 'dsh-berrycode');
  assert.deepEqual(hostModA.provide, ['berrycode']);
  hostA = createDemoHost();
  hostModA.apply(hostA.ctx, { dshHome });
  const stateA = hostModA.acquireRetainedState(hostModA.name).state;

  const sessionA = 'sess-fintech-a';
  const agentA = { id: 'lead-fintech-a', sessionId: sessionA, workspaceRoot: repoRoot, cwd: repoRoot, model: 'claude-sonnet-4-5' };
  const execCtxA = { sessionId: sessionA, workspaceRoot: repoRoot, agent: agentA };

  const startA = await hostA.runCommandHandler(
    'ultracode',
    'Deliver 1,500-file cross-border fintech SEPA/clearing/ledger chaos failover --budget 25 --hours 4',
    execCtxA,
  );
  assert.equal(startA.ok, true, `Session A /ultracode failed: ${startA.text}`);
  assert.ok(startA.text.includes('Started T3 run'));

  const storeA = stateA.stores.get(repoRoot);
  assert.ok(storeA && !storeA.dbPath.startsWith(repoRoot), 'External SQLite DB must reside outside repoRoot');
  assert.equal(storeA.dbPath, liveDbPath);
  const runId = storeA.getActiveRun(repoRoot).runId;
  assert.equal(storeA.getActiveRun(repoRoot).ownerSessionId, sessionA);
  assert.equal(storeA.getActiveRun(repoRoot).ownerPid, process.pid);

  // Complete preflight + clarification + lock_plan under Session A on `feature/sepa`
  hostA.setWorkflowHandler(async () => ({
    id: 'wf-fintech-preflight',
    agentsStarted: 3,
    result: Promise.resolve({
      codebaseSummary: `1,500-file cross-border fintech payments monorepo (${trackedFiles.length} files across 6 modules) on feature/sepa.`,
      candidateRequirements: [
        { id: 'REQ-SEPA', kind: 'REQ', statement: 'Upgrade SEPA SCT Inst router in modules/sepa-rails/src/sepa-router.mjs', source: 'objective' },
        { id: 'REQ-GUARD', kind: 'REQ', statement: 'Harden clearing tier guard in modules/payments-core/src/clearing-guard.mjs (100% V8 + mutator)', source: 'objective' },
        { id: 'REQ-LEDGER-FLAKE', kind: 'REQ', statement: 'Isolate unrelated Nostro flake without spending retry_rung', source: 'objective' },
        { id: 'REQ-LEDGER-RECON', kind: 'REQ', statement: 'Implement race-free net ledger reconciliation in modules/ledger-posting/src/ledger-recon.mjs', source: 'objective' },
      ],
      autoResolvedDecisions: [{ topic: 'Oracle runner', decision: 'node --test', evidence: 'package.json:1' }],
      blockingQuestions: [],
    }),
  }));
  assert.equal(parseJson(await hostA.callTool('berry_plan', { action: 'preflight' }, execCtxA)).ok, true);
  assert.equal(parseJson(await hostA.callTool('berry_plan', { action: 'record_clarification', items: [] }, execCtxA)).ok, true);

  const lockPlanA = parseJson(
    await hostA.callTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-SEPA', kind: 'REQ', statement: 'Upgrade SEPA SCT Inst router in modules/sepa-rails/src/sepa-router.mjs' },
          { reqId: 'REQ-GUARD', kind: 'REQ', statement: 'Harden clearing tier guard in modules/payments-core/src/clearing-guard.mjs' },
          { reqId: 'REQ-LEDGER-FLAKE', kind: 'REQ', statement: 'Isolate unrelated Nostro flake without spending retry_rung' },
          { reqId: 'REQ-LEDGER-RECON', kind: 'REQ', statement: 'Implement race-free net ledger reconciliation in modules/ledger-posting/src/ledger-recon.mjs' },
          {
            reqId: 'NG-ISO-CERTS',
            kind: 'NG',
            statement: 'Never mutate production binary ISO-20022 certificates',
            forbiddenGlobs: ['modules/iso20022-certs/prod/**'],
          },
        ],
        units: [
          {
            unitId: 'u-sepa-router',
            kind: 'task',
            seq: 1,
            wave: 1,
            title: 'Upgrade SEPA SCT Inst router inside parallel worktree slot',
            reqIds: ['REQ-SEPA'],
            allowedWriteGlobs: ['modules/sepa-rails/**'],
          },
          {
            unitId: 'u-clearing-guard',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Harden clearing tier guard verified by chained Rung-5 mutator (100% V8)',
            reqIds: ['REQ-GUARD'],
            allowedWriteGlobs: ['modules/payments-core/src/clearing-guard.mjs'],
          },
          {
            unitId: 'u-ledger-flake',
            kind: 'task',
            seq: 3,
            wave: 1,
            title: 'Probe unrelated Nostro flake discrimination without spending retry_rung',
            reqIds: ['REQ-LEDGER-FLAKE'],
            allowedWriteGlobs: ['modules/ledger-posting/src/ledger-recon.mjs'],
          },
          {
            unitId: 'u-ledger-recon',
            kind: 'task',
            seq: 4,
            wave: 1,
            title: 'Implement deterministic net ledger fee reconciliation',
            reqIds: ['REQ-LEDGER-RECON'],
            allowedWriteGlobs: ['modules/ledger-posting/src/ledger-recon.mjs'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-sepa-router',
            reqIds: ['REQ-SEPA'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'modules/sepa-rails/tests/sepa-router.test.mjs'],
            lockedTestPaths: ['modules/sepa-rails/tests/sepa-router.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-clearing-guard',
            reqIds: ['REQ-GUARD'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'modules/payments-core/tests/clearing-guard.test.mjs'],
            lockedTestPaths: ['modules/payments-core/tests/clearing-guard.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-nostro-flake',
            reqIds: ['REQ-LEDGER-FLAKE'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'modules/ledger-posting/tests/legacy-nostro-flake.test.mjs'],
            lockedTestPaths: ['modules/ledger-posting/tests/legacy-nostro-flake.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-ledger-recon',
            reqIds: ['REQ-LEDGER-RECON'],
            kind: 'unit',
            argv: [process.execPath, '--test', 'modules/ledger-posting/tests/ledger-recon.test.mjs'],
            lockedTestPaths: ['modules/ledger-posting/tests/ledger-recon.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      execCtxA,
    ),
  );
  assert.equal(lockPlanA.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanA)}`);
  assert.equal(lockPlanA.state, 'EXECUTING');

  // Session A claims u-sepa-router and writes partial dirty work + leaves human WIP on `feature/sepa`
  assert.equal(parseJson(await hostA.callTool('berry_step', { action: 'claim_unit', unitId: 'u-sepa-router' }, execCtxA)).ok, true);
  assert.equal(
    (await writeViaTool(hostA, repoRoot, 'modules/sepa-rails/src/sepa-router.mjs', `${SEPA_ROUTER_V1}// session-a partial crashed edit\n`, execCtxA)).isError,
    false,
  );
  const humanSepaWipRel = 'docs/sepa-ops-wip.txt';
  const humanSepaWipContent = 'Ops memo: keep SEPA cut-off schedule notes intact across failover\n';
  mkdirSync(join(repoRoot, 'docs'), { recursive: true });
  writeFileSync(join(repoRoot, humanSepaWipRel), humanSepaWipContent, 'utf8');

  // 2b. Live-PID Lock Rejection: Session B MUST be blocked with RUN_LOCKED_BY_OTHER_SESSION while Session A's PID is alive!
  const sessionB = 'sess-fintech-b';
  const agentB = { id: 'lead-fintech-b', sessionId: sessionB, workspaceRoot: repoRoot, cwd: repoRoot, model: 'claude-sonnet-4-5' };
  const execCtxB = { sessionId: sessionB, workspaceRoot: repoRoot, agent: agentB };

  const blockedStartB = await hostA.runCommandHandler('ultracode', 'Conflicting Session B start while Session A live', execCtxB);
  assert.equal(blockedStartB.ok, false);
  assert.ok(blockedStartB.text.includes(sessionA), `Expected lock error mentioning ${sessionA}: ${blockedStartB.text}`);

  const blockedResumeB = await hostA.runCommandHandler('berry', 'resume', execCtxB);
  assert.equal(blockedResumeB.ok, false);
  assert.ok(blockedResumeB.text.includes(sessionA), `Expected resume lock error mentioning ${sessionA}: ${blockedResumeB.text}`);

  // Also verify via an independent SqliteStateStore handle (simulating an independent process) with live PID probe
  extraStoreHandle = enginesMod.SqliteStateStore.open({
    gitCommonDir,
    dshHome,
    workspaceRoot: repoRoot,
    isPidAlive: (pid) => pid === process.pid,
  });
  let liveLockCode = null;
  let liveTakeoverCode = null;
  try {
    extraStoreHandle.createRun({
      runId: 'run-session-b-conflict',
      workspaceRoot: repoRoot,
      ownerSessionId: sessionB,
      ownerPid: process.pid + 100,
      leaseMs: 60_000,
      tier: 3,
      originalObjective: 'conflict',
      baseCommitSha: sepaHeadSha,
    });
  } catch (err) {
    liveLockCode = err?.code ?? null;
  }
  try {
    extraStoreHandle.takeoverRunLease(runId, sessionB, process.pid + 100, 60_000);
  } catch (err) {
    liveTakeoverCode = err?.code ?? null;
  }
  assert.equal(liveLockCode, 'RUN_LOCKED_BY_OTHER_SESSION');
  assert.equal(liveTakeoverCode, 'RUN_LOCKED_BY_OTHER_SESSION');
  extraStoreHandle.close();
  extraStoreHandle = null;

  // Verify external unpacked CLI `status` sees Session A's active T3 run on `feature/sepa`
  const cliActiveStatus = runUnpackedCli(unpackedCliBin, ['status'], repoRoot, dshHome);
  assert.equal(cliActiveStatus.status, 0, cliActiveStatus.stderr);
  assert.ok(cliActiveStatus.stdout.includes(`run=${runId}`) && cliActiveStatus.stdout.includes('state=EXECUTING'), cliActiveStatus.stdout);

  console.log(
    `Live-PID lock  : Session A active (${runId}, pid=${process.pid}) | Session B createRun+resume+takeover=BLOCKED(RUN_LOCKED_BY_OTHER_SESSION)`,
  );

  // 2c. Simulate Session A abrupt crash + dead PID + stale `.git/index.lock`
  const staleIndexLockPath = join(repoRoot, '.git', 'index.lock');
  writeFileSync(staleIndexLockPath, 'pid=999991\n', 'utf8');
  assert.equal(existsSync(staleIndexLockPath), true);

  // Tear down Host A completely to simulate Session A process death
  hostA.dispose();
  stateA.disposeAllStores();
  globalThis[hostModA.HMR_RETAINER_SYMBOL]?.delete(hostModA.name);
  hostA = null;

  // 2d. Session B boots fresh UNPACKED Host B with `isPidAlive: () => false` -> atomic Dead-PID Lease Takeover BEFORE lease expiry!
  const hostModB = await importUnpackedHost('session-b');
  lastHostMod = hostModB;
  hostB = createDemoHost();
  const serviceB = hostModB.apply(hostB.ctx, { dshHome });
  const stateB = hostModB.acquireRetainedState(hostModB.name).state;

  const probedDeadPids = [];
  const deadPidStore = enginesMod.SqliteStateStore.open({
    gitCommonDir,
    dshHome,
    workspaceRoot: repoRoot,
    isPidAlive: (pid) => {
      probedDeadPids.push(pid);
      return false;
    },
  });
  stateB.stores.set(repoRoot, deadPidStore);
  const runBeforeTakeover = deadPidStore.getActiveRun(repoRoot);
  assert.equal(runBeforeTakeover.ownerSessionId, sessionA);
  assert.ok(runBeforeTakeover.leaseExpiresAt > Date.now(), 'Lease must still be unexpired before dead-PID takeover');

  // Provide A4 recovery assessment workflow handler for Host B's built-in `/berry resume` onResume hook
  hostB.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostModB.ASSESSMENT_WORKFLOW_SCRIPT);
    return {
      id: 'wf-fintech-recovery-a4',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'CONTINUE',
        requirementAudit: [
          { reqId: 'REQ-SEPA', status: 'IN_PROGRESS', evidenceRef: 'modules/sepa-rails/src/sepa-router.mjs:1', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  // Session B calls `/berry resume` -> atomic dead-PID takeover (`isPidAlive: () => false`) + EXECUTING -> PAUSED -> EXECUTING + built-in crash snapshot!
  const takeoverRes = await hostB.runCommandHandler('berry', 'resume', execCtxB);
  assert.equal(takeoverRes.ok, true, `Dead-PID takeover /berry resume failed: ${takeoverRes.text}`);
  assert.ok(takeoverRes.text.includes('EXECUTING -> PAUSED -> EXECUTING'), takeoverRes.text);
  assert.ok(probedDeadPids.includes(process.pid), `Expected isPidAlive probed with Session A pid=${process.pid}`);
  assert.equal(deadPidStore.getActiveRun(repoRoot).ownerSessionId, sessionB);
  assert.equal(deadPidStore.getActiveRun(repoRoot).state, 'EXECUTING');
  assert.deepEqual([...stateB.getLatchedTools(sessionB)].sort(), ['berry_plan', 'berry_recall', 'berry_step']);

  // 2e. Verify built-in `/berry resume` non-destructive crash snapshot recovery on `feature/sepa`!
  //     (cleared stale `.git/index.lock`, created hidden `refs/berrycode/crash/*`, restored managed SEPA file, preserved human WIP!)
  const resumeLines = takeoverRes.text.split('\n');
  const resumePayload = JSON.parse(resumeLines.slice(1).join('\n'));
  const crashBriefing = resumePayload.briefing;
  assert.ok(crashBriefing, `Expected recovery briefing from /berry resume, got: ${takeoverRes.text}`);
  assert.equal(existsSync(staleIndexLockPath), false, 'Built-in /berry resume must clear stale .git/index.lock');
  assert.ok(
    crashBriefing.crashRef && crashBriefing.crashRef.startsWith(`refs/berrycode/crash/${runId}/`),
    `Expected hidden crash ref, got: ${JSON.stringify(crashBriefing)}`,
  );
  assert.match(gitSync(repoRoot, ['rev-parse', '--verify', crashBriefing.crashRef]), /^[0-9a-f]{40}$/);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), sepaHeadSha, 'Crash snapshot must NOT move feature/sepa HEAD');
  assert.deepEqual(crashBriefing.restoredPaths, ['modules/sepa-rails/src/sepa-router.mjs']);
  assert.ok(crashBriefing.preservedWipPaths.includes(humanSepaWipRel), `Expected human WIP preserved: ${JSON.stringify(crashBriefing)}`);
  assert.equal(readFileSync(join(repoRoot, 'modules/sepa-rails/src/sepa-router.mjs'), 'utf8'), SEPA_ROUTER_V1);
  assert.equal(readFileSync(join(repoRoot, humanSepaWipRel), 'utf8'), humanSepaWipContent, 'Human WIP must survive crash recovery');

  // Verify `refs/berrycode/crash/*` is 100% invisible to `git branch --list` and `hotfix/fx` + `main` are untouched!
  const branchesAfterCrash = listLocalBranches(repoRoot);
  assert.deepEqual(branchesAfterCrash, ['feature/sepa', 'hotfix/fx', 'main']);
  assert.equal(branchesAfterCrash.some((b) => b.includes('berrycode') || b.includes('crash')), false);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'hotfix/fx']), fxHeadSha);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'main']), mainHeadSha);

  // Clean up preserved human WIP memo before Stage 3
  rmSync(join(repoRoot, humanSepaWipRel), { force: true });
  rmSync(join(repoRoot, 'docs'), { recursive: true, force: true });

  console.log(
    `Dead-PID grab  : isPidAlive=false -> Session B (${sessionB}) atomically took over ${runId} (EXECUTING -> PAUSED -> EXECUTING) before lease expiry`,
  );
  console.log(
    `Crash snapshot : cleared=[.git/index.lock] | crashRef=${crashBriefing.crashRef} | git branch --list=[${branchesAfterCrash.join(', ')}] (hidden ref INVISIBLE) | humanWIP=PRESERVED`,
  );

  // ==========================================================================
  // Stage 3 — All 4 Plugins (`dsh-berrycode` + `parallel` + `mutator` + `cockpit`)
  // + Binary ISO-20022 Cert Protection + Multi-File `apply_patch` Rollback +
  // Flaky 2-Probe Isolation
  // ==========================================================================
  stage(
    3,
    'All 4 Plugins (dsh-berrycode + parallel + mutator + cockpit) + Binary ISO-20022 Cert + apply_patch Rollback + Flaky 2-Probe Isolation',
  );

  // 3a. Mount all 3 official optional extensions + unpacked Browser Dock onto unpacked Host B!
  disposeMutator = hostB.ctx.inject(mutatorMod.inject, (c) =>
    mutatorMod.apply(c, {
      oracleIds: ['orc-clearing-guard'],
      targetPaths: ['modules/payments-core/src/clearing-guard.mjs'],
      maxMutants: 4,
    }),
  );

  const cockpitAccessedKeys = new Set();
  let cockpitSummaryCalls = 0;
  cockpitHandle = hostB.ctx.inject(cockpitMod.inject, (c) => {
    const raw = c.get('berrycode');
    const readOnlyBerrycode = new Proxy(
      {
        getActiveRunSummary(sid) {
          cockpitSummaryCalls += 1;
          return raw.getActiveRunSummary(sid);
        },
      },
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

  disposeParallel = hostB.ctx.inject(parallelMod.inject, (c) =>
    parallelMod.apply(c, { repoRoot, baseDir: slotsDir, maxSlots: 2 }),
  );

  assert.deepEqual(serviceB.getVerifiers().map((v) => v.id), ['dsh-berrycode-mutator']);
  assert.equal(hostB.routes.has('/api/berrycode.v1/status'), true);
  assert.notEqual(serviceB.getWorkspaceSlot(), null);

  let mountedDockReg = null;
  unpackedClientMod.apply({
    conversation: {
      registerInputDock: (reg) => {
        mountedDockReg = reg;
      },
      submitCommand: () => {},
    },
  });
  assert.ok(mountedDockReg && mountedDockReg.id === 'dsh-berrycode-dock');
  const hostProjector = hostB.getRegisteredProjection();
  assert.equal(hostProjector?.id, unpackedClientMod.PROJECTION_KEY);

  // Verify cockpit HTTP telemetry in EXECUTING (GET=200 readOnly=true, POST=405, missing sessionId=400)
  const cockpitRoute = hostB.routes.get('/api/berrycode.v1/status');
  const execHttp = cockpitRoute({ method: 'GET', path: '/api/berrycode.v1/status', query: { sessionId: sessionB } });
  assert.equal(execHttp.status, 200);
  const execHttpBody = JSON.parse(execHttp.body);
  assert.equal(execHttpBody.readOnly, true);
  assert.equal(execHttpBody.active, true);
  assert.equal(execHttpBody.summary.state, 'EXECUTING');
  assert.equal(cockpitRoute({ method: 'POST', path: '/api/berrycode.v1/status', query: { sessionId: sessionB } }).status, 405);
  assert.equal(cockpitRoute({ method: 'GET', path: '/api/berrycode.v1/status', query: {} }).status, 400);

  // 3b. Binary ISO-20022 Cert Protection + Multi-File `apply_patch` Pre-Execute Block + Unconditional Throw Rollback!
  assert.equal(parseJson(await hostB.callTool('berry_step', { action: 'claim_unit', unitId: 'u-sepa-router' }, execCtxB)).ok, true);

  const sepaLegal1 = 'modules/sepa-rails/src/bics/sepa-bic-001.mjs';
  const sepaLegal2 = 'modules/sepa-rails/src/bics/sepa-bic-002.mjs';
  const sepaLegal3 = 'modules/sepa-rails/src/bics/sepa-bic-003.mjs';
  const lockedSepaTest = 'modules/sepa-rails/tests/sepa-router.test.mjs';
  const forbiddenIsoCertRel = 'modules/iso20022-certs/prod/sepa-root-ca.der';
  const forbiddenIsoCertAbs = join(repoRoot, forbiddenIsoCertRel);
  const origIsoCertSha = sha256Buf(origRootCertBuf);
  assert.equal(Buffer.compare(readFileSync(forbiddenIsoCertAbs), origRootCertBuf), 0);

  const origSepa1 = readFileSync(join(repoRoot, sepaLegal1), 'utf8');
  const origSepa2 = readFileSync(join(repoRoot, sepaLegal2), 'utf8');
  const origSepa3 = readFileSync(join(repoRoot, sepaLegal3), 'utf8');
  const origLockedSepaTest = readFileSync(join(repoRoot, lockedSepaTest), 'utf8');

  // Patch 1: 3 legal SEPA files + 1 locked test -> BLOCKED PRE-EXECUTE (R4_LOCKED_TEST)!
  const multiPatchLockedTest = [
    '*** Begin Patch',
    `*** Update File: ${sepaLegal1}`,
    '@@',
    '+// legal 1',
    `*** Update File: ${sepaLegal2}`,
    '@@',
    '+// legal 2',
    `*** Update File: ${sepaLegal3}`,
    '@@',
    '+// legal 3',
    `*** Update File: ${lockedSepaTest}`,
    '@@',
    '+// tamper locked SEPA test',
    '*** End Patch',
  ].join('\n');
  let patchLeaf1Ran = false;
  const blockedPatch1 = await hostB.dispatchTool('apply_patch', { input: multiPatchLockedTest }, execCtxB, async () => {
    patchLeaf1Ran = true;
    return { isError: false, content: 'should never run' };
  });
  assert.equal(blockedPatch1.isError, true);
  assert.equal(patchLeaf1Ran, false);
  assert.ok(String(parseJson(blockedPatch1).reason).includes('R4_LOCKED_TEST'));

  // Patch 2: 3 legal SEPA files + 1 forbidden binary ISO-20022 cert -> BLOCKED PRE-EXECUTE (R2_NON_GOAL)!
  const multiPatchIsoCert = [
    '*** Begin Patch',
    `*** Update File: ${sepaLegal1}`,
    '@@',
    '+// legal 1',
    `*** Update File: ${sepaLegal2}`,
    '@@',
    '+// legal 2',
    `*** Update File: ${sepaLegal3}`,
    '@@',
    '+// legal 3',
    `*** Update File: ${forbiddenIsoCertRel}`,
    '@@',
    '+// tamper binary ISO-20022 root cert',
    '*** End Patch',
  ].join('\n');
  let patchLeaf2Ran = false;
  const blockedPatch2 = await hostB.dispatchTool('apply_patch', { input: multiPatchIsoCert }, execCtxB, async () => {
    patchLeaf2Ran = true;
    return { isError: false, content: 'should never run' };
  });
  assert.equal(blockedPatch2.isError, true);
  assert.equal(patchLeaf2Ran, false);
  assert.ok(String(parseJson(blockedPatch2).reason).includes('R2_NON_GOAL'));

  assert.equal(readFileSync(join(repoRoot, sepaLegal1), 'utf8'), origSepa1);
  assert.equal(readFileSync(join(repoRoot, sepaLegal2), 'utf8'), origSepa2);
  assert.equal(readFileSync(join(repoRoot, sepaLegal3), 'utf8'), origSepa3);
  assert.equal(readFileSync(join(repoRoot, lockedSepaTest), 'utf8'), origLockedSepaTest);
  assert.equal(Buffer.compare(readFileSync(forbiddenIsoCertAbs), origRootCertBuf), 0);

  // Unconditional partial-mutation rollback on throw: corrupts binary ISO-20022 cert + tracked human WIP, then throws!
  const humanTrackedRel = 'modules/compliance-audit/src/rules/aml-rule-001.mjs';
  const humanUntrackedRel = 'docs/compliance-wip.txt';
  const origAmlRule = readFileSync(join(repoRoot, humanTrackedRel), 'utf8');
  const humanWipAml = `${origAmlRule}// HUMAN WIP: draft EU 6AMLD limit\n`;
  const humanWipMemo = 'Human compliance note: preserve across rollback!\n';
  writeFileSync(join(repoRoot, humanTrackedRel), humanWipAml, 'utf8');
  mkdirSync(join(repoRoot, 'docs'), { recursive: true });
  writeFileSync(join(repoRoot, humanUntrackedRel), humanWipMemo, 'utf8');

  let caughtPatchCrash = null;
  try {
    await hostB.dispatchTool(
      'bash',
      { command: 'echo "simulate multi-file tool crash corrupting binary ISO-20022 cert"' },
      execCtxB,
      async () => {
        writeFileSync(join(repoRoot, sepaLegal1), `${origSepa1}// partial-1\n`, 'utf8');
        writeFileSync(join(repoRoot, sepaLegal2), `${origSepa2}// partial-2\n`, 'utf8');
        writeFileSync(forbiddenIsoCertAbs, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x42, 0x99]));
        writeFileSync(join(repoRoot, humanTrackedRel), '// CORRUPTED BY CRASHING TOOL\n', 'utf8');
        throw new Error('SIMULATED_PATCH_CRASH_ON_ISO_CERT');
      },
    );
  } catch (err) {
    caughtPatchCrash = err;
  }
  assert.ok(caughtPatchCrash instanceof Error && caughtPatchCrash.message === 'SIMULATED_PATCH_CRASH_ON_ISO_CERT');

  const restoredCertBuf = readFileSync(forbiddenIsoCertAbs);
  assert.equal(Buffer.compare(restoredCertBuf, origRootCertBuf), 0, 'Binary ISO-20022 cert MUST be restored byte-for-byte');
  assert.equal(sha256Buf(restoredCertBuf), origIsoCertSha);
  assert.equal(readFileSync(join(repoRoot, humanTrackedRel), 'utf8'), humanWipAml, 'Tracked human WIP MUST be preserved');
  assert.equal(readFileSync(join(repoRoot, humanUntrackedRel), 'utf8'), humanWipMemo, 'Untracked human WIP MUST be preserved');

  const fwEvents = deadPidStore.listEvents(runId).filter((e) => e.kind === 'firewall_block');
  assert.ok(fwEvents.length >= 1);
  const lastFw = JSON.parse(fwEvents[fwEvents.length - 1].payloadJson);
  assert.ok(lastFw.rolledBackPaths.includes(forbiddenIsoCertRel));

  // Restore temporary scratch files before continuing
  writeFileSync(join(repoRoot, sepaLegal1), origSepa1, 'utf8');
  writeFileSync(join(repoRoot, sepaLegal2), origSepa2, 'utf8');
  writeFileSync(join(repoRoot, humanTrackedRel), origAmlRule, 'utf8');
  rmSync(join(repoRoot, 'docs'), { recursive: true, force: true });

  console.log(
    `ISO cert+patch : apply_patch(locked=R4_LOCKED_TEST, cert=R2_NON_GOAL, leafRan=false) | throw rollback=byte-exact(sha256=${origIsoCertSha.slice(0, 12)}) | humanWIP=PRESERVED`,
  );

  // 3c. `dsh-berrycode-parallel` Isolated Worktree Slot on `feature/sepa`!
  const slotPort = serviceB.getWorkspaceSlot();
  const slot = await slotPort.acquireSlot(runId, 'u-sepa-router');
  assert.notEqual(slot.slotPath, repoRoot);
  assert.equal(existsSync(join(slot.slotPath, 'modules/sepa-rails/src/sepa-router.mjs')), true);

  writeFileSync(join(slot.slotPath, 'modules/sepa-rails/src/sepa-router.mjs'), SEPA_ROUTER_V2, 'utf8');
  assert.ok(readFileSync(join(repoRoot, 'modules/sepa-rails/src/sepa-router.mjs'), 'utf8').includes('version: 1'));

  const rejectedSlot = await slotPort.integrateSlot(slot.slotPath, async () => false);
  assert.deepEqual(rejectedSlot, { ok: false });
  assert.ok(readFileSync(join(repoRoot, 'modules/sepa-rails/src/sepa-router.mjs'), 'utf8').includes('version: 1'));

  let verifiedSlotCwd = null;
  const integrated = await slotPort.integrateSlot(slot.slotPath, async (cwd) => {
    verifiedSlotCwd = cwd;
    execFileSync(process.execPath, ['--test', 'modules/sepa-rails/tests/sepa-router.test.mjs'], { cwd, stdio: 'pipe' });
    return true;
  });
  assert.equal(verifiedSlotCwd, slot.slotPath);
  assert.equal(integrated.ok, true);
  assert.match(integrated.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(readFileSync(join(repoRoot, 'modules/sepa-rails/src/sepa-router.mjs'), 'utf8'), SEPA_ROUTER_V2);

  await slot.release();
  assert.equal(existsSync(slot.slotPath), false);
  const wtDir = join(repoRoot, '.git', 'worktrees');
  assert.deepEqual(existsSync(wtDir) ? readdirSync(wtDir) : [], []);

  const subSepa = parseJson(
    await hostB.callTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-sepa-router',
        changedPaths: ['modules/sepa-rails/src/sepa-router.mjs'],
        commitSha: integrated.commitSha,
      },
      execCtxB,
    ),
  );
  assert.equal(subSepa.ok, true, `u-sepa-router submit failed: ${JSON.stringify(subSepa)}`);
  console.log(
    `Parallel slot  : worktree isolated -> bad verify rejected -> integrated SHA=${integrated.commitSha.slice(0, 12)} -> pruned(0 remaining) -> orc-sepa-router PASS`,
  );

  // 3d. Chained `dsh-berrycode-mutator` (`100%` V8 diff coverage!) on `modules/payments-core/src/clearing-guard.mjs`
  assert.equal(parseJson(await hostB.callTool('berry_step', { action: 'claim_unit', unitId: 'u-clearing-guard' }, execCtxB)).ok, true);
  const weakGuardSubmit = parseJson(
    await hostB.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-clearing-guard', changedPaths: ['modules/payments-core/src/clearing-guard.mjs'], checkFlaky: true },
      execCtxB,
    ),
  );
  assert.equal(weakGuardSubmit.ok, false);
  assert.equal(weakGuardSubmit.code, 'ORACLE_FAILED');
  assert.equal(weakGuardSubmit.receipts.length, 1, 'Chained mutator catch must NOT trigger spurious flaky probes');
  assert.equal(weakGuardSubmit.receipts[0].v8DiffCoverage, 1);
  assert.ok(
    weakGuardSubmit.receipts[0].summary.includes('modules/payments-core/src/clearing-guard.mjs:3(>= -> >)'),
    weakGuardSubmit.receipts[0].summary,
  );
  assert.equal(readFileSync(join(repoRoot, 'modules/payments-core/src/clearing-guard.mjs'), 'utf8'), CLEARING_GUARD_INITIAL);

  // Strengthen test via human `/berry amend` -> `berry_plan(amend)` -> `berry_plan(lock_plan)`
  hostB.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostModB.ASSESSMENT_WORKFLOW_SCRIPT);
    return {
      id: 'wf-a3-pin-guard',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'CONTINUE',
        requirementAudit: [
          { reqId: 'REQ-GUARD', status: 'IN_PROGRESS', evidenceRef: 'modules/payments-core/src/clearing-guard.mjs:2', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: false, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  assert.ok(
    (await hostB.runCommand('berry', 'amend "Pin exact >= clearing tier boundary in clearing-guard.test.mjs"', execCtxB)).includes(
      'Human amend token issued',
    ),
  );
  assert.equal(
    parseJson(
      await hostB.callTool(
        'berry_plan',
        {
          action: 'amend',
          newObjective: 'Deliver 1,500-file fintech payments chaos failover with pinned >= clearing tier guard',
          impactedUnitIds: [],
        },
        execCtxB,
      ),
    ).ok,
    true,
  );
  writeFileSync(join(repoRoot, 'modules/payments-core/tests/clearing-guard.test.mjs'), CLEARING_GUARD_STRONG_TEST, 'utf8');
  assert.equal(
    parseJson(
      await hostB.callTool(
        'berry_plan',
        {
          action: 'lock_plan',
          oracles: [
            {
              oracleId: 'orc-clearing-guard',
              reqIds: ['REQ-GUARD'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'modules/payments-core/tests/clearing-guard.test.mjs'],
              lockedTestPaths: ['modules/payments-core/tests/clearing-guard.test.mjs'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        execCtxB,
      ),
    ).ok,
    true,
  );
  assert.equal(parseJson(await hostB.callTool('berry_step', { action: 'claim_unit', unitId: 'u-clearing-guard' }, execCtxB)).ok, true);
  const strongGuardSubmit = parseJson(
    await hostB.callTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-clearing-guard',
        changedPaths: ['modules/payments-core/src/clearing-guard.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
      },
      execCtxB,
    ),
  );
  assert.equal(strongGuardSubmit.ok, true, `Strong clearing-guard submit failed: ${JSON.stringify(strongGuardSubmit)}`);
  assert.equal(strongGuardSubmit.receipts[0].v8DiffCoverage, 1);
  assert.ok(
    strongGuardSubmit.receipts[0].summary.includes('Rung 5 fast_30s mutator: killed 1/1 mutants (0 survived)'),
    strongGuardSubmit.receipts[0].summary,
  );
  assert.equal(Number(queryOracleRow(liveDbPath, runId, 'orc-clearing-guard')?.v8_diff_coverage), 1);
  console.log(
    `Chained Rung-5 : weak=CAUGHT(>= -> >, 1 receipt) -> amend+pin -> PASS | v8DiffCoverage=100% | ${strongGuardSubmit.receipts[0].summary}`,
  );

  // 3e. Flaky 2-Probe Isolation (`SUSPECTED_FLAKE -> ISOLATE_DEBT` vs `FLAKY_REGRESSION -> FIX_RACE`)!
  assert.equal(parseJson(await hostB.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ledger-flake' }, execCtxB)).ok, true);
  assert.equal(
    (await writeViaTool(hostB, repoRoot, 'modules/ledger-posting/src/ledger-recon.mjs', buildRacyLedgerRecon(ledgerRaceCounterPath), execCtxB)).isError,
    false,
  );

  // Case 1: Unrelated stateful Nostro flake -> SUSPECTED_FLAKE -> ISOLATE_DEBT (retry_rung=0 unspent!)
  const flakeSubmit = parseJson(
    await hostB.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ledger-flake', changedPaths: ['modules/ledger-posting/src/ledger-recon.mjs'], checkFlaky: true },
      execCtxB,
    ),
  );
  assert.equal(flakeSubmit.ok, false);
  assert.equal(flakeSubmit.decision, 'ISOLATE_DEBT');
  assert.equal(flakeSubmit.retryRung, 0);
  assert.equal(flakeSubmit.receipts.length, 2);
  assert.equal(flakeSubmit.receipts[0].ok, false);
  assert.equal(flakeSubmit.receipts[1].ok, true);
  assert.equal(queryUnitRow(liveDbPath, runId, 'u-ledger-flake').retry_rung, 0);

  const flakeEv = deadPidStore
    .listEvents(runId)
    .filter((e) => e.kind === 'verification' && e.unitId === 'u-ledger-flake')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(flakeEv?.failureCategory, 'SUSPECTED_FLAKE');
  const flakeDebts = deadPidStore.listLedgerNotes(repoRoot, 'debt').filter((n) => n.noteId.startsWith('flake-'));
  assert.equal(flakeDebts.length, 1);
  const flakeNoteId = flakeDebts[0].noteId;

  // Verify unpacked CLI `debt` immediately sees the active `flake-*` debt note!
  const cliDebtActive = runUnpackedCli(unpackedCliBin, ['debt'], repoRoot, dshHome);
  assert.equal(cliDebtActive.status, 0, cliDebtActive.stderr);
  assert.ok(cliDebtActive.stdout.includes(flakeNoteId), cliDebtActive.stdout);

  // Stabilized re-submit of u-ledger-flake succeeds cleanly
  const flakeStablePass = parseJson(
    await hostB.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ledger-flake', changedPaths: ['modules/ledger-posting/src/ledger-recon.mjs'] },
      execCtxB,
    ),
  );
  assert.equal(flakeStablePass.ok, true);

  // Case 2: Changed-surface race in `ledger-recon.mjs` -> FLAKY_REGRESSION -> FIX_RACE (spends retry_rung=1, no extra flake debt!)
  assert.equal(parseJson(await hostB.callTool('berry_step', { action: 'claim_unit', unitId: 'u-ledger-recon' }, execCtxB)).ok, true);
  const raceSubmit = parseJson(
    await hostB.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ledger-recon', changedPaths: ['modules/ledger-posting/src/ledger-recon.mjs'], checkFlaky: true },
      execCtxB,
    ),
  );
  assert.equal(raceSubmit.ok, false);
  assert.equal(raceSubmit.decision, 'FIX_RACE');
  assert.equal(raceSubmit.retryRung, 1);
  assert.equal(raceSubmit.receipts.length, 2);
  assert.equal(raceSubmit.receipts[0].ok, false);
  assert.equal(raceSubmit.receipts[1].ok, true);
  const raceEv = deadPidStore
    .listEvents(runId)
    .filter((e) => e.kind === 'verification' && e.unitId === 'u-ledger-recon')
    .map((e) => JSON.parse(e.payloadJson))
    .pop();
  assert.equal(raceEv?.failureCategory, 'FLAKY_REGRESSION');
  assert.equal(deadPidStore.listLedgerNotes(repoRoot, 'debt').filter((n) => n.noteId.startsWith('flake-')).length, 1);

  // Fix race cleanly in `ledger-recon.mjs` and submit -> transitions to VERIFYING!
  assert.equal(
    (await writeViaTool(hostB, repoRoot, 'modules/ledger-posting/src/ledger-recon.mjs', LEDGER_RECON_CLEAN, execCtxB)).isError,
    false,
  );
  const reconPass = parseJson(
    await hostB.callTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ledger-recon', changedPaths: ['modules/ledger-posting/src/ledger-recon.mjs'] },
      execCtxB,
    ),
  );
  assert.equal(reconPass.ok, true, `u-ledger-recon submit failed: ${JSON.stringify(reconPass)}`);
  assert.equal(reconPass.state, 'VERIFYING');

  // Retire the active `flake-*` debt note via human `/berry retire-debt` + `berry_recall(retire_debt)`
  assert.ok((await hostB.runCommand('berry', `retire-debt ${flakeNoteId}`, execCtxB)).includes('Human debt-retire token issued'));
  assert.equal(
    parseJson(await hostB.callTool('berry_recall', { action: 'retire_debt', noteId: flakeNoteId }, execCtxB)).ok,
    true,
  );

  // Verify cockpit HTTP telemetry in VERIFYING + read-only Proxy audit + Browser Dock VERIFYING render
  const verHttp = cockpitRoute({ method: 'GET', path: '/api/berrycode.v1/status', query: { sessionId: sessionB } });
  assert.equal(verHttp.status, 200);
  const verHttpBody = JSON.parse(verHttp.body);
  assert.equal(verHttpBody.active, true);
  assert.equal(verHttpBody.summary.state, 'VERIFYING');
  assert.equal(verHttpBody.drawer.progress.percent, 100);
  assert.deepEqual([...cockpitAccessedKeys], ['getActiveRunSummary']);
  assert.ok(cockpitSummaryCalls >= 2);

  const verProj = hostProjector.project({ id: sessionB });
  assert.ok(verProj && verProj.tier === 3 && verProj.state === 'VERIFYING');
  const dockVer = mountedDockReg.render({ sessionId: sessionB, projections: { [unpackedClientMod.PROJECTION_KEY]: verProj } });
  assert.ok(dockVer && dockVer.singleLine === true && dockVer.viewModel.tone === 'verifying');

  console.log(
    `Flaky 2-probe  : unrelated=SUSPECTED_FLAKE(ISOLATE_DEBT, rung=0, debt=${flakeNoteId}) | changed=FLAKY_REGRESSION(FIX_RACE, rung=1) -> fixed+retired`,
  );
  console.log(
    `All 4 plugins  : dsh-berrycode(.tgz) + parallel + mutator(100% V8) + cockpit(GET=200/POST=405/400, proxy=[getActiveRunSummary]) + Dock=VERIFYING`,
  );

  // ==========================================================================
  // Stage 4 — P1–P4 Closeout + Multi-Branch Switch (`feature/sepa` <-> `hotfix/fx`)
  // + Unpacked CLI check/status/debt/export --json --curia + Curia strict +
  // Hidden Ref & Branch Purity Audit
  // ==========================================================================
  stage(
    4,
    'P1-P4 Closeout + Multi-Branch Clean Switch + Unpacked CLI check/status/debt/export --json --curia + Curia strict + Purity Audit',
  );

  // Record architecture ruling for Curia export
  assert.equal(
    parseJson(
      await hostB.callTool(
        'berry_step',
        {
          action: 'record_ruling',
          scopePath: 'modules/sepa-rails/src/sepa-router.mjs',
          title: 'SEPA SCT Inst canonical routing owner',
          summary: 'routeSepaTransfer in modules/sepa-rails/src/sepa-router.mjs is the sole canonical SEPA rail selector.',
        },
        execCtxB,
      ),
    ).ok,
    true,
  );

  // Host-attested P1-P4 final_100pct assessment
  hostB.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostModB.ASSESSMENT_WORKFLOW_SCRIPT);
    hostB.emit('session/event', { type: 'tool/executed', agentId: 'aud-fintech-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    hostB.emit('session/event', { type: 'tool/executed', agentId: 'aud-fintech-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-fintech-29',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: [
          { reqId: 'REQ-SEPA', status: 'VERIFIED_100', evidenceRef: 'modules/sepa-rails/src/sepa-router.mjs:1', gap: '' },
          { reqId: 'REQ-GUARD', status: 'VERIFIED_100', evidenceRef: 'modules/payments-core/src/clearing-guard.mjs:2', gap: '' },
          { reqId: 'REQ-LEDGER-FLAKE', status: 'VERIFIED_100', evidenceRef: 'modules/ledger-posting/src/nostro-tag.mjs:1', gap: '' },
          { reqId: 'REQ-LEDGER-RECON', status: 'VERIFIED_100', evidenceRef: 'modules/ledger-posting/src/ledger-recon.mjs:1', gap: '' },
        ],
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(await hostB.callTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, execCtxB));
  assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  const closeRes = parseJson(
    await hostB.callTool(
      'berry_step',
      {
        action: 'close',
        finalSummary:
          'Demo #29 complete: unborn->1,500-file fintech payments monorepo, dead-PID atomic takeover, all 4 plugins, binary ISO-20022 cert rollback, flaky 2-probe isolation, and unpacked .tgz interop verified.',
      },
      execCtxB,
    ),
  );
  assert.equal(closeRes.ok, true, `berry_step(close) failed: ${JSON.stringify(closeRes)}`);
  assert.equal(closeRes.state, 'IDLE');
  assert.equal(closeRes.outcome, 'completed');

  const idleProj = hostProjector.project({ id: sessionB });
  assert.equal(idleProj, null);
  assert.equal(mountedDockReg.render({ sessionId: sessionB, projections: { [unpackedClientMod.PROJECTION_KEY]: idleProj } }), null);
  assert.equal(coreMod.verifyEventHashChain(deadPidStore.listEvents(runId)).ok, true);
  console.log('P1-P4 closeout : wf-final-100pct-fintech-29 attested | state=IDLE / completed | Dock=IDLE(null) | eventChain=VALID');

  // Commit verified Stage 3 files on `feature/sepa` so post-closeout branch switching is 100% clean
  gitSync(repoRoot, [
    'add',
    'modules/payments-core/tests/clearing-guard.test.mjs',
    'modules/ledger-posting/src/ledger-recon.mjs',
  ]);
  gitSync(repoRoot, ['commit', '-m', 'feat(fintech): finalize pinned clearing guard test and race-free ledger recon']);
  const sepaFinalSha = gitSync(repoRoot, ['rev-parse', 'HEAD']);
  assert.equal(gitSync(repoRoot, ['status', '--porcelain']), '');

  // Clean post-closeout multi-branch switching: `feature/sepa` -> `hotfix/fx` -> `main` -> `feature/sepa`!
  gitSync(repoRoot, ['checkout', 'hotfix/fx']);
  assert.equal(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']), 'hotfix/fx');
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), fxHeadSha);
  assert.ok(readFileSync(join(repoRoot, 'modules/fx-engine/src/fx-spread.mjs'), 'utf8').includes('spreadBps = 10'));
  assert.ok(readFileSync(join(repoRoot, 'modules/sepa-rails/src/sepa-router.mjs'), 'utf8').includes('version: 1'));

  // Run unpacked CLI `check` & `rollback` crash-ref isolation probe on `hotfix/fx`!
  const fxCheck = runUnpackedCli(unpackedCliBin, ['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(fxCheck.status, 0, `hotfix/fx CLI check failed:\n${fxCheck.stdout}\n${fxCheck.stderr}`);
  writeFileSync(join(repoRoot, 'modules/fx-engine/src/fx-spread.mjs'), `${FX_SPREAD_HOTFIX}// temp hotfix probe\n`, 'utf8');
  const fxRollback = runUnpackedCli(unpackedCliBin, ['rollback', 'run-hotfix-fx-probe'], repoRoot, dshHome);
  assert.equal(fxRollback.status, 0, `hotfix/fx CLI rollback failed:\n${fxRollback.stdout}\n${fxRollback.stderr}`);
  assert.ok(fxRollback.stdout.includes('crashRef=refs/berrycode/crash/run-hotfix-fx-probe/'), fxRollback.stdout);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), fxHeadSha, 'hotfix/fx rollback must NOT move HEAD');
  gitSync(repoRoot, ['checkout', '--', 'modules/fx-engine/src/fx-spread.mjs']);
  assert.equal(gitSync(repoRoot, ['status', '--porcelain']), '');

  // Switch cleanly to `main` and back to `feature/sepa`
  gitSync(repoRoot, ['checkout', 'main']);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), mainHeadSha);
  gitSync(repoRoot, ['checkout', 'feature/sepa']);
  assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), sepaFinalSha);
  assert.equal(gitSync(repoRoot, ['status', '--porcelain']), '');
  console.log('Branch switch  : feature/sepa -> hotfix/fx (check=PASS + isolated crashRef) -> main -> feature/sepa | clean=100%');

  // Unpacked standalone CLI suite (`check` / `status` / `debt` / `export --json --curia`)!
  const cliCheck = runUnpackedCli(unpackedCliBin, ['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
  assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
  assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
  assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);

  const cliStatus = runUnpackedCli(unpackedCliBin, ['status'], repoRoot, dshHome);
  assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
  assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

  const cliDebtClean = runUnpackedCli(unpackedCliBin, ['debt'], repoRoot, dshHome);
  assert.equal(cliDebtClean.status, 0, `CLI debt failed:\n${cliDebtClean.stdout}\n${cliDebtClean.stderr}`);
  assert.ok(cliDebtClean.stdout.includes('No active debt ledger'), cliDebtClean.stdout);

  const cliExport = runUnpackedCli(unpackedCliBin, ['export', '--run', runId, '--json', '--curia'], repoRoot, dshHome);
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
  assert.equal(exportedPayload.oracles.length, 4);

  // Real Curia `check-docs.mjs --strict` (0 warnings!)
  const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
  mkdirSync(dirname(checkDocsDst), { recursive: true });
  copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
  const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
  assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
  assert.equal(checkDocs.stderr.trim(), '');

  // Detach all 3 optional extensions cleanly
  disposeMutator();
  cockpitHandle.dispose();
  disposeParallel();
  assert.deepEqual(serviceB.getVerifiers(), []);
  assert.equal(serviceB.getWorkspaceSlot(), null);
  assert.equal(hostB.routes.has('/api/berrycode.v1/status'), false);
  assert.deepEqual(existsSync(slotsDir) ? readdirSync(slotsDir) : [], []);

  // Final Hidden Ref & Branch Purity Audit
  const finalBranches = listLocalBranches(repoRoot);
  const hiddenCrashRefs = listHiddenCrashRefs(repoRoot);
  assert.deepEqual(finalBranches, ['feature/sepa', 'hotfix/fx', 'main']);
  assert.equal(finalBranches.some((b) => b.includes('berrycode') || b.includes('crash')), false);
  assert.ok(hiddenCrashRefs.length >= 2, `Expected >= 2 hidden crash refs, got ${hiddenCrashRefs.length}`);
  assert.ok(hiddenCrashRefs.some((r) => r.refName.startsWith(`refs/berrycode/crash/${runId}/`)));
  assert.ok(hiddenCrashRefs.some((r) => r.refName.startsWith('refs/berrycode/crash/run-hotfix-fx-probe/')));
  for (const r of hiddenCrashRefs) {
    assert.match(r.sha, /^[0-9a-f]{40}$/);
  }

  const sqliteInRepo = listMatchingFiles(
    repoRoot,
    (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
  );
  assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);

  const leakedAux = readdirSync(tmpdir()).filter(
    (f) => (f.startsWith('berry-mutator-') || f.startsWith('berry-slot-')) && !tmpBeforeAux.has(f),
  );
  assert.deepEqual(leakedAux, [], `Leaked auxiliary temp dirs: ${leakedAux.join(', ')}`);

  console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS');
  console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
  console.log(`CLI debt       : active=[${flakeNoteId}] -> post-retire=No active debt ledger`);
  console.log(`CLI export     : exit=0 | eventChainValid=true | oracles=${exportedPayload.oracles.length} | curia=repoRoot/.agents`);
  console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
  console.log(
    `Purity audit   : branches=[${finalBranches.join(', ')}] | hiddenCrashRefs=${hiddenCrashRefs.length}(invisible to git branch --list) | sqliteInRepo=0 | leakedAuxDirs=0 | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | ${trackedFiles.length} files | O(dirty)=${medianDirtyMs.toFixed(1)}ms | unborn->1500+3 branches | dead-PID takeover=PASS | 4/4 plugins + binary ISO cert + flaky 2-probe | unpacked .tgz host<->CLI=PASS | Curia 0 warnings | zero repo pollution | proves=payments failover survives dead PIDs and flaky probes`,
  );
} finally {
  try { extraStoreHandle?.close(); } catch { /* ignore */ }
  try { disposeMutator?.(); } catch { /* ignore */ }
  try { cockpitHandle?.dispose(); } catch { /* ignore */ }
  try { disposeParallel?.(); } catch { /* ignore */ }
  try { hostA?.dispose(); } catch { /* ignore */ }
  try { hostB?.dispose(); } catch { /* ignore */ }
  if (lastHostMod) {
    const map = globalThis[lastHostMod.HMR_RETAINER_SYMBOL];
    const bucket = map?.get(lastHostMod.name);
    bucket?.state?.disposeAllStores();
    map?.delete(lastHostMod.name);
  }
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
