#!/usr/bin/env node
/**
 * Large-Project Demo #42:
 * 30,000-File 60-Service Global Logistics & Supply-Chain Monorepo
 * (1,800,000 Layer-File Pairs + Single-Stream `git fast-import` Seeding + Real `git gc --quiet` Packed Objects + Real Linked `git worktree` (`wt-routing`)
 * at 30,000-File Scale Sharing ONE External `state.db` + Dual-Worktree Polyglot Execution:
 * Main T3 `node --test` V8 100% + `wt-routing` T2 Go `go test -json` + Python `unittest` +
 * 30k Non-Destructive Crash Recovery + Deep Nested CLI + Curia Strict).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + linked worktree + external
 * `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-global-logistics-30k-scale-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';

const execFileAsync = promisify(execFile);

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const SERVICE_COUNT = 60;
const FILES_PER_SERVICE = 500; // 60 x 500 = 30,000 real tracked global logistics files!
const TOTAL_LOGISTICS_FILES = SERVICE_COUNT * FILES_PER_SERVICE;
const LAYER_FILE_PAIRS = TOTAL_LOGISTICS_FILES * SERVICE_COUNT; // 1,800,000 layer-file pairs!
const DIRTY_TSC_SERVICES = ['svc-01', 'svc-30', 'svc-60'];
const REUSE_CATALOG_MAX_BYTES = 1200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_LOGISTICS_CUSTOMS_SECRET = ['sk', 'proj', 'GlobalLogisticsKey8462917350'].join('-');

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
  assert.ok(existsSync(TSC_BIN), `Missing workspace TypeScript compiler: ${TSC_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo42=${tag}-${++importSeq}-${Date.now()}`);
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

function gitSync(cwd, args, extraEnv = {}, timeout = 120_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  }).trim();
}

async function gitAsync(cwd, args, extraEnv = {}, timeout = 120_000) {
  const { stdout } = await execFileAsync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  });
  return stdout.trim();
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

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 45_000) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
  });
}

// ============================================================================
// 60-Service Global Logistics & Supply-Chain Monorepo Templates
// ============================================================================

const LOGISTICS_SERVICES = Array.from({ length: SERVICE_COUNT }, (_, idx) => `svc-${String(idx + 1).padStart(2, '0')}`);

function buildArchManifestYaml() {
  const lines = [
    '# 60-Layer Global Logistics & Supply-Chain Monorepo Architecture Manifest (1,800,000 Layer-File Pairs)',
    'layers:',
  ];
  for (let i = 0; i < LOGISTICS_SERVICES.length; i += 1) {
    const svc = LOGISTICS_SERVICES[i];
    const forbidden = LOGISTICS_SERVICES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${svc}`);
    lines.push(`    globs: ["logistics/${svc}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeLogisticsRouteDigest: logistics/svc-60/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  logistics/svc-60/src/unit.mjs: [computeLogisticsRouteDigest]');
  return `${lines.join('\n')}\n`;
}

function makeServiceTsconfig() {
  return `${JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['src/**/*.ts'],
    },
    null,
    2,
  )}\n`;
}

function makeLogisticsIndexTs(svcNum, svcName, extraComment = '') {
  const id = String(svcNum).padStart(2, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @global-logistics/${svcName}`,
    'export interface ShipmentManifestShard {',
    '  readonly corridorPartition: number;',
    '  readonly serviceCode: string;',
    '  readonly containerSlots: number;',
    '}',
    '',
    `export type Svc${id}LogisticsShard = ShipmentManifestShard;`,
    '',
    `export const SVC_${id}_CORRIDOR_TIER = ${svcNum};`,
    '',
    `export function createSvc${id}LogisticsShard(containerSlots: number): Svc${id}LogisticsShard {`,
    `  return { corridorPartition: ${svcNum}, serviceCode: '${svcName}', containerSlots };`,
    '}',
    '',
    `export function estimateSvc${id}TransitCost(shard: Svc${id}LogisticsShard, legCount: number): number {`,
    '  return shard.containerSlots * legCount + shard.corridorPartition;',
    '}',
    '',
  ].join('\n');
}

