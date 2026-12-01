#!/usr/bin/env node
/**
 * Large-Project Demo #60:
 * 80,000-File 160-Service Planetary Energy Grid Monorepo
 * (12,800,000 Layer-File Pairs + Real `git fast-import` Seeding + Real `git gc --quiet` Packed Objects +
 * Real `git multi-pack-index write` + Real `git commit-graph write --reachable` +
 * Real Linked `git worktree` (`wt-grid`) at 80,000-File Scale Sharing ONE External `state.db` +
 * Dual-Worktree Polyglot Execution: Main T3 `node --test` V8 100% + `wt-grid` T2 Go `go test -json` +
 * Python `unittest` + 80k Non-Destructive Crash Recovery + Deep Nested CLI + Curia Strict).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + linked worktree + external
 * `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-planetary-energy-grid-80k-scale-demo.mjs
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

const SERVICE_COUNT = 160;
const FILES_PER_SERVICE = 500; // 160 x 500 = 80,000 real tracked planetary energy grid files!
const TOTAL_GRID_FILES = SERVICE_COUNT * FILES_PER_SERVICE;
const LAYER_FILE_PAIRS = TOTAL_GRID_FILES * SERVICE_COUNT; // 12,800,000 layer-file pairs!
const DIRTY_TSC_SERVICES = ['svc-001', 'svc-080', 'svc-160'];
const REUSE_CATALOG_MAX_BYTES = 1200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;
// Nominal (local) scanIndexClean ceiling; only the CI machine factor may widen it (see examples/perf-budget.mjs).
const SCAN_INDEX_CLEAN_MAX_MS = 200;
const DIRTY_MEDIAN_MAX_MS = perfBudget(4000);

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_PLANETARY_ENERGY_GRID_SECRET = ['sk', 'proj', 'PlanetaryEnergyGridUplinkKey8058392146'].join('-');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo60=${tag}-${++importSeq}-${Date.now()}`);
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

function gitSync(cwd, args, extraEnv = {}, timeout = 240_000) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout,
  }).trim();
}

async function gitAsync(cwd, args, extraEnv = {}, timeout = 120_000) {
  const { stdout } = await execFileAsync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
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

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 60_000) {
  return spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
  });
}

// ============================================================================
// 160-Service Planetary Energy Grid Monorepo Templates
// ============================================================================

const GRID_SERVICES = Array.from({ length: SERVICE_COUNT }, (_, idx) => `svc-${String(idx + 1).padStart(3, '0')}`);

function buildArchManifestYaml() {
  const lines = [
    '# 160-Layer Planetary Energy Grid Monorepo Architecture Manifest (12,800,000 Layer-File Pairs)',
    'layers:',
  ];
  for (let i = 0; i < GRID_SERVICES.length; i += 1) {
    const svc = GRID_SERVICES[i];
    const forbidden = GRID_SERVICES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${svc}`);
    lines.push(`    globs: ["grid/${svc}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeEnergyGridUplinkDigest: grid/svc-160/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  grid/svc-160/src/unit.mjs: [computeEnergyGridUplinkDigest]');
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

function makeGridIndexTs(svcNum, svcName, extraComment = '') {
  const id = String(svcNum).padStart(3, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @planetary-energy-grid/${svcName}`,
    'export interface GridNodeSlice {',
    '  readonly gridZoneId: number;',
    '  readonly serviceCode: string;',
    '  readonly uplinkCapacityMbps: number;',
    '}',
    '',
    `export type Svc${id}GridNodeSlice = GridNodeSlice;`,
    '',
    `export const SVC_${id}_GRID_TIER = ${svcNum};`,
    '',
    `export function createSvc${id}GridNodeSlice(uplinkCapacityMbps: number): Svc${id}GridNodeSlice {`,
    `  return { gridZoneId: ${svcNum}, serviceCode: '${svcName}', uplinkCapacityMbps };`,
    '}',
    '',
    `export function estimateSvc${id}UplinkMbps(slice: Svc${id}GridNodeSlice, peakMultiplier: number): number {`,
    '  return slice.uplinkCapacityMbps * peakMultiplier + slice.gridZoneId;',
    '}',
    '',
  ].join('\n');
}

function makeSvc160BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in grid/svc-160/src/index.ts (#160 alphabetically)',
    'export interface GridNodeSlice {',
    '  readonly gridZoneId: number;',
    '  readonly serviceCode: string;',
    '  readonly uplinkCapacityMbps: number;',
    '}',
    '',
    'export type Svc160GridNodeSlice = GridNodeSlice;',
    '',
    'export const SVC_160_GRID_TIER = 160;',
    '',
    'export function createSvc160GridNodeSlice(uplinkCapacityMbps: number): Svc160GridNodeSlice {',
    "  const invalidZone: number = 'planetary-energy-grid-160-type-mismatch';",
    "  return { gridZoneId: invalidZone, serviceCode: 'svc-160', uplinkCapacityMbps };",
    '}',
    '',
    'export function estimateSvc160UplinkMbps(slice: Svc160GridNodeSlice, peakMultiplier: number): number {',
    '  return slice.uplinkCapacityMbps * peakMultiplier + slice.gridZoneId;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 160) {
    return [
      'export function computeEnergyGridUplinkDigest(gridRegion, activeNodes = 160) {',
      '  return `stub:${activeNodes}:${String(gridRegion)}`;',
      '}',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 80 || svcNum === 159) {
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
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 160) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeEnergyGridUplinkDigest } from '../src/unit.mjs';",
      '',
      "test('computeEnergyGridUplinkDigest aggregates svc-159 score and validates grid uplink bounds', () => {",
      "  assert.equal(computeEnergyGridUplinkDigest('leo-polar-grid'), 'grid-160:LEO-POLAR-GRID:27030');",
      "  assert.equal(computeEnergyGridUplinkDigest('mars-relay-grid', 10), 'grid-160:MARS-RELAY-GRID:3180');",
      "  assert.throws(() => computeEnergyGridUplinkDigest('   ', 10), RangeError);",
      "  assert.throws(() => computeEnergyGridUplinkDigest('leo-polar-grid', 0), RangeError);",
      "  assert.throws(() => computeEnergyGridUplinkDigest('leo-polar-grid', Number.NaN), TypeError);",
      '});',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 80 || svcNum === 159) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { computeSvc${id}Score } from '../src/unit.mjs';`,
      '',
      `test('computeSvc${id}Score computes verified Planetary Energy Grid ${id} uplink score', () => {`,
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
    `test('computeSvc${id}Score executes planetary energy grid ${id} formula', () => {`,
    `  assert.equal(computeSvc${id}Score(10), ${10 + svcNum});`,
    '});',
    '',
  ].join('\n');
}

function makeGridUnitImpl(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 160) {
    return [
      "import { computeSvc159Score } from '../../svc-159/src/unit.mjs';",
      '',
      'export function computeEnergyGridUplinkDigest(gridRegion, activeNodes = 160) {',
      '  const normalized = String(gridRegion).trim().toUpperCase();',
      '  if (!normalized || activeNodes <= 0) {',
      "    throw new RangeError('gridRegion and positive activeNodes are required');",
      '  }',
      '  const upstream = computeSvc159Score(activeNodes);',
      '  return `grid-160:${normalized}:${upstream}`;',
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

// --- Real Go Grid Uplink Router (`go test -json ./...` in wt-grid T2) ---
const GO_UPLINK_ROUTER_STUB = [
  'package uplink',
  '',
  'type GridLink struct {',
  '\tNodeID        string',
  '\tLatencyMicros int',
  '\tHopCount      int',
  '}',
  '',
  'func ComputeLinkMetric(latencyMicros, hopCount int) int {',
  '\treturn -1',
  '}',
  '',
  'func SelectBestUplinkNode(maxLatencyMicros int, links []GridLink) (string, bool) {',
  '\treturn "", false',
  '}',
  '',
].join('\n');

const GO_UPLINK_ROUTER_IMPL = [
  'package uplink',
  '',
  'type GridLink struct {',
  '\tNodeID        string',
  '\tLatencyMicros int',
  '\tHopCount      int',
  '}',
  '',
  'func ComputeLinkMetric(latencyMicros, hopCount int) int {',
  '\tif latencyMicros <= 0 || hopCount < 0 {',
  '\t\treturn 0',
  '\t}',
  '\treturn latencyMicros*10 + hopCount*250',
  '}',
  '',
  'func SelectBestUplinkNode(maxLatencyMicros int, links []GridLink) (string, bool) {',
  '\tif maxLatencyMicros <= 0 {',
  '\t\treturn "", false',
  '\t}',
  '\tbestID := ""',
  '\tbestLatency := 0',
  '\tbestHops := 0',
  '\tfound := false',
  '\tfor _, lk := range links {',
  '\t\tif lk.LatencyMicros <= 0 || lk.HopCount < 0 || lk.LatencyMicros > maxLatencyMicros {',
  '\t\t\tcontinue',
  '\t\t}',
  '\t\tif !found || lk.LatencyMicros < bestLatency ||',
  '\t\t\t(lk.LatencyMicros == bestLatency && lk.HopCount < bestHops) ||',
  '\t\t\t(lk.LatencyMicros == bestLatency && lk.HopCount == bestHops && lk.NodeID < bestID) {',
  '\t\t\tbestID = lk.NodeID',
  '\t\t\tbestLatency = lk.LatencyMicros',
  '\t\t\tbestHops = lk.HopCount',
  '\t\t\tfound = true',
  '\t\t}',
  '\t}',
  '\treturn bestID, found',
  '}',
  '',
].join('\n');

const GO_UPLINK_ROUTER_TEST = [
  'package uplink',
  '',
  'import "testing"',
  '',
  'func TestComputeLinkMetric(t *testing.T) {',
  '\tif got := ComputeLinkMetric(420, 3); got != 4950 {',
  '\t\tt.Fatalf("expected 4950, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestSelectBestUplinkNodeDeterministicTieBreak(t *testing.T) {',
  '\tlinks := []GridLink{',
  '\t\t{NodeID: "node-leo-02", LatencyMicros: 1800, HopCount: 2},',
  '\t\t{NodeID: "node-meo-01", LatencyMicros: 1800, HopCount: 2},',
  '\t\t{NodeID: "node-geo-03", LatencyMicros: 2400, HopCount: 1},',
  '\t}',
  '\tid, ok := SelectBestUplinkNode(2000, links)',
  '\tif !ok || id != "node-leo-02" {',
  '\t\tt.Fatalf("expected node-leo-02, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
  'func TestSelectBestUplinkNodeRejectsAboveSla(t *testing.T) {',
  '\tlinks := []GridLink{{NodeID: "node-deepspace", LatencyMicros: 9500, HopCount: 4}}',
  '\tif id, ok := SelectBestUplinkNode(5000, links); ok || id != "" {',
  '\t\tt.Fatalf("expected SLA rejection, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Real Python Sensor Telemetry QoS & Admission Policy (`python3 -m unittest` in wt-grid T2) ---
const PY_TELEMETRY_QOS_STUB = [
  'def evaluate_sensor_admission(sensor_id: str, stale_sensors: set[str], loss_rate_pct: float = 0.05, max_loss_pct: float = 0.20) -> str:',
  '    return "UNKNOWN"',
  '',
  'def is_valid_sensor_key(token: str) -> bool:',
  '    return False',
  '',
].join('\n');

const PY_TELEMETRY_QOS_IMPL = [
  'def evaluate_sensor_admission(sensor_id: str, stale_sensors: set[str], loss_rate_pct: float = 0.05, max_loss_pct: float = 0.20) -> str:',
  '    cleaned = sensor_id.strip().upper()',
  '    if not cleaned:',
  '        raise ValueError("sensor_id must be non-empty")',
  '    if cleaned in {s.upper() for s in stale_sensors}:',
  '        return "STALE_SHED"',
  '    if loss_rate_pct < 0.0 or loss_rate_pct > max_loss_pct:',
  '        return "REJECT_SLA"',
  '    return "ADMITTED"',
  '',
  '',
  'def is_valid_sensor_key(token: str) -> bool:',
  '    if not token.startswith("IOT_") or len(token) < 6 or len(token) > 36:',
  '        return False',
  '    body = token[4:]',
  '    return all(ch.isalnum() or ch in {"_", "-"} for ch in body)',
  '',
].join('\n');

const PY_TELEMETRY_QOS_TEST = [
  'import unittest',
  'from telemetry_policy import evaluate_sensor_admission, is_valid_sensor_key',
  '',
  '',
  'class TestTelemetryQosPolicy(unittest.TestCase):',
  '    def test_stale_sensor_shed(self):',
  '        self.assertEqual(evaluate_sensor_admission("SENS-01", {"SENS-01"}), "STALE_SHED")',
  '',
  '    def test_loss_rate_sla_and_admitted_states(self):',
  '        self.assertEqual(evaluate_sensor_admission("TELEM-02", set(), loss_rate_pct=0.45, max_loss_pct=0.20), "REJECT_SLA")',
  '        self.assertEqual(evaluate_sensor_admission("TELEM-02", {"SENS-01"}, loss_rate_pct=0.08), "ADMITTED")',
  '',
  '    def test_sensor_key_and_empty_sensor_validation(self):',
  '        self.assertTrue(is_valid_sensor_key("IOT_grid_svc-160"))',
  '        self.assertFalse(is_valid_sensor_key("legacy-sensor"))',
  '        with self.assertRaises(ValueError):',
  '            evaluate_sensor_admission("   ", set())',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// ULTRA-FAST `git fast-import` 80,000-File Seeding + `git checkout -f HEAD` +
// `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable` +
// Linked Worktree (`wt-grid`)
// ============================================================================

async function seedViaGitFastImport(mainRepo, rootEntries, sharedTsconfig) {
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

  // Mark :1 = shared tsconfig.json blob reused across all 160 services!
  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  const commitMsg = 'feat(grid): seed 80,000-file 160-service planetary energy grid monorepo';
  const commitMsgBytes = Buffer.byteLength(commitMsg, 'utf8');
  await pushStr(
    [
      'commit refs/heads/main',
      'mark :2',
      'author Planetary Energy Grid Release <release@planetary-energy-grid.local> 1767225600 +0000',
      'committer Planetary Energy Grid Release <release@planetary-energy-grid.local> 1767225600 +0000',
      `data ${commitMsgBytes}`,
      commitMsg,
      '',
    ].join('\n'),
  );

  for (const [relPath, content] of rootEntries) {
    await pushInlineFile(relPath, content);
  }

  for (let s = 0; s < GRID_SERVICES.length; s += 1) {
    const svcNum = s + 1;
    const id = String(svcNum).padStart(3, '0');
    const svc = GRID_SERVICES[s];

    await pushInlineFile(
      `grid/${svc}/package.json`,
      `${JSON.stringify({ name: `@planetary-energy-grid/${svc}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
    );
    await pushStr(`M 100644 :1 grid/${svc}/tsconfig.json\n`);
    await pushInlineFile(`grid/${svc}/src/index.ts`, makeGridIndexTs(svcNum, svc));
    await pushInlineFile(`grid/${svc}/src/unit.mjs`, makeDefaultUnitMjs(svcNum));
    await pushInlineFile(`grid/${svc}/tests/unit.test.mjs`, makeDefaultUnitTestMjs(svcNum));

    const handlerCount = FILES_PER_SERVICE - 5; // 495 per service -> 500 exact files per service!
    for (let h = 1; h <= handlerCount; h += 1) {
      const hStr = String(h).padStart(3, '0');
      const opCode = svcNum * 1000 + h;
      const handlerContent = `import type { GridNodeSlice } from '../index.js';\nexport const GRID_SVC_${id}_HANDLER_${hStr}_ID = ${opCode};\nexport function handleGridUplink${id}_${hStr}(slice: GridNodeSlice, multiplier: number): number { return slice.gridZoneId + multiplier + ${opCode}; }\n`;
      await pushInlineFile(`grid/${svc}/src/handlers/handler-${hStr}.ts`, handlerContent);
    }
  }

  await pushStr('\ndone\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

async function createPlanetaryEnergyGrid80kSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-planetary-energy-grid-80k-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const wtGrid = join(root, 'wt-grid');
    const dshHome = join(root, 'dsh-home');

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    const rootEntries = [
      ['.gitignore', ['node_modules/', 'dist/', 'grid/*/dist/', '__pycache__/', '*.pyc', '.env.local', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          {
            name: 'planetary-energy-grid-80k-monorepo',
            private: true,
            type: 'module',
            workspaces: ['grid/*'],
          },
          null,
          2,
        )}\n`,
      ],
      [
        'README.md',
        '# Planetary Energy Grid Monorepo (80,000 Files / 160 Services / 12,800,000 Layer-File Pairs / Real `git fast-import` + `git gc` + `multi-pack-index` + `commit-graph` / Linked `git worktree`)\n\n160 Planetary Energy Grid services (`grid/svc-001` .. `grid/svc-160`) x 500 tracked files = 80,000 real tracked files, 160 separate `tsconfig.json`s (no root `tsconfig.json`), 160-layer `.berrycode/arch-manifest.yaml` (12,800,000 layer-file pairs), seeded via single-stream `git fast-import` + `git checkout -f HEAD` + `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable`, linked `git worktree` (`wt-grid`), plus Go grid uplink router and Python sensor telemetry QoS policy services.\n',
      ],
      [
        'docs/PLANETARY_ENERGY_GRID_ARCH.md',
        [
          '# Planetary Energy Grid Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-12-02',
          'Version: 13.0.0',
          '',
          'Strict 160-layer unidirectional Planetary Energy Grid DAG (`grid/svc-001` through `grid/svc-160`) verified across 80,000 packed tracked files (12,800,000 layer-file pairs) with `multi-pack-index` + `commit-graph` acceleration, linked `wt-grid` worktree sharing one external `state.db`, TypeScript grid uplink digest (`grid/svc-160/src/unit.mjs` with 100% V8 diff coverage), Go grid uplink router, and Python sensor telemetry QoS admission policy engine.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml()],
      [
        '.berrycode/specs/planetary-energy-grid-160layer-contract.md',
        [
          '# Planetary Energy Grid 160-Layer Contract',
          '',
          '- Lower grid services (`svc-001..svc-159`) must never import from higher services (single-line or multi-line).',
          '- `computeEnergyGridUplinkDigest` is canonically owned by `grid/svc-160/src/unit.mjs`.',
          '- Every grid service maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
          '- Packed object storage (`git fast-import` + `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable`) and linked worktrees (`wt-grid`) share a single external `state.db`.',
          '',
        ].join('\n'),
      ],
      // Go Grid Uplink Router (`go test -json ./...` in wt-grid T2)
      ['services/uplink-router-go/go.mod', 'module example.com/grid/uplinkrouter\n\ngo 1.21\n'],
      ['services/uplink-router-go/uplink/uplink.go', GO_UPLINK_ROUTER_STUB],
      ['services/uplink-router-go/uplink/uplink_test.go', GO_UPLINK_ROUTER_TEST],
      // Python Sensor Telemetry QoS Policy (`python3 -m unittest` in wt-grid T2)
      ['services/telemetry-qos-py/pyproject.toml', '[project]\nname = "grid-telemetry-qos-policy"\nversion = "0.1.0"\n'],
      ['services/telemetry-qos-py/telemetry_policy.py', PY_TELEMETRY_QOS_STUB],
      ['services/telemetry-qos-py/tests/test_telemetry_policy.py', PY_TELEMETRY_QOS_TEST],
    ];

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Planetary Energy Grid Release']);
    gitSync(mainRepo, ['config', 'user.email', 'release@planetary-energy-grid.local']);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);

    // CRITICAL SPEED TECHNIQUE: Stream ALL 70,012 real tracked files via a single `git fast-import`!
    const tFastImport0 = performance.now();
    await seedViaGitFastImport(mainRepo, rootEntries, makeServiceTsconfig());
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    // Materialize all 70,012 files into working tree + index via `git checkout -f HEAD`
    // (checkout.workers=0 = parallel checkout across all cores for 80k-file materialization!)
    const tCheckout0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'checkout', '-f', '-q', 'HEAD'], {}, 180_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    // Pack ALL 80,000+ objects AND refs via REAL `git gc --quiet`!
    const tGc0 = performance.now();
    gitSync(mainRepo, ['gc', '--quiet'], {}, 240_000);
    const gitGcMs = Math.round(performance.now() - tGc0);

    // REAL `git multi-pack-index write` (MIDX) over the packed object store!
    const tMidx0 = performance.now();
    gitSync(mainRepo, ['multi-pack-index', 'write'], {}, 120_000);
    const midxMs = Math.round(performance.now() - tMidx0);

    // REAL `git commit-graph write --reachable` over the packed commit DAG!
    const tCommitGraph0 = performance.now();
    gitSync(mainRepo, ['commit-graph', 'write', '--reachable'], {}, 120_000);
    const commitGraphMs = Math.round(performance.now() - tCommitGraph0);

    // Create REAL linked git worktree (`wt-grid`) from the 80,000-file packed object store
    // + one-time `git update-index --refresh` (after racy-git 1s window) so BOTH stat caches are warm!
    const tWt0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'worktree', 'add', '-q', '-b', 'grid/canary', wtGrid], {}, 180_000);
    await new Promise((r) => setTimeout(r, 1050));
    await Promise.all([
      gitAsync(mainRepo, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
      gitAsync(wtGrid, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
    ]);
    const wtMs = Math.round(performance.now() - tWt0);

    // Wire gitignored node_modules/.bin/tsc symlink in BOTH worktrees
    for (const checkout of [mainRepo, wtGrid]) {
      const binDir = join(checkout, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(TSC_BIN, join(binDir, 'tsc'));
    }

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      mainRepo,
      wtGrid,
      dshHome,
      seedMs,
      fastImportMs,
      checkoutMs,
      gitGcMs,
      midxMs,
      commitGraphMs,
      wtMs,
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
// Main Live Execution (80,000-File 160-Service Planetary Energy Grid Monorepo)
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
  sandbox = await createPlanetaryEnergyGrid80kSandbox();
  const { mainRepo, wtGrid, dshHome, seedMs, fastImportMs, checkoutMs, gitGcMs, midxMs, commitGraphMs, wtMs } = sandbox;

  console.log(
    'Large-Project Demo #60: 80,000-File 160-Service Planetary Energy Grid Monorepo (12,800,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-grid)',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Worktree  : ${wtGrid}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 80,000-File `git gc` + midx + commit-graph Packed Repo + Linked Worktree `wt-grid` Scale Benchmark
  // ==========================================================================
  stage(1, '80,000-File git gc + midx + commit-graph Packed Repo + Linked Worktree wt-grid Scale Benchmark');

  const trackedGridFiles = gitSync(mainRepo, ['ls-files', 'grid']).split('\n').filter(Boolean);
  assert.equal(
    trackedGridFiles.length,
    TOTAL_GRID_FILES,
    `Expected 80,000 tracked grid files, got ${trackedGridFiles.length}`,
  );
  const trackedTotal = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean).length;
  assert.equal(existsSync(join(mainRepo, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const svcTsconfigs = GRID_SERVICES.filter((s) => existsSync(join(mainRepo, `grid/${s}/tsconfig.json`)));
  assert.equal(svcTsconfigs.length, SERVICE_COUNT, `Expected 160 separate tsconfig.json files, got ${svcTsconfigs.length}`);

  // Verify real `git gc --quiet` packed objects + packed-refs!
  const packDir = join(mainRepo, '.git', 'objects', 'pack');
  assert.equal(existsSync(packDir), true, 'Expected .git/objects/pack directory after git fast-import + git gc');
  const packEntries = readdirSync(packDir);
  const packFiles = packEntries.filter((f) => f.endsWith('.pack'));
  const idxFiles = packEntries.filter((f) => f.endsWith('.idx'));
  assert.ok(packFiles.length >= 1, `Expected >= 1 .pack file after git gc, got: ${packEntries.join(', ')}`);
  assert.ok(idxFiles.length >= 1, `Expected >= 1 .idx file after git gc, got: ${packEntries.join(', ')}`);
  const packBytes = packFiles.reduce((acc, f) => acc + statSync(join(packDir, f)).size, 0);
  const packedRefsExists = existsSync(join(mainRepo, '.git', 'packed-refs'));

  // Verify REAL multi-pack-index + commit-graph written and integrity-verified!
  const midxPath = join(packDir, 'multi-pack-index');
  const commitGraphPath = join(mainRepo, '.git', 'objects', 'info', 'commit-graph');
  assert.equal(existsSync(midxPath), true, 'Expected .git/objects/pack/multi-pack-index after git multi-pack-index write');
  assert.equal(existsSync(commitGraphPath), true, 'Expected .git/objects/info/commit-graph after git commit-graph write --reachable');
  const midxBytes = statSync(midxPath).size;
  const commitGraphBytes = statSync(commitGraphPath).size;
  gitSync(mainRepo, ['multi-pack-index', 'verify'], {}, 120_000);
  gitSync(mainRepo, ['commit-graph', 'verify'], {}, 120_000);

  // Verify inspectGitHead resolves packed-refs and identical commonDir across main-repo & wt-grid!
  const headShaMain = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const headShaWt = gitSync(wtGrid, ['rev-parse', 'HEAD']);
  assert.equal(headShaMain, headShaWt);
  const hiMain = inspectGitHead(mainRepo);
  const hiWt = inspectGitHead(wtGrid);
  assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
  assert.equal(hiWt.ok, true, `inspectGitHead(wtGrid) failed: ${hiWt.ok ? '' : hiWt.detail}`);
  assert.equal(hiMain.headOid, headShaMain, `inspectGitHead(mainRepo) headOid mismatch: ${hiMain.headOid} vs ${headShaMain}`);
  assert.equal(hiWt.headOid, headShaWt, `inspectGitHead(wtGrid) headOid mismatch: ${hiWt.headOid} vs ${headShaWt}`);
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiWt.commonDir), 'main-repo and wt-grid must share identical commonDir');

  // midx + commit-graph must be visible from the linked worktree via shared commonDir!
  assert.equal(existsSync(join(hiWt.commonDir, 'objects', 'pack', 'multi-pack-index')), true, 'midx must be visible from wt-grid commonDir');
  assert.equal(existsSync(join(hiWt.commonDir, 'objects', 'info', 'commit-graph')), true, 'commit-graph must be visible from wt-grid commonDir');

  // Verify linked worktree + shared external state.db via --git-common-dir
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtGrid, '.git')).isFile(), true);
  const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtList.length, 2, `Expected 2 active worktrees, got ${wtList.length}`);
  assert.ok(wtList.includes(mainRepo) && wtList.includes(wtGrid));

  const [revMain, revGrid] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtGrid, ['rev-parse', '--git-common-dir']),
  ]);
  assert.equal(revMain.exitCode, 0);
  assert.equal(revGrid.exitCode, 0);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbGrid = resolveExternalDbPath(resolve(wtGrid, revGrid.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbGrid.dbPath, 'main-repo and wt-grid MUST resolve identical external state.db');
  assert.equal(dbMain.repoHash, dbGrid.repoHash);
  const sharedDbPath = dbMain.dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared state.db under DSH_HOME, got ${sharedDbPath}`);

  // 1a. Pure-Node scanIndexClean inside verifyGitControlPlane on 80,000 tracked files (< 200ms base, 0 ENOBUFS!)
  const cpMainSamples = [];
  const cpWtSamples = [];
  for (let i = 0; i < 5; i += 1) {
    const tM = performance.now();
    const cpM = await verifyGitControlPlane(mainRepo);
    cpMainSamples.push(performance.now() - tM);
    assert.equal(cpM.ok, true, `verifyGitControlPlane failed on main-repo (80k): ${cpM.detail}`);
    assert.match(cpM.digest, /^[0-9a-f]{64}$/);

    const tW = performance.now();
    const cpW = await verifyGitControlPlane(wtGrid);
    cpWtSamples.push(performance.now() - tW);
    assert.equal(cpW.ok, true, `verifyGitControlPlane failed on wt-grid (80k): ${cpW.detail}`);
    assert.match(cpW.digest, /^[0-9a-f]{64}$/);
  }
  const cpMainFirstMs = cpMainSamples[0];
  const cpMainMedianMs = median(cpMainSamples);
  const cpWtMedianMs = median(cpWtSamples);
  const scanIndexCleanBudgetMs = machineBudget(SCAN_INDEX_CLEAN_MAX_MS);
  if (cpMainFirstMs >= scanIndexCleanBudgetMs || cpWtSamples[0] >= scanIndexCleanBudgetMs) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:136,192 verifyGitControlPlane() first-call reached >= ${scanIndexCleanBudgetMs}ms (base ${SCAN_INDEX_CLEAN_MAX_MS}ms) on ${trackedTotal} packed files with midx+commit-graph (mainFirst=${cpMainFirstMs.toFixed(1)}ms, wtFirst=${cpWtSamples[0].toFixed(1)}ms).`,
    );
  }
  assert.ok(
    cpMainMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 80,000 files (main), got median=${cpMainMedianMs.toFixed(1)}ms`,
  );
  assert.ok(
    cpWtMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 80,000 files (wt-grid), got median=${cpWtMedianMs.toFixed(1)}ms`,
  );

  // 1b. Clean initial status on BOTH 80k packed worktrees (midx + commit-graph active)
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean packed main-repo');
  assert.deepEqual(await listDirtyPaths(wtGrid), [], 'Expected clean packed wt-grid');

  // 1c. O(dirty) capture + reconcile benchmark across 80,000 real packed tracked files (< 4,000ms median on BOTH!)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'grid/svc-001/src/handlers/handler-001.ts';
  const benchOrig = readFileSync(join(mainRepo, benchRel), 'utf8');
  const runDirtyCycle = async (targetRepo, tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(targetRepo, ['grid/svc-001/tests/unit.test.mjs']);
    writeFileSync(join(targetRepo, benchRel), `${benchOrig}// bench80k:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot: targetRepo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['grid/svc-001/src/**'],
      lockedPaths: ['grid/svc-001/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected 80k benchmark cycle ok on ${targetRepo}, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  const coldDirtyMs = await runDirtyCycle(mainRepo, 'cold-warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 3; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(mainRepo, `iter-${i}`));
  }
  writeFileSync(join(mainRepo, benchRel), benchOrig, 'utf8');

  const wtDirtyColdMs = await runDirtyCycle(wtGrid, 'wt-grid-cold');
  const wtDirtyWarmSamples = [];
  for (let i = 1; i <= 3; i += 1) {
    wtDirtyWarmSamples.push(await runDirtyCycle(wtGrid, `wt-grid-warm-${i}`));
  }
  writeFileSync(join(wtGrid, benchRel), benchOrig, 'utf8');

  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  const wtDirtyMs = median(wtDirtyWarmSamples);
  assert.ok(medianDirtyMs < DIRTY_MEDIAN_MAX_MS, `Expected O(dirty) median < ${DIRTY_MEDIAN_MAX_MS}ms on 80,000 files (main), got ${medianDirtyMs.toFixed(1)}ms`);
  assert.ok(wtDirtyMs < DIRTY_MEDIAN_MAX_MS, `Expected O(dirty) median < ${DIRTY_MEDIAN_MAX_MS}ms on 80,000 files (wt-grid), got ${wtDirtyMs.toFixed(1)}ms`);
  if (medianDirtyMs > machineBudget(2000) || wtDirtyMs > machineBudget(2000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:250 O(dirty) capture+reconcile exceeded 2000ms on ${trackedTotal} packed files with midx+commit-graph (mainMedian=${medianDirtyMs.toFixed(1)}ms, cold=${coldDirtyMs.toFixed(1)}ms; wtGridMedian=${wtDirtyMs.toFixed(1)}ms, cold=${wtDirtyColdMs.toFixed(1)}ms).`,
    );
  }

  // 1d. Atomic `git cat-file` firewall rollback verification at 80,000 packed files
  const snapBlocked = await gitEngine.capturePreDispatchSnapshot(mainRepo, ['grid/svc-160/tests/unit.test.mjs']);
  const strayRel = 'grid/svc-160/src/handlers/handler-495.ts';
  const strayOrig = readFileSync(join(mainRepo, strayRel), 'utf8');
  const strayHeadBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${strayRel}`], {
    cwd: mainRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(strayOrig, strayHeadBlob, 'Expected clean tracked file to match git cat-file blob HEAD');

  writeFileSync(join(mainRepo, strayRel), `${strayOrig}// unauthorized-tamper-80k\n`, 'utf8');
  const tRb0 = performance.now();
  const recBlocked = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapBlocked,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['grid/svc-001/src/**'],
    lockedPaths: ['grid/svc-160/tests/unit.test.mjs'],
  });
  const rollbackMs = performance.now() - tRb0;
  assert.equal(recBlocked.ok, false, 'Expected out-of-scope tamper to grid/svc-160 to be blocked');
  assert.equal(recBlocked.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBlocked.rolledBackPaths.includes(strayRel));
  assert.equal(readFileSync(join(mainRepo, strayRel), 'utf8'), strayHeadBlob, 'Atomic git cat-file rollback must restore file byte-exact');
  const strayDirLeftovers = readdirSync(dirname(join(mainRepo, strayRel))).filter((f) => f.startsWith('.berry-rb-'));
  assert.deepEqual(strayDirLeftovers, [], `Expected 0 leftover .berry-rb-* temp files, found: ${strayDirLeftovers.join(', ')}`);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected main-repo clean immediately after atomic git cat-file rollback');

  console.log(
    `Scale verified : 160 services x 500 = ${trackedGridFiles.length} grid files (${trackedTotal} tracked) | git fast-import=${(fastImportMs).toFixed(1)}ms, checkout=${(checkoutMs).toFixed(1)}ms, gc=${(gitGcMs).toFixed(1)}ms, midx=${(midxMs).toFixed(1)}ms, commitGraph=${(commitGraphMs).toFixed(1)}ms, wt=${(wtMs).toFixed(1)}ms (totalSeed=${(seedMs).toFixed(1)}ms) | packed=${packFiles.length} pack (${Math.round(packBytes / 1024)}KB, packed-refs=${packedRefsExists}) | midx=VERIFIED (${midxBytes}B) commitGraph=VERIFIED (${commitGraphBytes}B) | 2 worktrees (main, wt-grid) | tsconfigs=160 (no root) | layers=160 (${LAYER_FILE_PAIRS} pairs)`,
  );
  console.log(
    `Shared state.db: repoHash=${dbMain.repoHash} | dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=${cpMainMedianMs.toFixed(1)}ms (first=${cpMainFirstMs.toFixed(1)}ms) wt=${cpWtMedianMs.toFixed(1)}ms (< ${SCAN_INDEX_CLEAN_MAX_MS}ms base, ${scanIndexCleanBudgetMs}ms budget) | ENOBUFS=0`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms | cold=${coldDirtyMs.toFixed(1)}ms | wt=${wtDirtyMs.toFixed(1)}ms (wtCold=${wtDirtyColdMs.toFixed(1)}ms, < 4000ms on 80,000 packed files) | atomicCatFileRollback=PASS (${rollbackMs.toFixed(1)}ms, leftovers=0)`,
  );

  // ==========================================================================
  // Stage 2 — 160-Package allMode (160/160 tsconfigs!) + 80,000-File tscRepoDigest Cold vs Cached + 12,800,000-Pair arch-fitness (Packed HEAD Fast-Path!)
  // ==========================================================================
  stage(
    2,
    '160-Package allMode (160/160 tsconfigs!) + 80,000-File tscRepoDigest Cold vs Cached + 12,800,000-Pair arch-fitness (Packed HEAD Fast-Path)',
  );

  // 2a. Verify detectNativeAnalyzers(mainRepo, []) and detectNativeAnalyzers(wtGrid, []) discover ALL 160/160 tsconfigs!
  const tAllMode = performance.now();
  const allModeTscSpecs = detectNativeAnalyzers(mainRepo, []).filter((s) => s.name === 'tsc');
  const allModeMs = performance.now() - tAllMode;
  assert.equal(
    allModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected allMode detectNativeAnalyzers(mainRepo, []) to discover 160/160 tsconfigs, got ${allModeTscSpecs.length}`,
  );
  const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
  assert.ok(allModeCfgs.includes('grid/svc-001/tsconfig.json'));
  assert.ok(allModeCfgs.includes('grid/svc-080/tsconfig.json'));
  assert.ok(allModeCfgs.includes('grid/svc-160/tsconfig.json'));

  const wtAllModeTscSpecs = detectNativeAnalyzers(wtGrid, []).filter((s) => s.name === 'tsc');
  assert.equal(
    wtAllModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected wt-grid allMode to discover 160/160 tsconfigs, got ${wtAllModeTscSpecs.length}`,
  );

  // 2b. Dirty grid/svc-001, grid/svc-080, grid/svc-160 (real TS2322 in svc-160!)
  const dirtyTsPaths = DIRTY_TSC_SERVICES.map((s) => `grid/${s}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(mainRepo, rel), 'utf8'));
  }

  const detectedDirtyTsc = detectNativeAnalyzers(mainRepo, dirtyTsPaths).filter((s) => s.name === 'tsc');
  assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

  writeFileSync(
    join(mainRepo, 'grid/svc-001/src/index.ts'),
    `${origIndexContents.get('grid/svc-001/src/index.ts')}// dirty-stage2:svc-001\n`,
    'utf8',
  );
  writeFileSync(
    join(mainRepo, 'grid/svc-080/src/index.ts'),
    `${origIndexContents.get('grid/svc-080/src/index.ts')}// dirty-stage2:svc-080\n`,
    'utf8',
  );
  writeFileSync(join(mainRepo, 'grid/svc-160/src/index.ts'), makeSvc160BrokenIndexTs(), 'utf8');

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in grid/svc-160/src/index.ts');
  const ts2322 = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'grid/svc-160/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(ts2322, `Expected TS2322 finding in grid/svc-160/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

  // 2c. Fix grid/svc-160/src/index.ts -> measure 80,000-file cold vs cached tscRepoDigest speedup!
  writeFileSync(
    join(mainRepo, 'grid/svc-160/src/index.ts'),
    `${origIndexContents.get('grid/svc-160/src/index.ts')}// fixed-stage2:svc-160\n`,
    'utf8',
  );

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing svc-160, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  assert.ok(cachedMs < coldMs, `Expected cached (${cachedMs.toFixed(1)}ms) faster than cold (${coldMs.toFixed(1)}ms)`);

  if (cachedMs > machineBudget(1000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/native-analyzers.ts:68-104 tscRepoDigest() cached re-run took ${cachedMs.toFixed(1)}ms on ${trackedTotal} packed files with midx+commit-graph (cold=${coldMs.toFixed(1)}ms, ${speedup.toFixed(2)}x).`,
    );
  }

  // 2d. 12,800,000-pair arch-fitness: verify Packed `HEAD` `git grep` fast-path on BOTH packed main & packed wt-grid!
  const mainPackActive =
    existsSync(join(hiMain.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiMain.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  const wtPackActive =
    existsSync(join(hiWt.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiWt.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  assert.equal(mainPackActive, true, 'Packed HEAD fast-path packfile must be visible from main-repo');
  assert.equal(wtPackActive, true, 'Packed HEAD fast-path packfile must be visible from wt-grid via commonDir');

  // Directly verify `git grep -l -a -F ... HEAD` operates cleanly against the packfile (+midx) in BOTH worktrees
  const probeGrepMain = gitSync(mainRepo, ['grep', '-l', '-a', '-F', '-e', 'computeEnergyGridUplinkDigest', 'HEAD', '--', 'grid/svc-160']);
  const probeGrepWt = gitSync(wtGrid, ['grep', '-l', '-a', '-F', '-e', 'computeEnergyGridUplinkDigest', 'HEAD', '--', 'grid/svc-160']);
  assert.ok(probeGrepMain.includes('HEAD:grid/svc-160/src/unit.mjs'));
  assert.ok(probeGrepWt.includes('HEAD:grid/svc-160/src/unit.mjs'));

  // Replicate engines/src/arch-fitness.ts forbidTokens() + gitGrepCandidates() pattern budget to
  // detect whether the packed HEAD git-grep fast-path is ACTUALLY eligible at 160 layers.
  // gitGrepCandidates() bails to a working-tree walk when pats.length > 1024 (arch-fitness.ts:141).
  const archManifestText = readFileSync(join(mainRepo, '.berrycode/arch-manifest.yaml'), 'utf8');
  const forbidTokenSet = new Set();
  for (const m of archManifestText.matchAll(/"\*\*\/([^/*?]+)\/\*\*"/g)) forbidTokenSet.add(`${m[1]}/`);
  const ownerSymCount = 1; // canonical owner computeEnergyGridUplinkDigest
  const archGrepPatternCount = forbidTokenSet.size + ownerSymCount;
  const ARCH_GREP_PATTERN_CAP = 1024; // packages/engines/src/arch-fitness.ts:141
  const archFastPathEligible = archGrepPatternCount <= ARCH_GREP_PATTERN_CAP;

  const rssBeforeArch = process.memoryUsage().rss;

  const tArchInc = performance.now();
  const archIncClean = runArchFitnessCheck(mainRepo, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings on main: ${JSON.stringify(archIncClean)}`);

  const tArchIncWt = performance.now();
  const archIncWtClean = runArchFitnessCheck(wtGrid, dirtyTsPaths);
  const archIncWtMs = performance.now() - tArchIncWt;
  assert.equal(archIncWtClean.length, 0, `Unexpected incremental arch findings on wt-grid: ${JSON.stringify(archIncWtClean)}`);

  const tArchFull = performance.now();
  const archFullClean = runArchFitnessCheck(mainRepo, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings on packed main: ${JSON.stringify(archFullClean)}`);

  const tArchWtFull = performance.now();
  const archWtFullClean = runArchFitnessCheck(wtGrid, []);
  const archWtFullMs = performance.now() - tArchWtFull;
  assert.equal(archWtFullClean.length, 0, `Unexpected full-repo arch findings on packed wt-grid: ${JSON.stringify(archWtFullClean)}`);

  const rssAfterArch = process.memoryUsage().rss;
  const archRssDeltaMb = (rssAfterArch - rssBeforeArch) / (1024 * 1024);
  if (rssAfterArch > 1024 * 1024 * 1024) {
    exposedBugs.push(
      `[MEM] packages/engines/src/arch-fitness.ts:159-164 runArchFitnessCheck() RSS reached ${Math.round(rssAfterArch / (1024 * 1024))}MB (delta=${archRssDeltaMb.toFixed(1)}MB) during 12,800,000-pair scans on ${trackedTotal} packed files — possible memory blowup.`,
    );
  }

  if (archFullMs > machineBudget(4000) || archWtFullMs > machineBudget(4000)) {
    if (!archFastPathEligible) {
      exposedBugs.push(
        `[BUG] packages/engines/src/arch-fitness.ts:141 gitGrepCandidates() hard-caps grep patterns at 1024 (pats.length > 1024 -> return null). The 160-layer manifest yields ${forbidTokenSet.size} forbid tokens + ${ownerSymCount} canonical owner = ${archGrepPatternCount} patterns > 1024, so the packed HEAD git-grep fast-path is silently DISABLED and runArchFitnessCheck(..., []) falls back to a full working-tree walk + per-file read on 80,000 files x 160 layers (12,800,000 pairs): main=${archFullMs.toFixed(1)}ms, wtGrid=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental). Repos with <= 1024 patterns keep the fast-path; >= 1025-layer DAGs silently lose packed-HEAD acceleration.`,
      );
    } else {
      exposedBugs.push(
        `[PERF] packages/engines/src/arch-fitness.ts:159-164 runArchFitnessCheck(..., []) packed HEAD full-repo scan on 80,000 files x 160 layers (12,800,000 pairs) took main=${archFullMs.toFixed(1)}ms, wtGrid=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 3 files).`,
      );
    }
  }

  // 2e. Multi-line static import & multi-line dynamic import() svc-001 -> svc-160 on BOTH packed main AND packed wt-grid!
  const multiLineIllegalTs = [
    '// Multi-line upward import torture test (grid/svc-001 -> grid/svc-160)',
    'import {',
    '  SVC_160_GRID_TIER,',
    "} from '../../svc-160/src/index.ts';",
    '',
    'export const BAD_UPWARD_GRID_REF = SVC_160_GRID_TIER;',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'grid/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');

  const multiLineIncFindings = runArchFitnessCheck(mainRepo, ['grid/svc-001/src/index.ts']);
  const multiLineFullFindings = runArchFitnessCheck(mainRepo, []);
  const incHit = multiLineIncFindings.find(
    (f) => f.path === 'grid/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  const fullHit = multiLineFullFindings.find(
    (f) => f.path === 'grid/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
  if (!fullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line illegal upward import in grid/svc-001/src/index.ts.',
    );
  }
  assert.ok(fullHit, `Full-repo packed arch-fitness missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);

  const multiLineDynImportTs = [
    '// Multi-line dynamic import() torture test (grid/svc-001 -> grid/svc-160)',
    'export async function loadIllegalSvc160() {',
    '  return import(',
    "    '../../svc-160/src/index.ts'",
    '  );',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'grid/svc-001/src/index.ts'), multiLineDynImportTs, 'utf8');
  const dynFullFindings = runArchFitnessCheck(mainRepo, []);
  const dynHit = dynFullFindings.find(
    (f) => f.path === 'grid/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!dynHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:12,155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line dynamic import() in grid/svc-001/src/index.ts.',
    );
  }
  assert.ok(dynHit, `Full-repo packed arch-fitness missed multi-line dynamic import(): ${JSON.stringify(dynFullFindings)}`);

  // Also verify packed HEAD + dirty merge on linked worktree `wt-grid`!
  const wtSvc001Orig = readFileSync(join(wtGrid, 'grid/svc-001/src/index.ts'), 'utf8');
  writeFileSync(join(wtGrid, 'grid/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');
  const wtFullIllegalFindings = runArchFitnessCheck(wtGrid, []);
  const wtFullHit = wtFullIllegalFindings.find(
    (f) => f.path === 'grid/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!wtFullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(wtGrid, []) missed dirty multi-line upward import in linked worktree wt-grid.',
    );
  }
  assert.ok(wtFullHit, `Packed wt-grid full-repo arch-fitness missed multi-line import: ${JSON.stringify(wtFullIllegalFindings)}`);
  writeFileSync(join(wtGrid, 'grid/svc-001/src/index.ts'), wtSvc001Orig, 'utf8');

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(mainRepo, rel), orig, 'utf8');
  }

  console.log(
    `allMode 160-pkg: detectNativeAnalyzers(mainRepo, []) discovered ${allModeTscSpecs.length}/160 tsconfigs (wt=${wtAllModeTscSpecs.length}/160, ${allModeMs.toFixed(1)}ms) | dirty=3/3 [svc-001, svc-080, svc-160] | caught TS2322 in grid/svc-160/src/index.ts (${failMs.toFixed(1)}ms)`,
  );
  console.log(
    `80k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 80,000-file packed digest) | speedup=${speedup.toFixed(2)}x`,
  );
  console.log(
    `Arch-fitness80k: packedHeadGrepProbe(main&wt)=VERIFIED | incremental(3 files) main=${archIncMs.toFixed(1)}ms wt=${archIncWtMs.toFixed(1)}ms | full-repo(80,000 files x 160 layers = 12,800,000 pairs) main=${archFullMs.toFixed(1)}ms wt=${archWtFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT`,
  );
  console.log(
    `Arch fast-path : forbidTokens=${forbidTokenSet.size} + ownerSyms=${ownerSymCount} = ${archGrepPatternCount} grep patterns | cap=1024 | engineFastPath=${archFastPathEligible ? 'ELIGIBLE' : 'BYPASSED(>1024 cap -> working-tree fallback)'}`,
  );
  console.log(
    `Arch mem watch : rssBefore=${Math.round(rssBeforeArch / (1024 * 1024))}MB rssAfter=${Math.round(rssAfterArch / (1024 * 1024))}MB delta=${archRssDeltaMb.toFixed(1)}MB (12,800,000 pairs, ${archFastPathEligible ? 'packed HEAD git grep fast-path' : 'working-tree fallback (>1024 pattern cap)'}, no materialized matrix)`,
  );

  // ==========================================================================
  // Stage 3 — Dual-Worktree 80k Execution (Main T3 V8 100% + wt-grid T2 Go + Python) + 80k Crash Recovery
  // ==========================================================================
  stage(
    3,
    'Dual-Worktree 80k Execution (Main T3 node --test V8 100% + wt-grid T2 Go go test -json + Python unittest) + 80k Non-Destructive Crash Recovery',
  );

  const hostMod = await importBuiltHost('dual-80k');
  const clientMod = loadBuiltClient();

  const hostMain = createIsolatedDshHost('main-repo');
  const hostGrid = createIsolatedDshHost('wt-grid');
  hosts.push(hostMain, hostGrid);

  const mainService = await hostMain.mountBuiltHost(hostMod, { dshHome });
  hostMain.mountBuiltClient(clientMod);
  const gridService = await hostGrid.mountBuiltHost(hostMod, { dshHome });
  hostGrid.mountBuiltClient(clientMod);

  assert.equal(mainService.getVerifiers().length, 0, 'main-repo must start with 0 custom verifiers');
  assert.equal(gridService.getVerifiers().length, 0, 'wt-grid must start with 0 custom verifiers');

  const mainAgent = { id: 'agent-grid-main-80k', sessionId: 'sess-grid-main-80k', parentId: null, workspaceRoot: mainRepo, cwd: mainRepo };
  const gridAgent = { id: 'agent-grid-wt-80k', sessionId: 'sess-grid-wt-80k', parentId: null, workspaceRoot: wtGrid, cwd: wtGrid };
  hostMain.registerAgent(mainAgent);
  hostGrid.registerAgent(gridAgent);

  const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
  const gridCtx = { sessionId: gridAgent.sessionId, workspaceRoot: wtGrid, agent: gridAgent };

  // 3a. Start BOTH Runs CONCURRENTLY across the two 80,000-file packed worktrees!
  const startMain = await hostMain.runCommandHandler(
    'ultracode',
    'Deliver 80,000-file 160-service Planetary Energy Grid Monorepo across 2 slices --budget 2.00 --hours 4',
    mainCtx,
  );
  assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
  assert.ok(startMain.text.includes('Started T3 run'));

  const startGrid = await hostGrid.runCommandHandler(
    'berry',
    'Deliver Go grid uplink router and Python sensor telemetry QoS admission policy in wt-grid',
    gridCtx,
  );
  assert.equal(startGrid.ok, true, `wt-grid T2 start failed: ${startGrid.text}`);
  assert.ok(startGrid.text.includes('Started T2 run'));

  const mainState = hostMain.getState();
  const gridState = hostGrid.getState();
  const storeMain = mainState.stores.get(mainRepo);
  const storeGrid = gridState.stores.get(wtGrid);
  assert.ok(storeMain && storeGrid, 'Expected both 80k worktree hosts to open SqliteStateStore');
  assert.equal(storeMain.dbPath, sharedDbPath);
  assert.equal(storeGrid.dbPath, sharedDbPath);
  assert.notEqual(storeMain, storeGrid, 'Expected two distinct concurrent SQLite writer handles');

  const activeMainRun = storeMain.getActiveRun(mainRepo);
  const activeGridRun = storeGrid.getActiveRun(wtGrid);
  assert.ok(activeMainRun && activeGridRun);
  const mainRunId = activeMainRun.runId;
  const gridRunId = activeGridRun.runId;
  assert.notEqual(mainRunId, gridRunId);
  assert.equal(activeMainRun.tier, 3);
  assert.equal(activeGridRun.tier, 2);

  let falseTamperCount = 0;
  const assertBothSentinelsClean = (phaseLabel) => {
    for (const [name, st] of [
      ['main-repo', storeMain],
      ['wt-grid', storeGrid],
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
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-grid-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-grid-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-grid-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-grid-80k',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '80,000-file 160-service Planetary Energy Grid Monorepo seeded via git fast-import + git gc + multi-pack-index + commit-graph with linked wt-grid worktree',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm 160-layer Planetary Energy Grid DAG, 0-custom-verifier polyglot execution, and canonical computeEnergyGridUplinkDigest in grid/svc-160/src/unit.mjs?' }],
        autoResolvedDecisions: [
          {
            topic: '160-layer Planetary Energy Grid DAG',
            decision: 'svc-001 -> svc-160 strict DAG enforced by .berrycode/arch-manifest.yaml across 12,800,000 layer-file pairs',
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
          answer: 'Enforce 160-layer Planetary Energy Grid DAG, dual-worktree shared state.db isolation, and 100% V8 diff coverage for computeEnergyGridUplinkDigest',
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
            statement: 'Enforce 160-layer Planetary Energy Grid DAG, 0-custom-verifier polyglot oracles, and 100% V8 diff coverage on canonical grid/svc-160/src/unit.mjs',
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
          { reqId: 'REQ-SVC001', kind: 'REQ', statement: 'Implement computeSvc001Score in grid/svc-001/src/unit.mjs under 160-layer DAG + diff-guard' },
          { reqId: 'REQ-SVC080', kind: 'REQ', statement: 'Implement computeSvc080Score in grid/svc-080/src/unit.mjs' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Sensor Ingress (svc-001) & Regional Relay Core (svc-080)',
            reqIds: ['CLAR-1', 'REQ-SVC001', 'REQ-SVC080'],
          },
          {
            unitId: 'u-s1-svc001',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement computeSvc001Score in grid/svc-001/src/unit.mjs',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            allowedWriteGlobs: ['grid/svc-001/src/**'],
          },
          {
            unitId: 'u-s1-svc080',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement computeSvc080Score in grid/svc-080/src/unit.mjs',
            reqIds: ['REQ-SVC080'],
            allowedWriteGlobs: ['grid/svc-080/src/**'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2: LEO Relay Grid (svc-159) & Canonical Uplink Digest V8 100% (svc-160) (Sketch)',
            reqIds: ['REQ-SVC159', 'REQ-GRID-DIGEST'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc001',
            kind: 'unit',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            argv: [process.execPath, '--test', 'grid/svc-001/tests/unit.test.mjs'],
            lockedTestPaths: ['grid/svc-001/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc080',
            kind: 'unit',
            reqIds: ['REQ-SVC080'],
            argv: [process.execPath, '--test', 'grid/svc-080/tests/unit.test.mjs'],
            lockedTestPaths: ['grid/svc-080/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `main-repo lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);

  // Interleaved: Lock wt-grid T2 Plan (Go `go test -json` Grid Uplink Router + Python `unittest` Sensor Telemetry QoS Policy)!
  const lockGrid = parseJson(
    await hostGrid.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-GO-UPLINK', kind: 'REQ', statement: 'Implement Go grid uplink router verified by built-in go test -json ./...' },
          { reqId: 'REQ-PY-TELEM', kind: 'REQ', statement: 'Implement Python sensor telemetry QoS admission policy verified by built-in python3 -m unittest' },
        ],
        units: [
          {
            unitId: 'u-grid-go',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement Go grid uplink router in services/uplink-router-go/uplink/uplink.go',
            reqIds: ['REQ-GO-UPLINK'],
            allowedWriteGlobs: ['services/uplink-router-go/uplink/uplink.go'],
          },
          {
            unitId: 'u-grid-py',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement Python sensor telemetry QoS admission policy in services/telemetry-qos-py/telemetry_policy.py',
            reqIds: ['REQ-PY-TELEM'],
            allowedWriteGlobs: ['services/telemetry-qos-py/telemetry_policy.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-grid-go',
            kind: 'unit',
            cwd: 'services/uplink-router-go',
            reqIds: ['REQ-GO-UPLINK'],
            argv: ['go', 'test', '-json', './...'],
            lockedTestPaths: ['services/uplink-router-go/uplink/uplink_test.go'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-grid-py',
            kind: 'unit',
            cwd: 'services/telemetry-qos-py',
            reqIds: ['REQ-PY-TELEM'],
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            lockedTestPaths: ['services/telemetry-qos-py/tests/test_telemetry_policy.py'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      gridCtx,
    ),
  );
  assert.equal(lockGrid.ok, true, `wt-grid lock_plan failed: ${JSON.stringify(lockGrid)}`);
  assertBothSentinelsClean('post-dual-lock');

  const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
  const dockGrid = hostGrid.renderBrowserDock(gridCtx.sessionId);
  assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main-repo, got ${JSON.stringify(dockMain)}`);
  assert.ok(dockGrid && JSON.stringify(dockGrid).includes('T2'), `Expected live T2 dock on wt-grid, got ${JSON.stringify(dockGrid)}`);

  const reqEvidenceRef = new Map([['CLAR-1', '.berrycode/arch-manifest.yaml:1']]);
  const provenReqIds = ['CLAR-1'];

  // --- 3c. Main-Repo S-1 Unit 1: grid/svc-001 (Dynamic Secret Diff-Guard + Multi-line Arch Guard -> Clean -> Done!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc001' }, mainCtx)).ok, true);

  // Inject dynamically assembled synthetic secret -> caught by runDiffGuard & /berry review!
  const taintedSvc001 = `${makeGridUnitImpl(1)}export const GRID_CORE_API_KEY = "${SYNTH_PLANETARY_ENERGY_GRID_SECRET}";\n`;
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-001/src/unit.mjs', taintedSvc001, mainCtx)).isError, false);
  const taintedDiff = gitSync(mainRepo, ['diff', 'HEAD', '--', 'grid/svc-001/src/unit.mjs']);
  const taintedDg = runDiffGuard({
    repoRoot: mainRepo,
    changedPaths: ['grid/svc-001/src/unit.mjs'],
    diffText: taintedDiff,
  });
  assert.equal(taintedDg.ok, false, 'Expected dynamic synthetic secret to fail diff-guard');
  assert.ok(taintedDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === 'grid/svc-001/src/unit.mjs'));
  const reviewTainted = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewTainted.diffGuardOk, false, 'Expected /berry review to catch dynamic secret');
  assert.ok(reviewTainted.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));

  // Inject illegal multi-line upward import svc-001 -> svc-160 -> blocked by T3 submit_unit arch-manifest gate!
  const illegalMultiLineUnitSrc = [
    'import {',
    '  computeEnergyGridUplinkDigest',
    "} from '../../svc-160/src/unit.mjs';",
    'export function computeSvc001Score(input) {',
    '  return computeEnergyGridUplinkDigest(input, 160).length;',
    '}',
    '',
  ].join('\n');
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-001/src/unit.mjs', illegalMultiLineUnitSrc, mainCtx)).isError, false);
  const badSvc001Submit = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Attempt illegal multi-line import svc-001 -> svc-160' },
      mainCtx,
    ),
  );
  assert.equal(badSvc001Submit.ok, false, 'Expected T3 submit_unit arch-manifest gate to block multi-line svc-001 -> svc-160 import');
  assert.equal(badSvc001Submit.code, 'ORACLE_FAILED');
  assert.ok(String(badSvc001Submit.detail).includes('Layer layer-svc-001 forbids import'));

  // Clean implementation -> /berry review PASS -> submit_unit PASS!
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-001/src/unit.mjs', makeGridUnitImpl(1), mainCtx)).isError, false);
  const reviewClean = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewClean.ok, true, `Expected clean /berry review, got: ${JSON.stringify(reviewClean)}`);
  assert.equal(reviewClean.diffGuardOk, true);
  const svc001Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Verified grid/svc-001 computeSvc001Score' },
      mainCtx,
    ),
  );
  assert.equal(svc001Green.ok, true, `u-s1-svc001 submit failed: ${JSON.stringify(svc001Green)}`);
  reqEvidenceRef.set('REQ-SVC001', 'grid/svc-001/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC001');

  // --- 3d. Interleaved wt-grid T2 Unit 1: Real Go Grid Uplink Router (`go test -json ./...`, RED -> GREEN, 0 custom verifiers) ---
  assert.equal(parseJson(await hostGrid.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-grid-go' }, gridCtx)).ok, true);
  const goRed = parseJson(
    await hostGrid.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-grid-go', changedPaths: ['services/uplink-router-go/uplink/uplink.go'] },
      gridCtx,
    ),
  );
  assert.equal(goRed.ok, false, 'Expected RED go test -json on stub uplink.go');
  assert.equal(goRed.code, 'ORACLE_FAILED');
  assert.ok(goRed.receipts[0].failedCount >= 1);

  assert.equal((await hostGrid.dispatchWriteTool('services/uplink-router-go/uplink/uplink.go', GO_UPLINK_ROUTER_IMPL, gridCtx)).isError, false);
  const goGreen = parseJson(
    await hostGrid.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-grid-go',
        changedPaths: ['services/uplink-router-go/uplink/uplink.go'],
        summary: 'Verified Go grid uplink router in wt-grid via built-in go test -json ./...',
      },
      gridCtx,
    ),
  );
  assert.equal(goGreen.ok, true, `u-grid-go submit failed: ${JSON.stringify(goGreen)}`);
  assert.equal(goGreen.receipts[0].passedCount, 3);
  assert.ok(readFileSync(join(mainRepo, 'services/uplink-router-go/uplink/uplink.go'), 'utf8').includes('return -1'));

  // --- 3e. Main-Repo S-1 Unit 2: grid/svc-080 ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc080' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-080/src/unit.mjs', makeGridUnitImpl(80), mainCtx)).isError, false);
  const svc080Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc080', summary: 'Verified grid/svc-080 computeSvc080Score' },
      mainCtx,
    ),
  );
  assert.equal(svc080Green.ok, true, `u-s1-svc080 submit failed: ${JSON.stringify(svc080Green)}`);
  reqEvidenceRef.set('REQ-SVC080', 'grid/svc-080/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC080');

  // --- 3f. Interleaved wt-grid T2 Unit 2: Real Python Sensor Telemetry QoS Policy (`python3 -m unittest`, RED -> GREEN, 0 __pycache__, 0 custom verifiers) ---
  assert.equal(parseJson(await hostGrid.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-grid-py' }, gridCtx)).ok, true);
  const pyRed = parseJson(
    await hostGrid.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-grid-py', changedPaths: ['services/telemetry-qos-py/telemetry_policy.py'] },
      gridCtx,
    ),
  );
  assert.equal(pyRed.ok, false, 'Expected RED python3 -m unittest on stub telemetry_policy.py');
  assert.equal(pyRed.code, 'ORACLE_FAILED');
  assert.ok(pyRed.receipts[0].failedCount >= 1);

  assert.equal((await hostGrid.dispatchWriteTool('services/telemetry-qos-py/telemetry_policy.py', PY_TELEMETRY_QOS_IMPL, gridCtx)).isError, false);
  const pyGreen = parseJson(
    await hostGrid.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-grid-py',
        changedPaths: ['services/telemetry-qos-py/telemetry_policy.py'],
        summary: 'Verified Python sensor telemetry QoS policy in wt-grid via built-in python3 -m unittest',
      },
      gridCtx,
    ),
  );
  assert.equal(pyGreen.ok, true, `u-grid-py submit failed: ${JSON.stringify(pyGreen)}`);
  assert.equal(pyGreen.receipts[0].passedCount, 3);
  const pycacheGrid = listMatchingFiles(wtGrid, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(pycacheGrid, [], `Expected 0 __pycache__/.pyc in wt-grid, found: ${pycacheGrid.join(', ')}`);
  assert.ok(readFileSync(join(mainRepo, 'services/telemetry-qos-py/telemetry_policy.py'), 'utf8').includes('return "UNKNOWN"'));

  // Record distinct per-worktree debt notes while BOTH runs are concurrently active!
  const mainDebtRec = parseJson(
    await hostMain.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'grid/svc-160/src/unit.mjs',
        title: 'MAIN-GRID-DEBT: Inter-satellite uplink reroute pre-computation',
        summary: 'Pre-compute backup LEO relay failover tables before planetary telemetry storm peak.',
        ceiling: 'max 800k grid sensor uplink frames/sec per relay core',
        upgradePlan: 'Enable hardware-offloaded laser-link fast reroute for LEO relays in Phase 2.',
      },
      mainCtx,
    ),
  );
  assert.equal(mainDebtRec.ok, true, `main-repo record_debt failed: ${JSON.stringify(mainDebtRec)}`);
  const mainDebtId = mainDebtRec.noteId;

  const gridDebtId = 'debt-wt-grid-uplink-radix-trie';
  storeGrid.upsertLedgerNote(wtGrid, {
    noteId: gridDebtId,
    kind: 'debt',
    scopePath: 'services/uplink-router-go/uplink/uplink.go',
    title: 'GRID-UPLINK-DEBT: Linear node scan in SelectBestUplinkNode',
    summary: 'Replace linear grid link scan with SIMD-friendly radix trie for planetary uplink tables.',
    ceiling: 'wt-grid canary uplink table <= 1024 active peers',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Switch to lock-free radix trie after LEO replay benchmark.',
    status: 'active',
  });
  assertBothSentinelsClean('post-interleaved-polyglot-and-debt');

  // --- 3g. Close S-1 -> refine & lock S-2 (grid/svc-159 + canonical grid/svc-160 V8 100%) ---
  hostMain.setWorkflowHandler(async (opts) => {
    assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-a', toolName: 'read', payload: { callId: 's1-r' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-b', toolName: 'grep', payload: { callId: 's1-g' } });
    return {
      id: 'wf-grid-slice-S1',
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
        reqIds: ['REQ-SVC159', 'REQ-GRID-DIGEST'],
        tasks: [
          {
            unitId: 'u-s2-svc159',
            seq: 1,
            wave: 1,
            title: 'Implement computeSvc159Score in grid/svc-159/src/unit.mjs',
            reqIds: ['REQ-SVC159'],
            allowedWriteGlobs: ['grid/svc-159/src/**'],
          },
          {
            unitId: 'u-s2-svc160-uplink',
            seq: 2,
            wave: 2,
            title: 'Implement canonical computeEnergyGridUplinkDigest in grid/svc-160/src/unit.mjs with V8 100% coverage',
            reqIds: ['REQ-GRID-DIGEST'],
            allowedWriteGlobs: ['grid/svc-160/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc159',
            kind: 'unit',
            reqIds: ['REQ-SVC159'],
            argv: [process.execPath, '--test', 'grid/svc-159/tests/unit.test.mjs'],
            lockedTestPaths: ['grid/svc-159/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc160-uplink',
            kind: 'unit',
            reqIds: ['REQ-GRID-DIGEST'],
            argv: [process.execPath, '--test', 'grid/svc-160/tests/unit.test.mjs'],
            lockedTestPaths: ['grid/svc-160/tests/unit.test.mjs'],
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
          { reqId: 'REQ-SVC159', kind: 'REQ', statement: 'Implement computeSvc159Score in grid/svc-159/src/unit.mjs' },
          { reqId: 'REQ-GRID-DIGEST', kind: 'REQ', statement: 'Implement canonical computeEnergyGridUplinkDigest in grid/svc-160/src/unit.mjs with 100% V8 diff coverage' },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
  const catalogBytes = Buffer.byteLength(mainState.reuseCatalogs.get(mainRunId) ?? '', 'utf8');
  assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);

  // --- 3h. 80,000-File Non-Destructive Crash Recovery (refs/berrycode/crash/..., WIP preserved, HEAD untouched!) ---
  const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const managedRel = 'grid/svc-159/src/unit.mjs';
  const managedOrig = readFileSync(join(mainRepo, managedRel), 'utf8');
  const wipRel = 'notes/planetary-energy-grid-noc-wip.txt';
  const wipContent = 'Human planetary energy grid NOC incident WIP notes — must survive SIGKILL crash recovery untouched at 80,000 packed files.\n';
  const staleLockRel = '.git/index.lock';

  writeFileSync(join(mainRepo, managedRel), '// partial-crashed-write-before-sigkill-80k\nexport const CRASHED = true;\n', 'utf8');
  mkdirSync(join(mainRepo, 'notes'), { recursive: true });
  writeFileSync(join(mainRepo, wipRel), wipContent, 'utf8');
  writeFileSync(join(mainRepo, staleLockRel), '999999\n', 'utf8');

  const tCrash = performance.now();
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot: mainRepo,
    runId: mainRunId,
    state: 'EXECUTING',
    activeUnitId: 'u-s2-svc159',
    managedPaths: [managedRel],
    preRunWipPaths: [wipRel],
    lastEventsSummary: ['slice S-1 verified (svc-001/svc-080)', 'wt-grid T2 verified (Go/Python)', 'SIGKILL simulated at 80,000 packed files'],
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
  assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill-80k'), 'Crash snapshot ref must preserve crashed dirty state');
  const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);

  if (crashMs > machineBudget(3000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/forensics.ts:123-181 recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on ${trackedTotal} packed files with midx+commit-graph.`,
    );
  }
  rmSync(join(mainRepo, 'notes'), { recursive: true, force: true });

  // --- 3i. Complete Main-Repo S-2 Units: svc-159 and Canonical svc-160 Grid Uplink Digest (node --test V8 100%!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc159' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-159/src/unit.mjs', makeGridUnitImpl(159), mainCtx)).isError, false);
  const svc159Green = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-svc159', summary: 'Verified grid/svc-159 computeSvc159Score' }, mainCtx),
  );
  assert.equal(svc159Green.ok, true, `u-s2-svc159 submit failed: ${JSON.stringify(svc159Green)}`);
  reqEvidenceRef.set('REQ-SVC159', 'grid/svc-159/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC159');

  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc160-uplink' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('grid/svc-160/src/unit.mjs', makeGridUnitImpl(160), mainCtx)).isError, false);
  const gridDigestGreen = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-s2-svc160-uplink',
        changedPaths: ['grid/svc-160/src/unit.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
        summary: 'Verified canonical Planetary Energy Grid uplink digest with 100% V8 diff coverage',
      },
      mainCtx,
    ),
  );
  assert.equal(gridDigestGreen.ok, true, `u-s2-svc160-uplink submit failed: ${JSON.stringify(gridDigestGreen)}`);
  assert.equal(gridDigestGreen.receipts[0].passedCount, 1);
  assert.equal(gridDigestGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${gridDigestGreen.receipts[0].v8DiffCoverage}`);
  const persistedGridOracle = queryOracleRow(storeMain.dbPath, mainRunId, 'orc-svc160-uplink');
  assert.equal(Number(persistedGridOracle.v8_diff_coverage), 1);
  reqEvidenceRef.set('REQ-GRID-DIGEST', 'grid/svc-160/src/unit.mjs:3');
  provenReqIds.push('REQ-GRID-DIGEST');

  // --- 3j. Close BOTH Concurrent Runs (wt-grid T2 + main-repo T3) Cleanly -> IDLE / completed ---
  const closeGrid = parseJson(
    await hostGrid.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Linked worktree wt-grid T2 verified Go grid uplink router (go test -json) and Python sensor telemetry QoS admission policy (unittest) with 0 custom verifiers.',
      },
      gridCtx,
    ),
  );
  assert.equal(closeGrid.ok, true, `wt-grid close failed: ${JSON.stringify(closeGrid)}`);
  assert.equal(closeGrid.state, 'IDLE');
  assert.equal(closeGrid.outcome, 'completed');
  assert.equal(hostGrid.renderBrowserDock(gridCtx.sessionId), null, 'wt-grid browser dock must hide after IDLE closeout');

  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-grid-80k',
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
        finalSummary: '80,000-file 160-service Planetary Energy Grid Monorepo verified across concurrent main T3 + wt-grid T2 with 0 custom verifiers.',
      },
      mainCtx,
    ),
  );
  assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
  assert.equal(closeMain.state, 'IDLE');
  assert.equal(closeMain.outcome, 'completed');
  assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null, 'main-repo browser dock must hide after IDLE closeout');

  assert.equal(mainService.getVerifiers().length, 0);
  assert.equal(gridService.getVerifiers().length, 0);
  assertBothSentinelsClean('post-dual-close');

  const mainEvents = storeMain.listEvents(mainRunId);
  const gridEvents = storeGrid.listEvents(gridRunId);
  assert.equal(verifyEventHashChain(mainEvents).ok, true, 'main-repo event hash chain must be valid');
  assert.equal(verifyEventHashChain(gridEvents).ok, true, 'wt-grid event hash chain must be valid');
  assert.ok(mainEvents.length >= 25, `Expected >= 25 main-repo events, got ${mainEvents.length}`);
  assert.ok(gridEvents.length >= 10, `Expected >= 10 wt-grid events, got ${gridEvents.length}`);

  const roDb = new DatabaseSync(sharedDbPath, { readOnly: true });
  try {
    const ic = roDb.prepare('PRAGMA integrity_check').get();
    assert.equal(ic?.integrity_check, 'ok');
  } finally {
    roDb.close();
  }

  console.log(
    `Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-svc001=done`,
  );
  console.log(
    `wt-grid Go     : built-in runOracleInPlace (cwd=services/uplink-router-go) | go test -json ./... | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `wt-grid Py     : built-in runOracleInPlace (cwd=services/telemetry-qos-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}) | __pycache__=0 | customVerifiers=0`,
  );
  console.log(
    `main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=${gridDigestGreen.receipts[0].passedCount}) | canonical=grid/svc-160/src/unit.mjs | customVerifiers=0`,
  );
  console.log(
    `Dual 80k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=${catalogBytes}B, ${closeMain.state}/${closeMain.outcome}) + wt-grid=T2(2/2 units, 2/2 oracles, ${closeGrid.state}/${closeGrid.outcome}) | falseTamperCount=${falseTamperCount} | debtIsolated=true`,
  );
  console.log(
    `Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=grid/svc-159/src/unit.mjs | wipPreserved=notes/planetary-energy-grid-noc-wip.txt | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`,
  );
  console.log(
    `Event chains   : main=${mainRunId}(events=${mainEvents.length}, VALID) | wt-grid=${gridRunId}(events=${gridEvents.length}, VALID) | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested grid/svc-160/src/ (Both Main & wt-grid!) + Curia Strict (0 warnings) + Worktree Cleanup Audit
  // ==========================================================================
  stage(
    4,
    'Compiled CLI From Deep Nested grid/svc-160/src/ (Both Main & wt-grid!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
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
      subdir: join(mainRepo, 'grid/svc-160/src'),
      runId: mainRunId,
      expectedUnits: 4,
      expectedOracles: 4,
      debtId: mainDebtId,
      debtTag: 'MAIN-GRID-DEBT',
      foreignDebtId: gridDebtId,
    },
    {
      name: 'wt-grid',
      root: wtGrid,
      subdir: join(wtGrid, 'grid/svc-160/src'),
      runId: gridRunId,
      expectedUnits: 2,
      expectedOracles: 2,
      debtId: gridDebtId,
      debtTag: 'GRID-UPLINK-DEBT',
      foreignDebtId: mainDebtId,
    },
  ];

  const cliCheckTimings = [];
  const curiaSummaries = [];

  for (const wt of deepWorktrees) {
    assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);

    // 4a. Compiled CLI `berrycode check` from deep nested grid/svc-160/src/ forbidding node:sqlite!
    const tCheck = performance.now();
    const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook]);
    const checkMs = performance.now() - tCheck;
    cliCheckTimings.push(`${wt.name}=${checkMs.toFixed(1)}ms`);
    assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

    // 4b. Compiled CLI `berrycode status` from deep nested grid/svc-160/src/
    const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
    assert.equal(cliStatus.status, 0, `${wt.name} deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    // 4c. Compiled CLI `berrycode debt` from deep nested grid/svc-160/src/ (strict per-worktree isolation!)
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

    // 4d. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested grid/svc-160/src/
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

  // 4f. Worktree Cleanup & Purity Audit across BOTH 80k packed worktrees (single combined walk per checkout!)
  for (const [name, rootDir] of [
    ['main-repo', mainRepo],
    ['wt-grid', wtGrid],
  ]) {
    assert.equal(existsSync(join(rootDir, '.dsh')), false, `Unexpected .dsh inside ${name}`);
    const sqliteFiles = [];
    const pycacheFiles = [];
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git' || ent.name === 'node_modules') continue;
        const abs = join(dir, ent.name);
        const rel = relative(rootDir, abs).replace(/\\/g, '/');
        if (ent.isDirectory()) {
          if (ent.name === '__pycache__') pycacheFiles.push(rel);
          walk(abs);
        } else {
          if (/\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(ent.name)) sqliteFiles.push(rel);
          if (ent.name.endsWith('.pyc')) pycacheFiles.push(rel);
        }
      }
    };
    walk(rootDir);
    assert.deepEqual(sqliteFiles.sort(), [], `SQLite pollution in ${name}: ${sqliteFiles.join(', ')}`);
    assert.deepEqual(pycacheFiles.sort(), [], `__pycache__ pollution in ${name}: ${pycacheFiles.join(', ')}`);
  }

  // Packfiles + midx + commit-graph intact, HEAD untouched, crashRef intact
  assert.ok(readdirSync(packDir).some((f) => f.endsWith('.pack')), 'Expected .pack file intact in main-repo/.git/objects/pack');
  assert.equal(existsSync(midxPath), true, 'Expected multi-pack-index intact after full demo');
  assert.equal(existsSync(commitGraphPath), true, 'Expected commit-graph intact after full demo');
  assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must remain untouched');
  assert.equal(gitSync(mainRepo, ['rev-parse', '--verify', recoveryPlan.crashRef]), crashRefSha, 'Crash ref must remain intact');

  // Clean worktree removal & prune at 80,000-file packed scale
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtGrid]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);

  console.log(`Deep CLI check : cwd=grid/svc-160/src (main & wt-grid) | exit=0 | zero node:sqlite | ${cliCheckTimings.join(', ')} | PASS`);
  console.log(`Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-grid=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)`);
  console.log(`Deep CLI export: main=4/4 units & oracles (VALID) | wt-grid=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents`);
  console.log(`Curia strict   : exit=0 | ${curiaSummaries.join(', ')} | 告警 0 条`);
  console.log(
    `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true | midxIntact=true | commitGraphIntact=true | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=${exposedBugs.length}`,
  );
  for (const bug of exposedBugs) {
    console.log(`EXPOSED_BUG    : ${bug}`);
  }

  hr();
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
  console.log(
    `Summary        : PASS in ${elapsedSec}s | 160 svcs/80000 files/12800000 layer-pairs/git fast-import+gc+midx+commit-graph packed/2 worktrees | scanIndexClean=${cpMainMedianMs.toFixed(1)}ms(wt=${cpWtMedianMs.toFixed(1)}ms) | O(dirty)=${medianDirtyMs.toFixed(1)}ms(wt=${wtDirtyMs.toFixed(1)}ms) | atomicRollback=${rollbackMs.toFixed(1)}ms | 80k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms(wt=${archWtFullMs.toFixed(1)}ms) | crash=${crashMs.toFixed(1)}ms | 0 false tamper | 0 custom verifiers | zero repo pollution | proves=80k-file planetary grid monorepo holds at scale`,
  );
} catch (err) {
  // Surface runtime failures (incl. maxBuffer/ENOBUFS) verbatim in exposedBugs before propagating.
  const msg = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
  const tag = code === 'ENOBUFS' || /ENOBUFS|maxBuffer/i.test(msg) ? '[ENOBUFS]' : '[RUNTIME]';
  exposedBugs.push(`${tag} ${msg}`);
  for (const bug of exposedBugs) {
    console.error(`EXPOSED_BUG    : ${bug}`);
  }
  throw err;
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox && !worktreeRemoved && existsSync(sandbox.wtGrid)) {
    try {
      gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtGrid]);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}