function makeSvc60BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in logistics/svc-60/src/index.ts (#60 alphabetically)',
    'export interface ShipmentManifestShard {',
    '  readonly corridorPartition: number;',
    '  readonly serviceCode: string;',
    '  readonly containerSlots: number;',
    '}',
    '',
    'export type Svc60LogisticsShard = ShipmentManifestShard;',
    '',
    'export const SVC_60_CORRIDOR_TIER = 60;',
    '',
    'export function createSvc60LogisticsShard(containerSlots: number): Svc60LogisticsShard {',
    "  const invalidCorridor: number = 'logistics-corridor-60-type-mismatch';",
    "  return { corridorPartition: invalidCorridor, serviceCode: 'svc-60', containerSlots };",
    '}',
    '',
    'export function estimateSvc60TransitCost(shard: Svc60LogisticsShard, legCount: number): number {',
    '  return shard.containerSlots * legCount + shard.corridorPartition;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(svcNum) {
  const id = String(svcNum).padStart(2, '0');
  if (svcNum === 60) {
    return [
      'export function computeLogisticsRouteDigest(corridorId, activeContainers = 60) {',
      '  return `stub:${activeContainers}:${String(corridorId)}`;',
      '}',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 30 || svcNum === 59) {
    return `export function computeSvc${id}Score() { return -1; }\n`;
  }
  return [
    `export function computeSvc${id}Score(input) {`,
    `  return Number(input) + ${svcNum};`,
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitTestMjs(svcNum) {
  const id = String(svcNum).padStart(2, '0');
  if (svcNum === 60) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeLogisticsRouteDigest } from '../src/unit.mjs';",
      '',
      "test('computeLogisticsRouteDigest aggregates svc-59 score and validates corridor bounds', () => {",
      "  assert.equal(computeLogisticsRouteDigest('pacific-lane'), 'logistics-60:PACIFIC-LANE:4130');",
      "  assert.equal(computeLogisticsRouteDigest('atlantic-lane', 10), 'logistics-60:ATLANTIC-LANE:1180');",
      "  assert.throws(() => computeLogisticsRouteDigest('   ', 10), RangeError);",
      "  assert.throws(() => computeLogisticsRouteDigest('pacific-lane', 0), RangeError);",
      "  assert.throws(() => computeLogisticsRouteDigest('pacific-lane', Number.NaN), TypeError);",
      '});',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 30 || svcNum === 59) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { computeSvc${id}Score } from '../src/unit.mjs';`,
      '',
      `test('computeSvc${id}Score computes verified Global Logistics ${id} corridor score', () => {`,
      `  assert.equal(computeSvc${id}Score(10), ${10 * svcNum + svcNum * 10});`,
      `  assert.equal(computeSvc${id}Score(0), ${svcNum * 10});`,
      `  assert.throws(() => computeSvc${id}Score(Number.NaN), TypeError);`,
      '});',
      '',
    ].join('\n');
  }
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { computeSvc${id}Score } from '../src/unit.mjs';`,
    '',
    `test('computeSvc${id}Score executes logistics corridor ${id} formula', () => {`,
    `  assert.equal(computeSvc${id}Score(10), ${10 + svcNum});`,
    '});',
    '',
  ].join('\n');
}

function makeLogisticsUnitImpl(svcNum) {
  const id = String(svcNum).padStart(2, '0');
  if (svcNum === 60) {
    return [
      "import { computeSvc59Score } from '../../svc-59/src/unit.mjs';",
      '',
      'export function computeLogisticsRouteDigest(corridorId, activeContainers = 60) {',
      '  const normalized = String(corridorId).trim().toUpperCase();',
      '  if (!normalized || activeContainers <= 0) {',
      "    throw new RangeError('corridorId and positive activeContainers are required');",
      '  }',
      '  const upstream = computeSvc59Score(activeContainers);',
      '  return `logistics-60:${normalized}:${upstream}`;',
      '}',
      '',
    ].join('\n');
  }
  return [
    `export function computeSvc${id}Score(input) {`,
    '  const n = Number(input);',
    "  if (!Number.isFinite(n)) throw new TypeError('input must be finite');",
    `  return n * ${svcNum} + ${svcNum * 10};`,
    '}',
    '',
  ].join('\n');
}

// --- Real Go Freight Route Solver (`go test -json ./...` in wt-routing T2) ---
const GO_ROUTE_SOLVER_STUB = [
  'package solver',
  '',
  'type RouteLeg struct {',
  '\tLaneID      string',
  '\tDistanceKm  int',
  '\tCustomsWait int',
  '}',
  '',
  'func ComputeRouteCost(distanceKm, customsWait int) int {',
  '\treturn -1',
  '}',
  '',
  'func SelectBestLane(maxCost int, legs []RouteLeg) (string, bool) {',
  '\treturn "", false',
  '}',
  '',
].join('\n');

const GO_ROUTE_SOLVER_IMPL = [
  'package solver',
  '',
  'type RouteLeg struct {',
  '\tLaneID      string',
  '\tDistanceKm  int',
  '\tCustomsWait int',
  '}',
  '',
  'func ComputeRouteCost(distanceKm, customsWait int) int {',
  '\tif distanceKm <= 0 || customsWait < 0 {',
  '\t\treturn 0',
  '\t}',
  '\treturn distanceKm*10 + customsWait*25',
  '}',
  '',
  'func SelectBestLane(maxCost int, legs []RouteLeg) (string, bool) {',
  '\tif maxCost <= 0 {',
  '\t\treturn "", false',
  '\t}',
  '\tbestID := ""',
  '\tbestCost := 1 << 30',
  '\tfound := false',
  '\tfor _, leg := range legs {',
  '\t\tif leg.DistanceKm <= 0 || leg.CustomsWait < 0 {',
  '\t\t\tcontinue',
  '\t\t}',
  '\t\tcost := ComputeRouteCost(leg.DistanceKm, leg.CustomsWait)',
  '\t\tif cost > maxCost {',
  '\t\t\tcontinue',
  '\t\t}',
  '\t\tif !found || cost < bestCost || (cost == bestCost && leg.LaneID < bestID) {',
  '\t\t\tbestID = leg.LaneID',
  '\t\t\tbestCost = cost',
  '\t\t\tfound = true',
  '\t\t}',
  '\t}',
  '\treturn bestID, found',
  '}',
  '',
].join('\n');

const GO_ROUTE_SOLVER_TEST = [
  'package solver',
  '',
  'import "testing"',
  '',
  'func TestComputeRouteCost(t *testing.T) {',
  '\tif got := ComputeRouteCost(420, 8); got != 4400 {',
  '\t\tt.Fatalf("expected 4400, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestSelectBestLaneUsesLexTieBreak(t *testing.T) {',
  '\tlegs := []RouteLeg{',
  '\t\t{LaneID: "lane-rotterdam", DistanceKm: 300, CustomsWait: 4},',
  '\t\t{LaneID: "lane-antwerp", DistanceKm: 300, CustomsWait: 4},',
  '\t\t{LaneID: "lane-slow", DistanceKm: 900, CustomsWait: 20},',
  '\t}',
  '\tid, ok := SelectBestLane(5000, legs)',
  '\tif !ok || id != "lane-antwerp" {',
  '\t\tt.Fatalf("expected lane-antwerp, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
  'func TestSelectBestLaneRejectsOverBudget(t *testing.T) {',
  '\tlegs := []RouteLeg{{LaneID: "lane-expensive", DistanceKm: 800, CustomsWait: 10}}',
  '\tif id, ok := SelectBestLane(2000, legs); ok || id != "" {',
  '\t\tt.Fatalf("expected rejection, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Real Python Customs & Tariff Policy (`python3 -m unittest` in wt-routing T2) ---
const PY_CUSTOMS_POLICY_STUB = [
  'def classify_shipment(hs_code: str, embargoed_codes: set[str], max_weight_kg: int = 24000, weight_kg: int = 1000) -> str:',
  '    return "UNKNOWN"',
  '',
  'def is_valid_container_seal(seal: str) -> bool:',
  '    return False',
  '',
].join('\n');

const PY_CUSTOMS_POLICY_IMPL = [
  'def classify_shipment(hs_code: str, embargoed_codes: set[str], max_weight_kg: int = 24000, weight_kg: int = 1000) -> str:',
  '    cleaned = hs_code.strip().upper()',
  '    if not cleaned:',
  '        raise ValueError("hs_code must be non-empty")',
  '    if weight_kg <= 0 or weight_kg > max_weight_kg:',
  '        return "HOLD_OVERWEIGHT"',
  '    if cleaned in {code.upper() for code in embargoed_codes}:',
  '        return "EMBARGOED"',
  '    return "CLEAR"',
  '',
  '',
  'def is_valid_container_seal(seal: str) -> bool:',
  '    if not seal.startswith("SL_") or len(seal) < 6 or len(seal) > 32:',
  '        return False',
  '    body = seal[3:]',
  '    return all(ch.isalnum() or ch in {"_", "-"} for ch in body)',
  '',
].join('\n');

const PY_CUSTOMS_POLICY_TEST = [
  'import unittest',
  'from policy import classify_shipment, is_valid_container_seal',
  '',
  '',
  'class TestCustomsTariffPolicy(unittest.TestCase):',
  '    def test_embargoed_hs_code_rejected(self):',
  '        self.assertEqual(classify_shipment("HS-9301", {"HS-9301"}), "EMBARGOED")',
  '',
  '    def test_overweight_and_clear_states(self):',
  '        self.assertEqual(classify_shipment("HS-8471", set(), max_weight_kg=10000, weight_kg=15000), "HOLD_OVERWEIGHT")',
  '        self.assertEqual(classify_shipment("HS-8471", {"HS-9301"}, weight_kg=4500), "CLEAR")',
  '',
  '    def test_container_seal_and_empty_hs_code_validation(self):',
  '        self.assertTrue(is_valid_container_seal("SL_apac_svc-60"))',
  '        self.assertFalse(is_valid_container_seal("bad-seal"))',
  '        with self.assertRaises(ValueError):',
  '            classify_shipment("   ", set())',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// ULTRA-FAST `git fast-import` 30,000-File Seeding + `git checkout -f HEAD` +
// `git gc --quiet` + Linked Worktree (`wt-routing`)
// ============================================================================

async function seedViaGitFastImport(mainRepo, entries, sharedTsconfig) {
  const proc = spawn('git', ['-c', 'gc.auto=0', 'fast-import', '--quiet'], {
    cwd: mainRepo,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const exitPromise = new Promise((resolveExit, rejectExit) => {
    proc.on('error', rejectExit);
    proc.on('close', (code) => {
      if (code === 0) resolveExit();
      else rejectExit(new Error(`git fast-import failed (exit ${code}): ${stderr.trim()}`));
    });
  });

  let bufParts = [];
  let bufBytes = 0;

  const flush = async () => {
    if (bufParts.length === 0) return;
    const payload = bufParts.join('');
    bufParts = [];
    bufBytes = 0;
    if (!proc.stdin.write(payload, 'utf8')) {
      await new Promise((r) => proc.stdin.once('drain', r));
    }
  };

  const pushStr = async (str) => {
    bufParts.push(str);
    bufBytes += Buffer.byteLength(str, 'utf8');
    if (bufBytes >= FAST_IMPORT_FLUSH_BYTES) {
      await flush();
    }
  };

  const pushInlineFile = async (relPath, content) => {
    const byteLen = Buffer.byteLength(content, 'utf8');
    await pushStr(`M 100644 inline ${relPath}\ndata ${byteLen}\n${content}\n`);
  };

  // Mark :1 = shared tsconfig.json blob reused across all 60 services!
  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  const commitMsg = 'feat(logistics): seed 30,000-file 60-service global logistics & supply-chain monorepo';
  const commitMsgBytes = Buffer.byteLength(commitMsg, 'utf8');
  await pushStr(
    [
      'commit refs/heads/main',
      'mark :2',
      'author Global Logistics Release <release@global-logistics.local> 1764500000 +0000',
      'committer Global Logistics Release <release@global-logistics.local> 1764500000 +0000',
      `data ${commitMsgBytes}`,
      commitMsg,
      '',
    ].join('\n'),
  );

  for (const [relPath, content] of entries) {
    if (content === sharedTsconfig) {
      await pushStr(`M 100644 :1 ${relPath}\n`);
    } else {
      await pushInlineFile(relPath, content);
    }
  }

  await pushStr('\ndone\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

async function createGlobalLogistics30kSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-logistics-30k-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const wtRouting = join(root, 'wt-routing');
    const dshHome = join(root, 'dsh-home');

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    const seedEntries = [
      ['.gitignore', ['node_modules/', 'dist/', 'logistics/*/dist/', '__pycache__/', '*.pyc', '.env.local', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          {
            name: 'global-logistics-30k-monorepo',
            private: true,
            type: 'module',
            workspaces: ['logistics/*'],
          },
          null,
          2,
        )}\n`,
      ],
      [
        'README.md',
        '# Global Logistics & Supply-Chain Monorepo (30,000 Files / 60 Services / 1,800,000 Layer-File Pairs / Packed `git gc` / Linked `git worktree`)\n\n60 logistics services (`logistics/svc-01` .. `logistics/svc-60`) x 500 tracked files = 30,000 real tracked files, 60 separate `tsconfig.json`s (no root `tsconfig.json`), 60-layer `.berrycode/arch-manifest.yaml` (1,800,000 layer-file pairs), real `git gc --quiet` packed object store, linked `git worktree` (`wt-routing`), plus Go route solver and Python customs policy services.\n',
      ],
      [
        'docs/GLOBAL_LOGISTICS_ARCH.md',
        [
          '# Global Logistics & Supply-Chain Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-11-30',
          'Version: 7.0.0',
          '',
          'Strict 60-layer unidirectional Global Logistics & Supply-Chain DAG (`logistics/svc-01` through `logistics/svc-60`) verified across 30,000 packed tracked files (1,800,000 layer-file pairs), linked `wt-routing` worktree sharing one external `state.db`, TypeScript route digest (`logistics/svc-60/src/unit.mjs` with 100% V8 diff coverage), Go freight route solver, and Python customs tariff policy engine.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml()],
      [
        '.berrycode/specs/logistics-supply-chain-contract.md',
        [
          '# Global Logistics & Supply-Chain 60-Layer Contract',
          '',
          '- Lower logistics services (`svc-01..svc-59`) must never import from higher services (single-line or multi-line).',
          '- `computeLogisticsRouteDigest` is canonically owned by `logistics/svc-60/src/unit.mjs`.',
          '- Every logistics service maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
          '- Packed object storage (`git gc --quiet`) and linked worktrees (`wt-routing`) share a single external `state.db`.',
          '',
        ].join('\n'),
      ],
      // Go Freight Route Solver (`go test -json ./...` in wt-routing T2)
      ['services/route-solver-go/go.mod', 'module example.com/logistics/routesolver\n\ngo 1.21\n'],
      ['services/route-solver-go/solver/solver.go', GO_ROUTE_SOLVER_STUB],
      ['services/route-solver-go/solver/solver_test.go', GO_ROUTE_SOLVER_TEST],
      // Python Customs & Tariff Policy (`python3 -m unittest` in wt-routing T2)
      ['services/customs-policy-py/pyproject.toml', '[project]\nname = "logistics-customs-policy"\nversion = "0.1.0"\n'],
      ['services/customs-policy-py/policy.py', PY_CUSTOMS_POLICY_STUB],
      ['services/customs-policy-py/tests/test_policy.py', PY_CUSTOMS_POLICY_TEST],
    ];

    const sharedTsconfig = makeServiceTsconfig();
    for (let s = 0; s < LOGISTICS_SERVICES.length; s += 1) {
      const svcNum = s + 1;
      const id = String(svcNum).padStart(2, '0');
      const svc = LOGISTICS_SERVICES[s];

      const svcEntries = [
        [
          `logistics/${svc}/package.json`,
          `${JSON.stringify({ name: `@global-logistics/${svc}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
        ],
        [`logistics/${svc}/tsconfig.json`, sharedTsconfig],
        [`logistics/${svc}/src/index.ts`, makeLogisticsIndexTs(svcNum, svc)],
        [`logistics/${svc}/src/unit.mjs`, makeDefaultUnitMjs(svcNum)],
        [`logistics/${svc}/tests/unit.test.mjs`, makeDefaultUnitTestMjs(svcNum)],
      ];

      const handlerCount = FILES_PER_SERVICE - svcEntries.length; // 495 per service
      for (let h = 1; h <= handlerCount; h += 1) {
        const hStr = String(h).padStart(3, '0');
        const opCode = svcNum * 1000 + h;
        svcEntries.push([
          `logistics/${svc}/src/handlers/handler-${hStr}.ts`,
          `import type { ShipmentManifestShard } from '../index.js';\nexport const LOGISTICS_SVC_${id}_HANDLER_${hStr}_ID = ${opCode};\nexport function handleLogisticsDispatch${id}_${hStr}(shard: ShipmentManifestShard, legs: number): number { return shard.corridorPartition + legs + ${opCode}; }\n`,
        ]);
      }

      assert.equal(svcEntries.length, FILES_PER_SERVICE, `Expected ${FILES_PER_SERVICE} files in logistics/${svc}`);
      for (const entry of svcEntries) seedEntries.push(entry);
    }

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Global Logistics Release']);
    gitSync(mainRepo, ['config', 'user.email', 'release@global-logistics.local']);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);

    // CRITICAL SPEED TECHNIQUE: Stream ALL 30,012 real tracked files via a single `git fast-import`!
    const tFastImport0 = performance.now();
    await seedViaGitFastImport(mainRepo, seedEntries, sharedTsconfig);
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    // Materialize all 30,012 files into working tree + index via `git checkout -f HEAD`
    const tCheckout0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', 'checkout', '-f', '-q', 'HEAD'], {}, 180_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    // Pack ALL 30,000+ objects AND refs via REAL `git gc --quiet`!
    const tGc0 = performance.now();
    gitSync(mainRepo, ['gc', '--quiet'], {}, 150_000);
    const gitGcMs = Math.round(performance.now() - tGc0);

    // Create REAL linked git worktree (`wt-routing`) from the 30,000-file packed object store
    // + one-time `git update-index --refresh` (after racy-git 1s window) so BOTH stat caches are warm!
    const tWt0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', 'worktree', 'add', '-q', '-b', 'routing/canary', wtRouting], {}, 120_000);
    await new Promise((r) => setTimeout(r, 1050));
    await Promise.all([
      gitAsync(mainRepo, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
      gitAsync(wtRouting, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
    ]);
    const wtMs = Math.round(performance.now() - tWt0);

    // Wire gitignored node_modules/.bin/tsc symlink in BOTH worktrees
    for (const checkout of [mainRepo, wtRouting]) {
      const binDir = join(checkout, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(TSC_BIN, join(binDir, 'tsc'));
    }

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      mainRepo,
      wtRouting,
      dshHome,
      seedMs,
      fastImportMs,
      checkoutMs,
      wtMs,
      gitGcMs,
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Independent Isolated Compiled DSH Host Runtime Harness (1 per worktree!)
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
// Main Live Execution (30,000-File 60-Service Global Logistics Monorepo)
// ============================================================================

verifyBuiltBundles();
const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
const {
  GitWorkspaceEngine,
  detectNativeAnalyzers,
  execHardenedGit,
  inspectGitHead,
  listDirtyPaths,
  recoverCrashNonDestructively,
  resolveExternalDbPath,
  runArchFitnessCheck,
  runDiffGuard,
  runNativeAnalyzers,
  verifyGitControlPlane,
} = await import(pathToFileURL(ENGINES_ENTRY).href);

let sandbox = null;
const hosts = [];
const exposedBugs = [];
let worktreeRemoved = false;

try {
  sandbox = await createGlobalLogistics30kSandbox();
  const { mainRepo, wtRouting, dshHome, seedMs, fastImportMs, checkoutMs, wtMs, gitGcMs } = sandbox;

  console.log(
    'Large-Project Demo #42: 30,000-File 60-Service Global Logistics & Supply-Chain Monorepo (1,800,000 Layer-File Pairs + Real git gc Packed Objects + Linked git worktree wt-routing)',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Worktree  : ${wtRouting}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 30,000-File `git gc` Packed Repo + Linked Worktree Scale Benchmark
  // ==========================================================================
  stage(1, '30,000-File git gc Packed Repo + Linked Worktree Scale Benchmark');

  const trackedLogisticsFiles = gitSync(mainRepo, ['ls-files', 'logistics']).split('\n').filter(Boolean);
  assert.equal(
    trackedLogisticsFiles.length,
    TOTAL_LOGISTICS_FILES,
    `Expected 30,000 tracked logistics files, got ${trackedLogisticsFiles.length}`,
  );
  const trackedTotal = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean).length;
  assert.equal(existsSync(join(mainRepo, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const svcTsconfigs = LOGISTICS_SERVICES.filter((s) => existsSync(join(mainRepo, `logistics/${s}/tsconfig.json`)));
  assert.equal(svcTsconfigs.length, SERVICE_COUNT, `Expected 60 separate tsconfig.json files, got ${svcTsconfigs.length}`);

  // Verify real `git gc --quiet` packed objects + packed-refs!
  const packDir = join(mainRepo, '.git', 'objects', 'pack');
  assert.equal(existsSync(packDir), true, 'Expected .git/objects/pack directory after git gc');
  const packEntries = readdirSync(packDir);
  const packFiles = packEntries.filter((f) => f.endsWith('.pack'));
  const idxFiles = packEntries.filter((f) => f.endsWith('.idx'));
  assert.ok(packFiles.length >= 1, `Expected >= 1 .pack file after git gc, got: ${packEntries.join(', ')}`);
  assert.ok(idxFiles.length >= 1, `Expected >= 1 .idx file after git gc, got: ${packEntries.join(', ')}`);
  const packBytes = packFiles.reduce((acc, f) => acc + statSync(join(packDir, f)).size, 0);
  const packedRefsExists = existsSync(join(mainRepo, '.git', 'packed-refs'));

  // Verify inspectGitHead resolves packed-refs and identical commonDir across main-repo & wt-routing!
  const headShaMain = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const headShaWt = gitSync(wtRouting, ['rev-parse', 'HEAD']);
  assert.equal(headShaMain, headShaWt);
  const hiMain = inspectGitHead(mainRepo);
  const hiWt = inspectGitHead(wtRouting);
  assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
  assert.equal(hiWt.ok, true, `inspectGitHead(wtRouting) failed: ${hiWt.ok ? '' : hiWt.detail}`);
  assert.equal(hiMain.headOid, headShaMain, `inspectGitHead(mainRepo) headOid mismatch: ${hiMain.headOid} vs ${headShaMain}`);
  assert.equal(hiWt.headOid, headShaWt, `inspectGitHead(wtRouting) headOid mismatch: ${hiWt.headOid} vs ${headShaWt}`);
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiWt.commonDir), 'main-repo and wt-routing must share identical commonDir');

  // Verify linked worktree + shared external state.db via --git-common-dir
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtRouting, '.git')).isFile(), true);
  const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtList.length, 2, `Expected 2 active worktrees, got ${wtList.length}`);
  assert.ok(wtList.includes(mainRepo) && wtList.includes(wtRouting));

  const [revMain, revRouting] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtRouting, ['rev-parse', '--git-common-dir']),
  ]);
  assert.equal(revMain.exitCode, 0);
  assert.equal(revRouting.exitCode, 0);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbRouting = resolveExternalDbPath(resolve(wtRouting, revRouting.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbRouting.dbPath, 'main-repo and wt-routing MUST resolve identical external state.db');
  assert.equal(dbMain.repoHash, dbRouting.repoHash);
  const sharedDbPath = dbMain.dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared state.db under DSH_HOME, got ${sharedDbPath}`);

  // 1a. Pure-Node scanIndexClean inside verifyGitControlPlane on 30,000 tracked files (< 500ms health ceiling, 0 ENOBUFS!)
  const cpMainSamples = [];
  const cpWtSamples = [];
  for (let i = 0; i < 5; i += 1) {
    const tM = performance.now();
    const cpM = await verifyGitControlPlane(mainRepo);
    cpMainSamples.push(performance.now() - tM);
    assert.equal(cpM.ok, true, `verifyGitControlPlane failed on main-repo (30k): ${cpM.detail}`);
    assert.match(cpM.digest, /^[0-9a-f]{64}$/);

    const tW = performance.now();
    const cpW = await verifyGitControlPlane(wtRouting);
    cpWtSamples.push(performance.now() - tW);
    assert.equal(cpW.ok, true, `verifyGitControlPlane failed on wt-routing (30k): ${cpW.detail}`);
    assert.match(cpW.digest, /^[0-9a-f]{64}$/);
  }
  const cpMainFirstMs = cpMainSamples[0];
  const cpMainMedianMs = median(cpMainSamples);
  const cpWtMedianMs = median(cpWtSamples);
  if (cpMainFirstMs >= machineBudget(500) || cpWtSamples[0] >= machineBudget(500)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:131,187 verifyGitControlPlane() first-call reached >= 60ms on ${trackedTotal} packed files (mainFirst=${cpMainFirstMs.toFixed(1)}ms, wtFirst=${cpWtSamples[0].toFixed(1)}ms).`,
    );
  }
  assert.ok(
    cpMainMedianMs < machineBudget(500),
    `Expected pure-Node scanIndexClean verifyGitControlPlane < 500ms on 30,000 files (main), got median=${cpMainMedianMs.toFixed(1)}ms`,
  );
  assert.ok(
    cpWtMedianMs < machineBudget(500),
    `Expected pure-Node scanIndexClean verifyGitControlPlane < 500ms on 30,000 files (wt-routing), got median=${cpWtMedianMs.toFixed(1)}ms`,
  );

  // 1b. Clean initial status on BOTH 30k packed worktrees
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean packed main-repo');
  assert.deepEqual(await listDirtyPaths(wtRouting), [], 'Expected clean packed wt-routing');

  // 1c. O(dirty) capture + reconcile benchmark across 30,000 real packed tracked files (< 1,500ms median on BOTH!)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'logistics/svc-01/src/handlers/handler-001.ts';
  const benchOrig = readFileSync(join(mainRepo, benchRel), 'utf8');
  const runDirtyCycle = async (targetRepo, tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(targetRepo, ['logistics/svc-01/tests/unit.test.mjs']);
    writeFileSync(join(targetRepo, benchRel), `${benchOrig}// bench30k:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot: targetRepo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['logistics/svc-01/src/**'],
      lockedPaths: ['logistics/svc-01/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected 30k benchmark cycle ok on ${targetRepo}, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  const coldDirtyMs = await runDirtyCycle(mainRepo, 'cold-warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(mainRepo, `iter-${i}`));
  }
  writeFileSync(join(mainRepo, benchRel), benchOrig, 'utf8');

  const wtDirtyColdMs = await runDirtyCycle(wtRouting, 'wt-routing-cold');
  const wtDirtyWarmSamples = [];
  for (let i = 1; i <= 3; i += 1) {
    wtDirtyWarmSamples.push(await runDirtyCycle(wtRouting, `wt-routing-warm-${i}`));
  }
  writeFileSync(join(wtRouting, benchRel), benchOrig, 'utf8');

  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  const wtDirtyMs = median(wtDirtyWarmSamples);
  assert.ok(medianDirtyMs < perfBudget(1500), `Expected O(dirty) median < 1500ms on 30,000 files (main), got ${medianDirtyMs.toFixed(1)}ms`);
  assert.ok(wtDirtyMs < perfBudget(1500), `Expected O(dirty) median < 1500ms on 30,000 files (wt-routing), got ${wtDirtyMs.toFixed(1)}ms`);
  if (medianDirtyMs > machineBudget(750) || wtDirtyMs > machineBudget(750)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:245 O(dirty) capture+reconcile exceeded 750ms on ${trackedTotal} packed files (mainMedian=${medianDirtyMs.toFixed(1)}ms, cold=${coldDirtyMs.toFixed(1)}ms; wtRoutingMedian=${wtDirtyMs.toFixed(1)}ms, cold=${wtDirtyColdMs.toFixed(1)}ms).`,
    );
  }

  // 1d. Atomic `git cat-file` firewall rollback verification at 30,000 packed files
  // Tamper an out-of-scope clean tracked file (NOT in mirror.dirty or protectedPaths) so rollbackUnauthorized
  // executes the atomic `git ls-tree` + `git cat-file blob` + atomic rename fast-path!
  const snapBlocked = await gitEngine.capturePreDispatchSnapshot(mainRepo, ['logistics/svc-60/tests/unit.test.mjs']);
  const strayRel = 'logistics/svc-60/src/handlers/handler-495.ts';
  const strayOrig = readFileSync(join(mainRepo, strayRel), 'utf8');
  const strayHeadBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${strayRel}`], {
    cwd: mainRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(strayOrig, strayHeadBlob, 'Expected clean tracked file to match git cat-file blob HEAD');

  writeFileSync(join(mainRepo, strayRel), `${strayOrig}// unauthorized-tamper-30k\n`, 'utf8');
  const tRb0 = performance.now();
  const recBlocked = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapBlocked,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['logistics/svc-01/src/**'],
    lockedPaths: ['logistics/svc-60/tests/unit.test.mjs'],
  });
  const rollbackMs = performance.now() - tRb0;
  assert.equal(recBlocked.ok, false, 'Expected out-of-scope tamper to logistics/svc-60 to be blocked');
  assert.equal(recBlocked.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBlocked.rolledBackPaths.includes(strayRel));
  assert.equal(readFileSync(join(mainRepo, strayRel), 'utf8'), strayHeadBlob, 'Atomic git cat-file rollback must restore file byte-exact');
  const strayDirLeftovers = readdirSync(dirname(join(mainRepo, strayRel))).filter((f) => f.startsWith('.berry-rb-'));
  assert.deepEqual(strayDirLeftovers, [], `Expected 0 leftover .berry-rb-* temp files, found: ${strayDirLeftovers.join(', ')}`);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected main-repo clean immediately after atomic git cat-file rollback');

  console.log(
    `Scale verified : 60 services x 500 = ${trackedLogisticsFiles.length} logistics files (${trackedTotal} tracked) | git fast-import=${(fastImportMs).toFixed(1)}ms, checkout=${(checkoutMs).toFixed(1)}ms, gc=${(gitGcMs).toFixed(1)}ms, wt=${(wtMs).toFixed(1)}ms (totalSeed=${(seedMs).toFixed(1)}ms) | packed=${packFiles.length} pack (${Math.round(packBytes / 1024)}KB, packed-refs=${packedRefsExists}) | 2 worktrees (main, wt-routing) | tsconfigs=60 (no root) | layers=60 (${LAYER_FILE_PAIRS} pairs)`,
  );
  console.log(
    `Shared state.db: repoHash=${dbMain.repoHash} | dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=${cpMainMedianMs.toFixed(1)}ms (first=${cpMainFirstMs.toFixed(1)}ms) wt=${cpWtMedianMs.toFixed(1)}ms (< 500ms) | ENOBUFS=0`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms | cold=${coldDirtyMs.toFixed(1)}ms | wt=${wtDirtyMs.toFixed(1)}ms (wtCold=${wtDirtyColdMs.toFixed(1)}ms, < 1500ms on 30,000 packed files) | atomicCatFileRollback=PASS (${rollbackMs.toFixed(1)}ms, leftovers=0)`,
  );

  // ==========================================================================
  // Stage 2 — 60-Package allMode (60/60 tsconfigs!) + 30,000-File tscRepoDigest Cold vs Cached + 1,800,000-Pair arch-fitness (Packed HEAD Fast-Path!)
  // ==========================================================================
  stage(
    2,
    '60-Package allMode (60/60 tsconfigs!) + 30,000-File tscRepoDigest Cold vs Cached + 1,800,000-Pair arch-fitness (Packed HEAD Fast-Path)',
  );

  // 2a. Verify detectNativeAnalyzers(mainRepo, []) and detectNativeAnalyzers(wtRouting, []) discover ALL 60/60 tsconfigs!
  const tAllMode = performance.now();
  const allModeTscSpecs = detectNativeAnalyzers(mainRepo, []).filter((s) => s.name === 'tsc');
  const allModeMs = performance.now() - tAllMode;
  assert.equal(
    allModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected allMode detectNativeAnalyzers(mainRepo, []) to discover 60/60 tsconfigs, got ${allModeTscSpecs.length}`,
  );
  const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
  assert.ok(allModeCfgs.includes('logistics/svc-01/tsconfig.json'));
  assert.ok(allModeCfgs.includes('logistics/svc-30/tsconfig.json'));
  assert.ok(allModeCfgs.includes('logistics/svc-60/tsconfig.json'));

  const wtAllModeTscSpecs = detectNativeAnalyzers(wtRouting, []).filter((s) => s.name === 'tsc');
  assert.equal(
    wtAllModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected wt-routing allMode to discover 60/60 tsconfigs, got ${wtAllModeTscSpecs.length}`,
  );

  // 2b. Dirty logistics/svc-01, logistics/svc-30, logistics/svc-60 (real TS2322 in svc-60!)
  const dirtyTsPaths = DIRTY_TSC_SERVICES.map((s) => `logistics/${s}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(mainRepo, rel), 'utf8'));
  }

  const detectedDirtyTsc = detectNativeAnalyzers(mainRepo, dirtyTsPaths).filter((s) => s.name === 'tsc');
  assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

  writeFileSync(
    join(mainRepo, 'logistics/svc-01/src/index.ts'),
    `${origIndexContents.get('logistics/svc-01/src/index.ts')}// dirty-stage2:svc-01\n`,
    'utf8',
  );
  writeFileSync(
    join(mainRepo, 'logistics/svc-30/src/index.ts'),
    `${origIndexContents.get('logistics/svc-30/src/index.ts')}// dirty-stage2:svc-30\n`,
    'utf8',
  );
  writeFileSync(join(mainRepo, 'logistics/svc-60/src/index.ts'), makeSvc60BrokenIndexTs(), 'utf8');

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in logistics/svc-60/src/index.ts');
  const ts2322 = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'logistics/svc-60/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(ts2322, `Expected TS2322 finding in logistics/svc-60/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

  // 2c. Fix logistics/svc-60/src/index.ts -> measure 30,000-file cold vs cached tscRepoDigest speedup!
  writeFileSync(
    join(mainRepo, 'logistics/svc-60/src/index.ts'),
    `${origIndexContents.get('logistics/svc-60/src/index.ts')}// fixed-stage2:svc-60\n`,
    'utf8',
  );

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing svc-60, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  assert.ok(cachedMs < coldMs, `Expected cached (${cachedMs.toFixed(1)}ms) faster than cold (${coldMs.toFixed(1)}ms)`);

  if (cachedMs > machineBudget(350)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/native-analyzers.ts:66-102 tscRepoDigest() cached re-run took ${cachedMs.toFixed(1)}ms on ${trackedTotal} packed files (cold=${coldMs.toFixed(1)}ms, ${speedup.toFixed(2)}x).`,
    );
  }

  // 2d. 1,800,000-pair arch-fitness: verify Packed `HEAD` `git grep` fast-path on BOTH packed main & packed wt-routing!
  const mainPackActive =
    existsSync(join(hiMain.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiMain.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  const wtPackActive =
    existsSync(join(hiWt.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiWt.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  assert.equal(mainPackActive, true, 'Packed HEAD fast-path packfile must be visible from main-repo');
  assert.equal(wtPackActive, true, 'Packed HEAD fast-path packfile must be visible from wt-routing via commonDir');

  // Directly verify `git grep -l -a -F ... HEAD` operates cleanly against the packfile in BOTH worktrees
  const probeGrepMain = gitSync(mainRepo, ['grep', '-l', '-a', '-F', '-e', 'computeLogisticsRouteDigest', 'HEAD', '--', 'logistics/svc-60']);
  const probeGrepWt = gitSync(wtRouting, ['grep', '-l', '-a', '-F', '-e', 'computeLogisticsRouteDigest', 'HEAD', '--', 'logistics/svc-60']);
  assert.ok(probeGrepMain.includes('HEAD:logistics/svc-60/src/unit.mjs'));
  assert.ok(probeGrepWt.includes('HEAD:logistics/svc-60/src/unit.mjs'));

  const tArchInc = performance.now();
  const archIncClean = runArchFitnessCheck(mainRepo, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings: ${JSON.stringify(archIncClean)}`);

  const tArchFull = performance.now();
  const archFullClean = runArchFitnessCheck(mainRepo, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings on packed main: ${JSON.stringify(archFullClean)}`);

  const tArchWtFull = performance.now();
  const archWtFullClean = runArchFitnessCheck(wtRouting, []);
  const archWtFullMs = performance.now() - tArchWtFull;
  assert.equal(archWtFullClean.length, 0, `Unexpected full-repo arch findings on packed wt-routing: ${JSON.stringify(archWtFullClean)}`);

  if (archFullMs > machineBudget(1500) || archWtFullMs > machineBudget(1500)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/arch-fitness.ts:139-164 runArchFitnessCheck(..., []) packed HEAD full-repo scan on 30,000 files x 60 layers (1,800,000 pairs) took main=${archFullMs.toFixed(1)}ms, wtRouting=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 3 files).`,
    );
  }

  // 2e. Multi-line static import & multi-line dynamic import() svc-01 -> svc-60 on BOTH packed main AND packed wt-routing!
  const multiLineIllegalTs = [
    '// Multi-line upward import torture test (logistics/svc-01 -> logistics/svc-60)',
    'import {',
    '  SVC_60_CORRIDOR_TIER,',
    "} from '../../svc-60/src/index.ts';",
    '',
    'export const BAD_UPWARD_LOGISTICS_REF = SVC_60_CORRIDOR_TIER;',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'logistics/svc-01/src/index.ts'), multiLineIllegalTs, 'utf8');

  const multiLineIncFindings = runArchFitnessCheck(mainRepo, ['logistics/svc-01/src/index.ts']);
  const multiLineFullFindings = runArchFitnessCheck(mainRepo, []);
  const incHit = multiLineIncFindings.find(
    (f) => f.path === 'logistics/svc-01/src/index.ts' && f.message.includes('Layer layer-svc-01 forbids import'),
  );
  const fullHit = multiLineFullFindings.find(
    (f) => f.path === 'logistics/svc-01/src/index.ts' && f.message.includes('Layer layer-svc-01 forbids import'),
  );
  assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
  if (!fullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line illegal upward import in logistics/svc-01/src/index.ts.',
    );
  }
  assert.ok(fullHit, `Full-repo packed arch-fitness missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);

  const multiLineDynImportTs = [
    '// Multi-line dynamic import() torture test (logistics/svc-01 -> logistics/svc-60)',
    'export async function loadIllegalSvc60() {',
    '  return import(',
    "    '../../svc-60/src/index.ts'",
    '  );',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'logistics/svc-01/src/index.ts'), multiLineDynImportTs, 'utf8');
  const dynFullFindings = runArchFitnessCheck(mainRepo, []);
  const dynHit = dynFullFindings.find(
    (f) => f.path === 'logistics/svc-01/src/index.ts' && f.message.includes('Layer layer-svc-01 forbids import'),
  );
  if (!dynHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:12,155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line dynamic import() in logistics/svc-01/src/index.ts.',
    );
  }
  assert.ok(dynHit, `Full-repo packed arch-fitness missed multi-line dynamic import(): ${JSON.stringify(dynFullFindings)}`);

  // Also verify packed HEAD + dirty merge on linked worktree `wt-routing`!
  const wtSvc01Orig = readFileSync(join(wtRouting, 'logistics/svc-01/src/index.ts'), 'utf8');
  writeFileSync(join(wtRouting, 'logistics/svc-01/src/index.ts'), multiLineIllegalTs, 'utf8');
  const wtFullIllegalFindings = runArchFitnessCheck(wtRouting, []);
  const wtFullHit = wtFullIllegalFindings.find(
    (f) => f.path === 'logistics/svc-01/src/index.ts' && f.message.includes('Layer layer-svc-01 forbids import'),
  );
  if (!wtFullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(wtRouting, []) missed dirty multi-line upward import in linked worktree wt-routing.',
    );
  }
  assert.ok(wtFullHit, `Packed wt-routing full-repo arch-fitness missed multi-line import: ${JSON.stringify(wtFullIllegalFindings)}`);
  writeFileSync(join(wtRouting, 'logistics/svc-01/src/index.ts'), wtSvc01Orig, 'utf8');

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(mainRepo, rel), orig, 'utf8');
  }

  console.log(
    `allMode 60-pkg : detectNativeAnalyzers(mainRepo, []) discovered ${allModeTscSpecs.length}/60 tsconfigs (wt=${wtAllModeTscSpecs.length}/60, ${allModeMs.toFixed(1)}ms) | dirty=3/3 [svc-01, svc-30, svc-60] | caught TS2322 in logistics/svc-60/src/index.ts (${failMs.toFixed(1)}ms)`,
  );
  console.log(
    `30k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 30,000-file packed digest) | speedup=${speedup.toFixed(2)}x`,
  );
  console.log(
    `Arch-fitness30k: packedHeadFastPath(main&wt)=VERIFIED | incremental(3 files)=${archIncMs.toFixed(1)}ms | full-repo(30,000 files x 60 layers = 1,800,000 pairs) main=${archFullMs.toFixed(1)}ms wt=${archWtFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT`,
  );

  // ==========================================================================
  // Stage 3 — Dual-Worktree 30k Execution (Main T3 V8 100% + wt-routing T2 Go + Python) + 30k Crash Recovery
  // ==========================================================================
  stage(
    3,
    'Dual-Worktree 30k Execution (Main T3 node --test V8 100% + wt-routing T2 Go go test -json + Python unittest) + 30k Non-Destructive Crash Recovery',
  );

  const hostMod = await importBuiltHost('dual-30k');
  const clientMod = loadBuiltClient();

  const hostMain = createIsolatedDshHost('main-repo');
  const hostRouting = createIsolatedDshHost('wt-routing');
  hosts.push(hostMain, hostRouting);

  const mainService = await hostMain.mountBuiltHost(hostMod, { dshHome });
  hostMain.mountBuiltClient(clientMod);
  const routingService = await hostRouting.mountBuiltHost(hostMod, { dshHome });
  hostRouting.mountBuiltClient(clientMod);

  assert.equal(mainService.getVerifiers().length, 0, 'main-repo must start with 0 custom verifiers');
  assert.equal(routingService.getVerifiers().length, 0, 'wt-routing must start with 0 custom verifiers');

  const mainAgent = { id: 'agent-logistics-main-30k', sessionId: 'sess-logistics-main-30k', parentId: null, workspaceRoot: mainRepo, cwd: mainRepo };
  const routingAgent = { id: 'agent-logistics-routing-30k', sessionId: 'sess-logistics-routing-30k', parentId: null, workspaceRoot: wtRouting, cwd: wtRouting };
  hostMain.registerAgent(mainAgent);
  hostRouting.registerAgent(routingAgent);

  const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
  const routingCtx = { sessionId: routingAgent.sessionId, workspaceRoot: wtRouting, agent: routingAgent };

  // 3a. Start BOTH Runs CONCURRENTLY across the two 30,000-file packed worktrees!
  const startMain = await hostMain.runCommandHandler(
    'ultracode',
    'Deliver 30,000-file 60-service Global Logistics & Supply-Chain Monorepo across 2 slices --budget 2.00 --hours 4',
    mainCtx,
  );
  assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
  assert.ok(startMain.text.includes('Started T3 run'));

  const startRouting = await hostRouting.runCommandHandler(
    'berry',
    'Deliver Go freight route solver and Python customs tariff policy in wt-routing',
    routingCtx,
  );
  assert.equal(startRouting.ok, true, `wt-routing T2 start failed: ${startRouting.text}`);
  assert.ok(startRouting.text.includes('Started T2 run'));

  const mainState = hostMain.getState();
  const routingState = hostRouting.getState();
  const storeMain = mainState.stores.get(mainRepo);
  const storeRouting = routingState.stores.get(wtRouting);
  assert.ok(storeMain && storeRouting, 'Expected both 30k worktree hosts to open SqliteStateStore');
  assert.equal(storeMain.dbPath, sharedDbPath);
  assert.equal(storeRouting.dbPath, sharedDbPath);
  assert.notEqual(storeMain, storeRouting, 'Expected two distinct concurrent SQLite writer handles');

  const activeMainRun = storeMain.getActiveRun(mainRepo);
  const activeRoutingRun = storeRouting.getActiveRun(wtRouting);
  assert.ok(activeMainRun && activeRoutingRun);
  const mainRunId = activeMainRun.runId;
  const routingRunId = activeRoutingRun.runId;
  assert.notEqual(mainRunId, routingRunId);
  assert.equal(activeMainRun.tier, 3);
  assert.equal(activeRoutingRun.tier, 2);

  let falseTamperCount = 0;
  const assertBothSentinelsClean = (phaseLabel) => {
    for (const [name, st] of [
      ['main-repo', storeMain],
      ['wt-routing', storeRouting],
    ]) {
      const check = st.assertIntegritySentinel();
      if (!check.ok) {
        falseTamperCount += 1;
        exposedBugs.push(`[BUG] False CONTROL_PLANE_TAMPERED on ${name} (${phaseLabel}): ${check.detail}`);
      }
      assert.equal(check.ok, true, `False CONTROL_PLANE_TAMPERED on ${name} (${phaseLabel}): ${check.detail}`);
    }
  };
  assertBothSentinelsClean('dual-boot');

  // 3b. Main-repo T3 Preflight + Clarification + Lock Slice S-1 (+ S-2 Sketch)
  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMain.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-log-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-log-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-log-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-logistics-30k',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '30,000-file 60-service Global Logistics & Supply-Chain Monorepo packed via git gc with linked wt-routing worktree',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm 60-layer Global Logistics DAG, 0-custom-verifier polyglot execution, and canonical computeLogisticsRouteDigest in logistics/svc-60/src/unit.mjs?' }],
        autoResolvedDecisions: [
          {
            topic: '60-layer Global Logistics DAG',
            decision: 'svc-01 -> svc-60 strict DAG enforced by .berrycode/arch-manifest.yaml across 1,800,000 layer-file pairs',
            evidence: '.berrycode/arch-manifest.yaml:1',
          },
        ],
      }),
    };
  });
  const preflight = parseJson(await hostMain.callBerryTool('berry_plan', { action: 'preflight' }, mainCtx));
  assert.equal(preflight.ok, true, `preflight failed: ${JSON.stringify(preflight)}`);

  hostMain.emit('session/event', {
    type: 'ask_user/resolved',
    sessionId: mainCtx.sessionId,
    payload: {
      answers: [
        {
          id: 'Q1',
          answer: 'Enforce 60-layer Global Logistics DAG, dual-worktree shared state.db isolation, and 100% V8 diff coverage for computeLogisticsRouteDigest',
        },
      ],
    },
  });

  const clarify = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      {
        action: 'record_clarification',
        items: [
          {
            reqId: 'CLAR-1',
            statement: 'Enforce 60-layer Global Logistics DAG, 0-custom-verifier polyglot oracles, and 100% V8 diff coverage on canonical logistics/svc-60/src/unit.mjs',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(clarify.ok, true, `record_clarification failed: ${JSON.stringify(clarify)}`);

  const lockS1 = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-1',
        reqs: [
          { reqId: 'REQ-SVC01', kind: 'REQ', statement: 'Implement computeSvc01Score in logistics/svc-01/src/unit.mjs under 60-layer DAG + diff-guard' },
          { reqId: 'REQ-SVC30', kind: 'REQ', statement: 'Implement computeSvc30Score in logistics/svc-30/src/unit.mjs' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Port Intake (svc-01) & Regional Freight Hub (svc-30)',
            reqIds: ['CLAR-1', 'REQ-SVC01', 'REQ-SVC30'],
          },
          {
            unitId: 'u-s1-svc01',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement computeSvc01Score in logistics/svc-01/src/unit.mjs',
            reqIds: ['CLAR-1', 'REQ-SVC01'],
            allowedWriteGlobs: ['logistics/svc-01/src/**'],
          },
          {
            unitId: 'u-s1-svc30',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement computeSvc30Score in logistics/svc-30/src/unit.mjs',
            reqIds: ['REQ-SVC30'],
            allowedWriteGlobs: ['logistics/svc-30/src/**'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2: Global Corridor Aggregator (svc-59) & Canonical Route Digest V8 100% (svc-60) (Sketch)',
            reqIds: ['REQ-SVC59', 'REQ-ROUTE-DIGEST'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc01',
            kind: 'unit',
            reqIds: ['CLAR-1', 'REQ-SVC01'],
            argv: [process.execPath, '--test', 'logistics/svc-01/tests/unit.test.mjs'],
            lockedTestPaths: ['logistics/svc-01/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc30',
            kind: 'unit',
            reqIds: ['REQ-SVC30'],
            argv: [process.execPath, '--test', 'logistics/svc-30/tests/unit.test.mjs'],
            lockedTestPaths: ['logistics/svc-30/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `main-repo lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);

  // Interleaved: Lock wt-routing T2 Plan (Go `go test -json` Freight Route Solver + Python `unittest` Customs Tariff Policy)!
  const lockRouting = parseJson(
    await hostRouting.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-GO-SOLVER', kind: 'REQ', statement: 'Implement Go freight route solver verified by built-in go test -json ./...' },
          { reqId: 'REQ-PY-CUSTOMS', kind: 'REQ', statement: 'Implement Python customs tariff policy verified by built-in python3 -m unittest' },
        ],
        units: [
          {
            unitId: 'u-routing-go',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement Go freight route solver in services/route-solver-go/solver/solver.go',
            reqIds: ['REQ-GO-SOLVER'],
            allowedWriteGlobs: ['services/route-solver-go/solver/solver.go'],
          },
          {
            unitId: 'u-routing-py',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement Python customs policy in services/customs-policy-py/policy.py',
            reqIds: ['REQ-PY-CUSTOMS'],
            allowedWriteGlobs: ['services/customs-policy-py/policy.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-routing-go',
            kind: 'unit',
            cwd: 'services/route-solver-go',
            reqIds: ['REQ-GO-SOLVER'],
            argv: ['go', 'test', '-json', './...'],
            lockedTestPaths: ['services/route-solver-go/solver/solver_test.go'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-routing-py',
            kind: 'unit',
            cwd: 'services/customs-policy-py',
            reqIds: ['REQ-PY-CUSTOMS'],
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            lockedTestPaths: ['services/customs-policy-py/tests/test_policy.py'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      routingCtx,
    ),
  );
  assert.equal(lockRouting.ok, true, `wt-routing lock_plan failed: ${JSON.stringify(lockRouting)}`);
  assertBothSentinelsClean('post-dual-lock');

  const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
  const dockRouting = hostRouting.renderBrowserDock(routingCtx.sessionId);
  assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main-repo, got ${JSON.stringify(dockMain)}`);
  assert.ok(dockRouting && JSON.stringify(dockRouting).includes('T2'), `Expected live T2 dock on wt-routing, got ${JSON.stringify(dockRouting)}`);

  const reqEvidenceRef = new Map([['CLAR-1', '.berrycode/arch-manifest.yaml:1']]);
  const provenReqIds = ['CLAR-1'];

  // --- 3c. Main-Repo S-1 Unit 1: logistics/svc-01 (Dynamic Secret Diff-Guard + Multi-line Arch Guard -> Clean -> Done!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc01' }, mainCtx)).ok, true);

  // Inject dynamically assembled synthetic secret -> caught by runDiffGuard & /berry review!
  const taintedSvc01 = `${makeLogisticsUnitImpl(1)}export const CUSTOMS_API_KEY = "${SYNTH_LOGISTICS_CUSTOMS_SECRET}";\n`;
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-01/src/unit.mjs', taintedSvc01, mainCtx)).isError, false);
  const taintedDiff = gitSync(mainRepo, ['diff', 'HEAD', '--', 'logistics/svc-01/src/unit.mjs']);
  const taintedDg = runDiffGuard({
    repoRoot: mainRepo,
    changedPaths: ['logistics/svc-01/src/unit.mjs'],
    diffText: taintedDiff,
  });
  assert.equal(taintedDg.ok, false, 'Expected dynamic synthetic secret to fail diff-guard');
  assert.ok(taintedDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === 'logistics/svc-01/src/unit.mjs'));
  const reviewTainted = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewTainted.diffGuardOk, false, 'Expected /berry review to catch dynamic secret');
  assert.ok(reviewTainted.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));

  // Inject illegal multi-line upward import svc-01 -> svc-60 -> blocked by T3 submit_unit arch-manifest gate!
  const illegalMultiLineUnitSrc = [
    'import {',
    '  computeLogisticsRouteDigest',
    "} from '../../svc-60/src/unit.mjs';",
    'export function computeSvc01Score(input) {',
    '  return computeLogisticsRouteDigest(input, 60).length;',
    '}',
    '',
  ].join('\n');
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-01/src/unit.mjs', illegalMultiLineUnitSrc, mainCtx)).isError, false);
  const badSvc01Submit = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc01', summary: 'Attempt illegal multi-line import svc-01 -> svc-60' },
      mainCtx,
    ),
  );
  assert.equal(badSvc01Submit.ok, false, 'Expected T3 submit_unit arch-manifest gate to block multi-line svc-01 -> svc-60 import');
  assert.equal(badSvc01Submit.code, 'ORACLE_FAILED');
  assert.ok(String(badSvc01Submit.detail).includes('Layer layer-svc-01 forbids import'));

  // Clean implementation -> /berry review PASS -> submit_unit PASS!
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-01/src/unit.mjs', makeLogisticsUnitImpl(1), mainCtx)).isError, false);
  const reviewClean = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewClean.ok, true, `Expected clean /berry review, got: ${JSON.stringify(reviewClean)}`);
  assert.equal(reviewClean.diffGuardOk, true);
  const svc01Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc01', summary: 'Verified logistics/svc-01 computeSvc01Score' },
      mainCtx,
    ),
  );
  assert.equal(svc01Green.ok, true, `u-s1-svc01 submit failed: ${JSON.stringify(svc01Green)}`);
  reqEvidenceRef.set('REQ-SVC01', 'logistics/svc-01/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC01');

  // --- 3d. Interleaved wt-routing T2 Unit 1: Real Go Freight Route Solver (`go test -json ./...`, RED -> GREEN, 0 custom verifiers) ---
  assert.equal(parseJson(await hostRouting.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-routing-go' }, routingCtx)).ok, true);
  const goRed = parseJson(
    await hostRouting.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-routing-go', changedPaths: ['services/route-solver-go/solver/solver.go'] },
      routingCtx,
    ),
  );
  assert.equal(goRed.ok, false, 'Expected RED go test -json on stub solver.go');
  assert.equal(goRed.code, 'ORACLE_FAILED');
  assert.ok(goRed.receipts[0].failedCount >= 1);

  assert.equal((await hostRouting.dispatchWriteTool('services/route-solver-go/solver/solver.go', GO_ROUTE_SOLVER_IMPL, routingCtx)).isError, false);
  const goGreen = parseJson(
    await hostRouting.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-routing-go',
        changedPaths: ['services/route-solver-go/solver/solver.go'],
        summary: 'Verified Go freight route solver in wt-routing via built-in go test -json ./...',
      },
      routingCtx,
    ),
  );
  assert.equal(goGreen.ok, true, `u-routing-go submit failed: ${JSON.stringify(goGreen)}`);
  assert.equal(goGreen.receipts[0].passedCount, 3);
  assert.ok(readFileSync(join(mainRepo, 'services/route-solver-go/solver/solver.go'), 'utf8').includes('return -1'));

  // --- 3e. Main-Repo S-1 Unit 2: logistics/svc-30 ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc30' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-30/src/unit.mjs', makeLogisticsUnitImpl(30), mainCtx)).isError, false);
  const svc30Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc30', summary: 'Verified logistics/svc-30 computeSvc30Score' },
      mainCtx,
    ),
  );
  assert.equal(svc30Green.ok, true, `u-s1-svc30 submit failed: ${JSON.stringify(svc30Green)}`);
  reqEvidenceRef.set('REQ-SVC30', 'logistics/svc-30/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC30');

  // --- 3f. Interleaved wt-routing T2 Unit 2: Real Python Customs Tariff Policy (`python3 -m unittest`, RED -> GREEN, 0 __pycache__, 0 custom verifiers) ---
  assert.equal(parseJson(await hostRouting.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-routing-py' }, routingCtx)).ok, true);
  const pyRed = parseJson(
    await hostRouting.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-routing-py', changedPaths: ['services/customs-policy-py/policy.py'] },
      routingCtx,
    ),
  );
  assert.equal(pyRed.ok, false, 'Expected RED python3 -m unittest on stub policy.py');
  assert.equal(pyRed.code, 'ORACLE_FAILED');
  assert.ok(pyRed.receipts[0].failedCount >= 1);

  assert.equal((await hostRouting.dispatchWriteTool('services/customs-policy-py/policy.py', PY_CUSTOMS_POLICY_IMPL, routingCtx)).isError, false);
  const pyGreen = parseJson(
    await hostRouting.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-routing-py',
        changedPaths: ['services/customs-policy-py/policy.py'],
        summary: 'Verified Python customs tariff policy in wt-routing via built-in python3 -m unittest',
      },
      routingCtx,
    ),
  );
  assert.equal(pyGreen.ok, true, `u-routing-py submit failed: ${JSON.stringify(pyGreen)}`);
  assert.equal(pyGreen.receipts[0].passedCount, 3);
  const pycacheRouting = listMatchingFiles(wtRouting, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(pycacheRouting, [], `Expected 0 __pycache__/.pyc in wt-routing, found: ${pycacheRouting.join(', ')}`);
  assert.ok(readFileSync(join(mainRepo, 'services/customs-policy-py/policy.py'), 'utf8').includes('return "UNKNOWN"'));

  // Record distinct per-worktree debt notes while BOTH runs are concurrently active!
  const mainDebtRec = parseJson(
    await hostMain.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'logistics/svc-60/src/unit.mjs',
        title: 'MAIN-LOGISTICS-DEBT: Multi-region maritime ETA cache warm-up',
        summary: 'Add regional corridor ETA cache pre-warming before peak season 2M containers/day.',
        ceiling: 'max 500k containers/day single-region',
        upgradePlan: 'Enable partitioned regional ETA cache in Q4 supply-chain rollout.',
      },
      mainCtx,
    ),
  );
  assert.equal(mainDebtRec.ok, true, `main-repo record_debt failed: ${JSON.stringify(mainDebtRec)}`);
  const mainDebtId = mainDebtRec.noteId;

  const routingDebtId = 'debt-wt-routing-solver-heuristic';
  storeRouting.upsertLedgerNote(wtRouting, {
    noteId: routingDebtId,
    kind: 'debt',
    scopePath: 'services/route-solver-go/solver/solver.go',
    title: 'ROUTING-SOLVER-DEBT: Linear customs wait penalty',
    summary: 'Replace linear customsWait*25 heuristic with stochastic port congestion curve.',
    ceiling: 'wt-routing canary corridor only',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Roll out stochastic port delay model after historical AIS replay validation.',
    status: 'active',
  });
  assertBothSentinelsClean('post-interleaved-polyglot-and-debt');

  // --- 3g. Close S-1 -> refine & lock S-2 (logistics/svc-59 + canonical logistics/svc-60 V8 100%) ---
  hostMain.setWorkflowHandler(async (opts) => {
    assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-a', toolName: 'read', payload: { callId: 's1-r' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-b', toolName: 'grep', payload: { callId: 's1-g' } });
    return {
      id: 'wf-logistics-slice-S1',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'REFINE_NEXT_SLICE',
        requirementAudit: provenReqIds.map((reqId) => ({
          reqId,
          status: 'VERIFIED_100',
          evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1',
          gap: '',
        })),
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });
  const closeoutS1 = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, mainCtx),
  );
  assert.equal(closeoutS1.ok, true, `slice_closeout S-1 failed: ${JSON.stringify(closeoutS1)}`);
  assert.equal(closeoutS1.verdict, 'REFINE_NEXT_SLICE');

  const refineS2 = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      {
        action: 'refine_sketch',
        sliceId: 'S-2',
        reqIds: ['REQ-SVC59', 'REQ-ROUTE-DIGEST'],
        tasks: [
          {
            unitId: 'u-s2-svc59',
            seq: 1,
            wave: 1,
            title: 'Implement computeSvc59Score in logistics/svc-59/src/unit.mjs',
            reqIds: ['REQ-SVC59'],
            allowedWriteGlobs: ['logistics/svc-59/src/**'],
          },
          {
            unitId: 'u-s2-svc60-route',
            seq: 2,
            wave: 2,
            title: 'Implement canonical computeLogisticsRouteDigest in logistics/svc-60/src/unit.mjs with V8 100% coverage',
            reqIds: ['REQ-ROUTE-DIGEST'],
            allowedWriteGlobs: ['logistics/svc-60/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc59',
            kind: 'unit',
            reqIds: ['REQ-SVC59'],
            argv: [process.execPath, '--test', 'logistics/svc-59/tests/unit.test.mjs'],
            lockedTestPaths: ['logistics/svc-59/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc60-route',
            kind: 'unit',
            reqIds: ['REQ-ROUTE-DIGEST'],
            argv: [process.execPath, '--test', 'logistics/svc-60/tests/unit.test.mjs'],
            lockedTestPaths: ['logistics/svc-60/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(refineS2.ok, true, `refine_sketch S-2 failed: ${JSON.stringify(refineS2)}`);

  const lockS2 = parseJson(
    await hostMain.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        sliceId: 'S-2',
        reqs: [
          { reqId: 'REQ-SVC59', kind: 'REQ', statement: 'Implement computeSvc59Score in logistics/svc-59/src/unit.mjs' },
          { reqId: 'REQ-ROUTE-DIGEST', kind: 'REQ', statement: 'Implement canonical computeLogisticsRouteDigest in logistics/svc-60/src/unit.mjs with 100% V8 diff coverage' },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
  const catalogBytes = Buffer.byteLength(mainState.reuseCatalogs.get(mainRunId) ?? '', 'utf8');
  assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);

  // --- 3h. 30,000-File Non-Destructive Crash Recovery (refs/berrycode/crash/..., WIP preserved, HEAD untouched!) ---
  const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const managedRel = 'logistics/svc-59/src/unit.mjs';
  const managedOrig = readFileSync(join(mainRepo, managedRel), 'utf8');
  const wipRel = 'notes/logistics-sre-wip.txt';
  const wipContent = 'Human global-logistics SRE incident WIP notes — must survive SIGKILL crash recovery untouched at 30,000 packed files.\n';
  const staleLockRel = '.git/index.lock';

  writeFileSync(join(mainRepo, managedRel), '// partial-crashed-write-before-sigkill-30k\nexport const CRASHED = true;\n', 'utf8');
  mkdirSync(join(mainRepo, 'notes'), { recursive: true });
  writeFileSync(join(mainRepo, wipRel), wipContent, 'utf8');
  writeFileSync(join(mainRepo, staleLockRel), '999999\n', 'utf8');

  const tCrash = performance.now();
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot: mainRepo,
    runId: mainRunId,
    state: 'EXECUTING',
    activeUnitId: 'u-s2-svc59',
    managedPaths: [managedRel],
    preRunWipPaths: [wipRel],
    lastEventsSummary: ['slice S-1 verified (svc-01/svc-30)', 'wt-routing T2 verified (Go/Python)', 'SIGKILL simulated at 30,000 packed files'],
    isPidAlive: () => false,
  });
  const crashMs = performance.now() - tCrash;

  assert.ok(
    recoveryPlan.crashRef && recoveryPlan.crashRef.startsWith('refs/berrycode/crash/'),
    `Expected refs/berrycode/crash/... snapshot ref, got: ${recoveryPlan.crashRef}`,
  );
  const crashRefSha = gitSync(mainRepo, ['rev-parse', '--verify', recoveryPlan.crashRef]);
  assert.match(crashRefSha, /^[0-9a-f]{40,64}$/);
  assert.ok(recoveryPlan.clearedLocks.includes(staleLockRel), `Expected stale lock cleared: ${JSON.stringify(recoveryPlan.clearedLocks)}`);
  assert.equal(existsSync(join(mainRepo, staleLockRel)), false, 'Stale .git/index.lock must be removed');
  assert.ok(recoveryPlan.restoredPaths.includes(managedRel), `Expected managed file restored: ${JSON.stringify(recoveryPlan.restoredPaths)}`);
  assert.equal(readFileSync(join(mainRepo, managedRel), 'utf8'), managedOrig, 'Managed file must be restored byte-exact to HEAD');
  assert.ok(recoveryPlan.preservedWipPaths.includes(wipRel), `Expected WIP preserved: ${JSON.stringify(recoveryPlan.preservedWipPaths)}`);
  assert.equal(readFileSync(join(mainRepo, wipRel), 'utf8'), wipContent, 'Human WIP file must remain byte-exact on disk');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must remain completely untouched after crash recovery');
  const snapshotManagedContent = gitSync(mainRepo, ['show', `${recoveryPlan.crashRef}:${managedRel}`]);
  assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill-30k'), 'Crash snapshot ref must preserve crashed dirty state');
  const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);

  if (crashMs > machineBudget(1800)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/forensics.ts:118-176 recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on ${trackedTotal} packed files.`,
    );
  }
  rmSync(join(mainRepo, 'notes'), { recursive: true, force: true });

  // --- 3i. Complete Main-Repo S-2 Units: svc-59 and Canonical svc-60 Route Digest (node --test V8 100%!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc59' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-59/src/unit.mjs', makeLogisticsUnitImpl(59), mainCtx)).isError, false);
  const svc59Green = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-svc59', summary: 'Verified logistics/svc-59 computeSvc59Score' }, mainCtx),
  );
  assert.equal(svc59Green.ok, true, `u-s2-svc59 submit failed: ${JSON.stringify(svc59Green)}`);
  reqEvidenceRef.set('REQ-SVC59', 'logistics/svc-59/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC59');

  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc60-route' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('logistics/svc-60/src/unit.mjs', makeLogisticsUnitImpl(60), mainCtx)).isError, false);
  const routeDigestGreen = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-s2-svc60-route',
        changedPaths: ['logistics/svc-60/src/unit.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
        summary: 'Verified canonical Global Logistics route digest with 100% V8 diff coverage',
      },
      mainCtx,
    ),
  );
  assert.equal(routeDigestGreen.ok, true, `u-s2-svc60-route submit failed: ${JSON.stringify(routeDigestGreen)}`);
  assert.equal(routeDigestGreen.receipts[0].passedCount, 1);
  assert.equal(routeDigestGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${routeDigestGreen.receipts[0].v8DiffCoverage}`);
  const persistedRouteOracle = queryOracleRow(storeMain.dbPath, mainRunId, 'orc-svc60-route');
  assert.equal(Number(persistedRouteOracle.v8_diff_coverage), 1);
  reqEvidenceRef.set('REQ-ROUTE-DIGEST', 'logistics/svc-60/src/unit.mjs:3');
  provenReqIds.push('REQ-ROUTE-DIGEST');

  // --- 3j. Close BOTH Concurrent Runs (wt-routing T2 + main-repo T3) Cleanly -> IDLE / completed ---
  const closeRouting = parseJson(
    await hostRouting.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Linked worktree wt-routing T2 verified Go freight route solver (go test -json) and Python customs policy (unittest) with 0 custom verifiers.',
      },
      routingCtx,
    ),
  );
  assert.equal(closeRouting.ok, true, `wt-routing close failed: ${JSON.stringify(closeRouting)}`);
  assert.equal(closeRouting.state, 'IDLE');
  assert.equal(closeRouting.outcome, 'completed');
  assert.equal(hostRouting.renderBrowserDock(routingCtx.sessionId), null, 'wt-routing browser dock must hide after IDLE closeout');

  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-logistics-30k',
      agentsStarted: 2,
      result: Promise.resolve({
        verdict: 'READY_FOR_100PCT_CLOSEOUT',
        requirementAudit: provenReqIds.map((reqId) => ({
          reqId,
          status: 'VERIFIED_100',
          evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1',
          gap: '',
        })),
        evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
        architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
        planMandatedDefects: [],
        remediationTasks: [],
      }),
    };
  });

  const finalAssess = parseJson(await hostMain.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, mainCtx));
  assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
  assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

  const closeMain = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: '30,000-file 60-service Global Logistics & Supply-Chain Monorepo verified across concurrent main T3 + wt-routing T2 with 0 custom verifiers.',
      },
      mainCtx,
    ),
  );
  assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
  assert.equal(closeMain.state, 'IDLE');
  assert.equal(closeMain.outcome, 'completed');
  assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null, 'main-repo browser dock must hide after IDLE closeout');

  assert.equal(mainService.getVerifiers().length, 0);
  assert.equal(routingService.getVerifiers().length, 0);
  assertBothSentinelsClean('post-dual-close');

  const mainEvents = storeMain.listEvents(mainRunId);
  const routingEvents = storeRouting.listEvents(routingRunId);
  assert.equal(verifyEventHashChain(mainEvents).ok, true, 'main-repo event hash chain must be valid');
  assert.equal(verifyEventHashChain(routingEvents).ok, true, 'wt-routing event hash chain must be valid');
  assert.ok(mainEvents.length >= 25, `Expected >= 25 main-repo events, got ${mainEvents.length}`);
  assert.ok(routingEvents.length >= 10, `Expected >= 10 wt-routing events, got ${routingEvents.length}`);

  const roDb = new DatabaseSync(sharedDbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-svc01=done`,
  );
  console.log(
    `wt-routing Go  : built-in runOracleInPlace (cwd=services/route-solver-go) | go test -json ./... | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `wt-routing Py  : built-in runOracleInPlace (cwd=services/customs-policy-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}) | __pycache__=0 | customVerifiers=0`,
  );
  console.log(
    `main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=${routeDigestGreen.receipts[0].passedCount}) | canonical=logistics/svc-60/src/unit.mjs | customVerifiers=0`,
  );
  console.log(
    `Dual 30k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=${catalogBytes}B, ${closeMain.state}/${closeMain.outcome}) + wt-routing=T2(2/2 units, 2/2 oracles, ${closeRouting.state}/${closeRouting.outcome}) | falseTamperCount=${falseTamperCount} | debtIsolated=true`,
  );
  console.log(
    `Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=logistics/svc-59/src/unit.mjs | wipPreserved=notes/logistics-sre-wip.txt | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`,
  );
  console.log(
    `Event chains   : main=${mainRunId}(events=${mainEvents.length}, VALID) | wt-routing=${routingRunId}(events=${routingEvents.length}, VALID) | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested logistics/svc-60/src/ (Both Main & wt-routing!) + Curia Strict (0 warnings) + Worktree Cleanup Audit
  // ==========================================================================
  stage(
    4,
    'Compiled CLI From Deep Nested logistics/svc-60/src/ (Both Main & wt-routing!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
  );

  const forbidSqliteHook =
    'data:text/javascript,' +
    encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );

  const deepWorktrees = [
    {
      name: 'main-repo',
      root: mainRepo,
      subdir: join(mainRepo, 'logistics/svc-60/src'),
      runId: mainRunId,
      expectedUnits: 4,
      expectedOracles: 4,
      debtId: mainDebtId,
      debtTag: 'MAIN-LOGISTICS-DEBT',
      foreignDebtId: routingDebtId,
    },
    {
      name: 'wt-routing',
      root: wtRouting,
      subdir: join(wtRouting, 'logistics/svc-60/src'),
      runId: routingRunId,
      expectedUnits: 2,
      expectedOracles: 2,
      debtId: routingDebtId,
      debtTag: 'ROUTING-SOLVER-DEBT',
      foreignDebtId: mainDebtId,
    },
  ];

  const cliCheckTimings = [];
  const curiaSummaries = [];

  for (const wt of deepWorktrees) {
    assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);

    // 4a. Compiled CLI `berrycode check` from deep nested logistics/svc-60/src/ forbidding node:sqlite!
    const tCheck = performance.now();
    const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook]);
    const checkMs = performance.now() - tCheck;
    cliCheckTimings.push(`${wt.name}=${checkMs.toFixed(1)}ms`);
    assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

    // 4b. Compiled CLI `berrycode status` from deep nested logistics/svc-60/src/
    const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
    assert.equal(cliStatus.status, 0, `${wt.name} deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    // 4c. Compiled CLI `berrycode debt` from deep nested logistics/svc-60/src/ (strict per-worktree isolation!)
    const cliDebt = runCompiledCli(['debt'], wt.subdir, dshHome);
    assert.equal(cliDebt.status, 0, `${wt.name} deep CLI debt failed:\n${cliDebt.stdout}\n${cliDebt.stderr}`);
    assert.ok(
      cliDebt.stdout.includes('Active debt ledger (1):') &&
        cliDebt.stdout.includes(wt.debtId) &&
        cliDebt.stdout.includes(wt.debtTag),
      `${wt.name} deep CLI debt mismatch: ${cliDebt.stdout}`,
    );
    assert.equal(
      cliDebt.stdout.includes(wt.foreignDebtId),
      false,
      `${wt.name} deep CLI debt leaked foreign worktree debt ${wt.foreignDebtId}: ${cliDebt.stdout}`,
    );

    // 4d. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested logistics/svc-60/src/
    const checkDocsDst = join(wt.root, '.agents/tools/check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

    const cliExport = runCompiledCli(['export', '--json', '--curia'], wt.subdir, dshHome);
    assert.equal(cliExport.status, 0, `${wt.name} deep CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));
    assert.ok(realpathSync(exportMeta.curiaReportPath).startsWith(`${realpathSync(join(wt.root, '.agents'))}/`));
    assert.ok(realpathSync(exportMeta.curiaNotePath).startsWith(`${realpathSync(join(wt.root, '.agents'))}/`));
    assert.equal(existsSync(join(wt.subdir, '.agents')), false, `${wt.name} export must anchor .agents to worktree root, not deep subdir`);

    const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedRun.run.runId, wt.runId);
    assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, wt.expectedUnits);
    assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, wt.expectedOracles);
    assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

    // 4e. Run real .agents/tools/check-docs.mjs --strict (0 warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: wt.root,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `${wt.name} check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `${wt.name} unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');
    curiaSummaries.push(`${wt.name}=0warn`);
  }

  // 4f. Worktree Cleanup & Purity Audit across BOTH 30k packed worktrees!
  for (const [name, rootDir] of [
    ['main-repo', mainRepo],
    ['wt-routing', wtRouting],
  ]) {
    assert.equal(existsSync(join(rootDir, '.dsh')), false, `Unexpected .dsh inside ${name}`);
    const sqliteFiles = listMatchingFiles(rootDir, (n, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(n));
    const pycacheFiles = listMatchingFiles(rootDir, (n, isDir) => (isDir && n === '__pycache__') || n.endsWith('.pyc'));
    assert.deepEqual(sqliteFiles, [], `SQLite pollution in ${name}: ${sqliteFiles.join(', ')}`);
    assert.deepEqual(pycacheFiles, [], `__pycache__ pollution in ${name}: ${pycacheFiles.join(', ')}`);
  }

  // Packfiles intact, HEAD untouched, crashRef intact
  assert.ok(readdirSync(packDir).some((f) => f.endsWith('.pack')), 'Expected .pack file intact in main-repo/.git/objects/pack');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must remain untouched');
  assert.equal(gitSync(mainRepo, ['rev-parse', '--verify', recoveryPlan.crashRef]), crashRefSha, 'Crash ref must remain intact');

  // Clean worktree removal & prune at 30,000-file packed scale
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtRouting]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);

  console.log(`Deep CLI check : cwd=logistics/svc-60/src (main & wt-routing) | exit=0 | zero node:sqlite | ${cliCheckTimings.join(', ')} | PASS`);
  console.log(`Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-routing=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)`);
  console.log(`Deep CLI export: main=4/4 units & oracles (VALID) | wt-routing=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents`);
  console.log(`Curia strict   : exit=0 | ${curiaSummaries.join(', ')} | 告警 0 条`);
  console.log(
    `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 60 svcs/30000 files/1800000 layer-pairs/git gc packed/2 worktrees | scanIndexClean=${cpMainMedianMs.toFixed(1)}ms(wt=${cpWtMedianMs.toFixed(1)}ms) | O(dirty)=${medianDirtyMs.toFixed(1)}ms(wt=${wtDirtyMs.toFixed(1)}ms) | atomicRollback=${rollbackMs.toFixed(1)}ms | 30k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms(wt=${archWtFullMs.toFixed(1)}ms) | crash=${crashMs.toFixed(1)}ms | 0 false tamper | 0 custom verifiers | zero repo pollution | proves=30k-file logistics monorepo scales with packed git`,
  );
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox && !worktreeRemoved && existsSync(sandbox.wtRouting)) {
    try {
      gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtRouting]);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
