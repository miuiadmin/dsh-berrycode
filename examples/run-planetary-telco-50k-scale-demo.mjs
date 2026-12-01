#!/usr/bin/env node
/**
 * Large-Project Demo #51:
 * 50,000-File 100-Service Planetary Telco & Edge Cloud Monorepo
 * (5,000,000 Layer-File Pairs + Real `git fast-import` Seeding + Real `git gc --quiet` Packed Objects +
 * Real Linked `git worktree` (`wt-edge`) at 50,000-File Scale Sharing ONE External `state.db` +
 * Dual-Worktree Polyglot Execution: Main T3 `node --test` V8 100% + `wt-edge` T2 Go `go test -json` +
 * Python `unittest` + 50k Non-Destructive Crash Recovery + Deep Nested CLI + Curia Strict).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + linked worktree + external
 * `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-planetary-telco-50k-scale-demo.mjs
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

const SERVICE_COUNT = 100;
const FILES_PER_SERVICE = 500; // 100 x 500 = 50,000 real tracked planetary telco & edge cloud files!
const TOTAL_TELCO_FILES = SERVICE_COUNT * FILES_PER_SERVICE;
const LAYER_FILE_PAIRS = TOTAL_TELCO_FILES * SERVICE_COUNT; // 5,000,000 layer-file pairs!
const DIRTY_TSC_SERVICES = ['svc-001', 'svc-050', 'svc-100'];
const REUSE_CATALOG_MAX_BYTES = 1200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;
// Nominal (local) scanIndexClean ceiling; only the CI machine factor may widen it (see examples/perf-budget.mjs).
const SCAN_INDEX_CLEAN_MAX_MS = 120;

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_PLANETARY_TELCO_SECRET = ['sk', 'proj', 'PlanetaryTelcoEdgeCloudKey5093827461'].join('-');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo51=${tag}-${++importSeq}-${Date.now()}`);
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
// 100-Service Planetary Telco & Edge Cloud Monorepo Templates
// ============================================================================

const TELCO_SERVICES = Array.from({ length: SERVICE_COUNT }, (_, idx) => `svc-${String(idx + 1).padStart(3, '0')}`);

function buildArchManifestYaml() {
  const lines = [
    '# 100-Layer Planetary Telco & Edge Cloud Monorepo Architecture Manifest (5,000,000 Layer-File Pairs)',
    'layers:',
  ];
  for (let i = 0; i < TELCO_SERVICES.length; i += 1) {
    const svc = TELCO_SERVICES[i];
    const forbidden = TELCO_SERVICES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${svc}`);
    lines.push(`    globs: ["telco/${svc}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeTelcoEdgeRoutingDigest: telco/svc-100/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  telco/svc-100/src/unit.mjs: [computeTelcoEdgeRoutingDigest]');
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

function makeTelcoIndexTs(svcNum, svcName, extraComment = '') {
  const id = String(svcNum).padStart(3, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @planetary-telco/${svcName}`,
    'export interface EdgePopSlice {',
    '  readonly popZoneId: number;',
    '  readonly serviceCode: string;',
    '  readonly spectrumMhz: number;',
    '}',
    '',
    `export type Svc${id}EdgePopSlice = EdgePopSlice;`,
    '',
    `export const SVC_${id}_TELCO_TIER = ${svcNum};`,
    '',
    `export function createSvc${id}EdgePopSlice(spectrumMhz: number): Svc${id}EdgePopSlice {`,
    `  return { popZoneId: ${svcNum}, serviceCode: '${svcName}', spectrumMhz };`,
    '}',
    '',
    `export function estimateSvc${id}BackhaulGbps(slice: Svc${id}EdgePopSlice, carrierMultiplier: number): number {`,
    '  return slice.spectrumMhz * carrierMultiplier + slice.popZoneId;',
    '}',
    '',
  ].join('\n');
}

function makeSvc100BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in telco/svc-100/src/index.ts (#100 alphabetically)',
    'export interface EdgePopSlice {',
    '  readonly popZoneId: number;',
    '  readonly serviceCode: string;',
    '  readonly spectrumMhz: number;',
    '}',
    '',
    'export type Svc100EdgePopSlice = EdgePopSlice;',
    '',
    'export const SVC_100_TELCO_TIER = 100;',
    '',
    'export function createSvc100EdgePopSlice(spectrumMhz: number): Svc100EdgePopSlice {',
    "  const invalidZone: number = 'planetary-telco-100-type-mismatch';",
    "  return { popZoneId: invalidZone, serviceCode: 'svc-100', spectrumMhz };",
    '}',
    '',
    'export function estimateSvc100BackhaulGbps(slice: Svc100EdgePopSlice, carrierMultiplier: number): number {',
    '  return slice.spectrumMhz * carrierMultiplier + slice.popZoneId;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 100) {
    return [
      'export function computeTelcoEdgeRoutingDigest(popRegion, activeCarriers = 100) {',
      '  return `stub:${activeCarriers}:${String(popRegion)}`;',
      '}',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 50 || svcNum === 99) {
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
  if (svcNum === 100) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeTelcoEdgeRoutingDigest } from '../src/unit.mjs';",
      '',
      "test('computeTelcoEdgeRoutingDigest aggregates svc-099 score and validates edge PoP bounds', () => {",
      "  assert.equal(computeTelcoEdgeRoutingDigest('ap-tokyo-5g'), 'telco-100:AP-TOKYO-5G:10890');",
      "  assert.equal(computeTelcoEdgeRoutingDigest('eu-frankfurt-mec', 10), 'telco-100:EU-FRANKFURT-MEC:1980');",
      "  assert.throws(() => computeTelcoEdgeRoutingDigest('   ', 10), RangeError);",
      "  assert.throws(() => computeTelcoEdgeRoutingDigest('ap-tokyo-5g', 0), RangeError);",
      "  assert.throws(() => computeTelcoEdgeRoutingDigest('ap-tokyo-5g', Number.NaN), TypeError);",
      '});',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 50 || svcNum === 99) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { computeSvc${id}Score } from '../src/unit.mjs';`,
      '',
      `test('computeSvc${id}Score computes verified Planetary Telco ${id} routing score', () => {`,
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
    `test('computeSvc${id}Score executes planetary telco ${id} formula', () => {`,
    `  assert.equal(computeSvc${id}Score(10), ${10 + svcNum});`,
    '});',
    '',
  ].join('\n');
}

function makeTelcoUnitImpl(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 100) {
    return [
      "import { computeSvc099Score } from '../../svc-099/src/unit.mjs';",
      '',
      'export function computeTelcoEdgeRoutingDigest(popRegion, activeCarriers = 100) {',
      '  const normalized = String(popRegion).trim().toUpperCase();',
      '  if (!normalized || activeCarriers <= 0) {',
      "    throw new RangeError('popRegion and positive activeCarriers are required');",
      '  }',
      '  const upstream = computeSvc099Score(activeCarriers);',
      '  return `telco-100:${normalized}:${upstream}`;',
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

// --- Real Go Edge Cloud Anycast BGP Router (`go test -json ./...` in wt-edge T2) ---
const GO_EDGE_ROUTER_STUB = [
  'package router',
  '',
  'type EdgeRoute struct {',
  '\tPopID     string',
  '\tRttMicros int',
  '\tHopCount  int',
  '}',
  '',
  'func ComputeRouteMetric(rttMicros, hopCount int) int {',
  '\treturn -1',
  '}',
  '',
  'func SelectLowestLatencyPop(maxRttMicros int, routes []EdgeRoute) (string, bool) {',
  '\treturn "", false',
  '}',
  '',
].join('\n');

const GO_EDGE_ROUTER_IMPL = [
  'package router',
  '',
  'type EdgeRoute struct {',
  '\tPopID     string',
  '\tRttMicros int',
  '\tHopCount  int',
  '}',
  '',
  'func ComputeRouteMetric(rttMicros, hopCount int) int {',
  '\tif rttMicros <= 0 || hopCount < 0 {',
  '\t\treturn 0',
  '\t}',
  '\treturn rttMicros*10 + hopCount*250',
  '}',
  '',
  'func SelectLowestLatencyPop(maxRttMicros int, routes []EdgeRoute) (string, bool) {',
  '\tif maxRttMicros <= 0 {',
  '\t\treturn "", false',
  '\t}',
  '\tbestID := ""',
  '\tbestRtt := 0',
  '\tbestHops := 0',
  '\tfound := false',
  '\tfor _, rt := range routes {',
  '\t\tif rt.RttMicros <= 0 || rt.HopCount < 0 || rt.RttMicros > maxRttMicros {',
  '\t\t\tcontinue',
  '\t\t}',
  '\t\tif !found || rt.RttMicros < bestRtt ||',
  '\t\t\t(rt.RttMicros == bestRtt && rt.HopCount < bestHops) ||',
  '\t\t\t(rt.RttMicros == bestRtt && rt.HopCount == bestHops && rt.PopID < bestID) {',
  '\t\t\tbestID = rt.PopID',
  '\t\t\tbestRtt = rt.RttMicros',
  '\t\t\tbestHops = rt.HopCount',
  '\t\t\tfound = true',
  '\t\t}',
  '\t}',
  '\treturn bestID, found',
  '}',
  '',
].join('\n');

const GO_EDGE_ROUTER_TEST = [
  'package router',
  '',
  'import "testing"',
  '',
  'func TestComputeRouteMetric(t *testing.T) {',
  '\tif got := ComputeRouteMetric(420, 3); got != 4950 {',
  '\t\tt.Fatalf("expected 4950, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestSelectLowestLatencyPopDeterministicTieBreak(t *testing.T) {',
  '\troutes := []EdgeRoute{',
  '\t\t{PopID: "pop-sfo-02", RttMicros: 1800, HopCount: 2},',
  '\t\t{PopID: "pop-sjc-01", RttMicros: 1800, HopCount: 2},',
  '\t\t{PopID: "pop-lax-03", RttMicros: 2400, HopCount: 1},',
  '\t}',
  '\tid, ok := SelectLowestLatencyPop(2000, routes)',
  '\tif !ok || id != "pop-sfo-02" {',
  '\t\tt.Fatalf("expected pop-sfo-02, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
  'func TestSelectLowestLatencyPopRejectsAboveSla(t *testing.T) {',
  '\troutes := []EdgeRoute{{PopID: "pop-sat-leo", RttMicros: 9500, HopCount: 4}}',
  '\tif id, ok := SelectLowestLatencyPop(5000, routes); ok || id != "" {',
  '\t\tt.Fatalf("expected SLA rejection, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Real Python 5G Network-Slice QoS & Admission Policy (`python3 -m unittest` in wt-edge T2) ---
const PY_SLICE_QOS_STUB = [
  'def evaluate_slice_admission(slice_id: str, congested_slices: set[str], packet_loss_pct: float = 0.05, max_loss_pct: float = 0.20) -> str:',
  '    return "UNKNOWN"',
  '',
  'def is_valid_sst_token(token: str) -> bool:',
  '    return False',
  '',
].join('\n');

const PY_SLICE_QOS_IMPL = [
  'def evaluate_slice_admission(slice_id: str, congested_slices: set[str], packet_loss_pct: float = 0.05, max_loss_pct: float = 0.20) -> str:',
  '    cleaned = slice_id.strip().upper()',
  '    if not cleaned:',
  '        raise ValueError("slice_id must be non-empty")',
  '    if cleaned in {s.upper() for s in congested_slices}:',
  '        return "CONGESTION_SHED"',
  '    if packet_loss_pct < 0.0 or packet_loss_pct > max_loss_pct:',
  '        return "REJECT_SLA"',
  '    return "ADMITTED"',
  '',
  '',
  'def is_valid_sst_token(token: str) -> bool:',
  '    if not token.startswith("5G_") or len(token) < 6 or len(token) > 36:',
  '        return False',
  '    body = token[3:]',
  '    return all(ch.isalnum() or ch in {"_", "-"} for ch in body)',
  '',
].join('\n');

const PY_SLICE_QOS_TEST = [
  'import unittest',
  'from qos_policy import evaluate_slice_admission, is_valid_sst_token',
  '',
  '',
  'class TestSliceQosPolicy(unittest.TestCase):',
  '    def test_congested_slice_shed(self):',
  '        self.assertEqual(evaluate_slice_admission("URLLC-01", {"URLLC-01"}), "CONGESTION_SHED")',
  '',
  '    def test_packet_loss_sla_and_admitted_states(self):',
  '        self.assertEqual(evaluate_slice_admission("EMBB-02", set(), packet_loss_pct=0.45, max_loss_pct=0.20), "REJECT_SLA")',
  '        self.assertEqual(evaluate_slice_admission("EMBB-02", {"URLLC-01"}, packet_loss_pct=0.08), "ADMITTED")',
  '',
  '    def test_sst_token_and_empty_slice_validation(self):',
  '        self.assertTrue(is_valid_sst_token("5G_telco_svc-100"))',
  '        self.assertFalse(is_valid_sst_token("legacy-3g"))',
  '        with self.assertRaises(ValueError):',
  '            evaluate_slice_admission("   ", set())',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// ULTRA-FAST `git fast-import` 50,000-File Seeding + `git checkout -f HEAD` +
// `git gc --quiet` + Linked Worktree (`wt-edge`)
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

  // Mark :1 = shared tsconfig.json blob reused across all 100 services!
  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  const commitMsg = 'feat(telco): seed 50,000-file 100-service planetary telco & edge cloud monorepo';
  const commitMsgBytes = Buffer.byteLength(commitMsg, 'utf8');
  await pushStr(
    [
      'commit refs/heads/main',
      'mark :2',
      'author Planetary Telco Release <release@planetary-telco.local> 1764500000 +0000',
      'committer Planetary Telco Release <release@planetary-telco.local> 1764500000 +0000',
      `data ${commitMsgBytes}`,
      commitMsg,
      '',
    ].join('\n'),
  );

  for (const [relPath, content] of rootEntries) {
    await pushInlineFile(relPath, content);
  }

  for (let s = 0; s < TELCO_SERVICES.length; s += 1) {
    const svcNum = s + 1;
    const id = String(svcNum).padStart(3, '0');
    const svc = TELCO_SERVICES[s];

    await pushInlineFile(
      `telco/${svc}/package.json`,
      `${JSON.stringify({ name: `@planetary-telco/${svc}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
    );
    await pushStr(`M 100644 :1 telco/${svc}/tsconfig.json\n`);
    await pushInlineFile(`telco/${svc}/src/index.ts`, makeTelcoIndexTs(svcNum, svc));
    await pushInlineFile(`telco/${svc}/src/unit.mjs`, makeDefaultUnitMjs(svcNum));
    await pushInlineFile(`telco/${svc}/tests/unit.test.mjs`, makeDefaultUnitTestMjs(svcNum));

    const handlerCount = FILES_PER_SERVICE - 5; // 495 per service -> 500 exact files per service!
    for (let h = 1; h <= handlerCount; h += 1) {
      const hStr = String(h).padStart(3, '0');
      const opCode = svcNum * 1000 + h;
      const handlerContent = `import type { EdgePopSlice } from '../index.js';\nexport const TELCO_SVC_${id}_HANDLER_${hStr}_ID = ${opCode};\nexport function handleEdgePacket${id}_${hStr}(slice: EdgePopSlice, multiplier: number): number { return slice.popZoneId + multiplier + ${opCode}; }\n`;
      await pushInlineFile(`telco/${svc}/src/handlers/handler-${hStr}.ts`, handlerContent);
    }
  }

  await pushStr('\ndone\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

async function createPlanetaryTelco50kSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-planetary-telco-50k-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const wtEdge = join(root, 'wt-edge');
    const dshHome = join(root, 'dsh-home');

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    const rootEntries = [
      ['.gitignore', ['node_modules/', 'dist/', 'telco/*/dist/', '__pycache__/', '*.pyc', '.env.local', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          {
            name: 'planetary-telco-edge-cloud-50k-monorepo',
            private: true,
            type: 'module',
            workspaces: ['telco/*'],
          },
          null,
          2,
        )}\n`,
      ],
      [
        'README.md',
        '# Planetary Telco & Edge Cloud Monorepo (50,000 Files / 100 Services / 5,000,000 Layer-File Pairs / Real `git fast-import` + `git gc` / Linked `git worktree`)\n\n100 Planetary Telco & Edge Cloud services (`telco/svc-001` .. `telco/svc-100`) x 500 tracked files = 50,000 real tracked files, 100 separate `tsconfig.json`s (no root `tsconfig.json`), 100-layer `.berrycode/arch-manifest.yaml` (5,000,000 layer-file pairs), seeded via single-stream `git fast-import` + `git checkout -f HEAD` + `git gc --quiet`, linked `git worktree` (`wt-edge`), plus Go anycast BGP edge router and Python 5G network-slice QoS policy services.\n',
      ],
      [
        'docs/PLANETARY_TELCO_EDGE_ARCH.md',
        [
          '# Planetary Telco & Edge Cloud Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-11-30',
          'Version: 10.0.0',
          '',
          'Strict 100-layer unidirectional Planetary Telco & Edge Cloud DAG (`telco/svc-001` through `telco/svc-100`) verified across 50,000 packed tracked files (5,000,000 layer-file pairs), linked `wt-edge` worktree sharing one external `state.db`, TypeScript edge routing digest (`telco/svc-100/src/unit.mjs` with 100% V8 diff coverage), Go anycast BGP edge router, and Python 5G network-slice QoS admission policy engine.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml()],
      [
        '.berrycode/specs/planetary-telco-100layer-contract.md',
        [
          '# Planetary Telco & Edge Cloud 100-Layer Contract',
          '',
          '- Lower Telco services (`svc-001..svc-099`) must never import from higher services (single-line or multi-line).',
          '- `computeTelcoEdgeRoutingDigest` is canonically owned by `telco/svc-100/src/unit.mjs`.',
          '- Every Telco service maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
          '- Packed object storage (`git fast-import` + `git gc --quiet`) and linked worktrees (`wt-edge`) share a single external `state.db`.',
          '',
        ].join('\n'),
      ],
      // Go Edge Cloud Anycast BGP Router (`go test -json ./...` in wt-edge T2)
      ['services/edge-router-go/go.mod', 'module example.com/telco/edgerouter\n\ngo 1.21\n'],
      ['services/edge-router-go/router/router.go', GO_EDGE_ROUTER_STUB],
      ['services/edge-router-go/router/router_test.go', GO_EDGE_ROUTER_TEST],
      // Python 5G Network-Slice QoS Policy (`python3 -m unittest` in wt-edge T2)
      ['services/slice-qos-py/pyproject.toml', '[project]\nname = "telco-slice-qos-policy"\nversion = "0.1.0"\n'],
      ['services/slice-qos-py/qos_policy.py', PY_SLICE_QOS_STUB],
      ['services/slice-qos-py/tests/test_qos_policy.py', PY_SLICE_QOS_TEST],
    ];

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Planetary Telco Release']);
    gitSync(mainRepo, ['config', 'user.email', 'release@planetary-telco.local']);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);

    // CRITICAL SPEED TECHNIQUE: Stream ALL 50,012 real tracked files via a single `git fast-import`!
    const tFastImport0 = performance.now();
    await seedViaGitFastImport(mainRepo, rootEntries, makeServiceTsconfig());
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    // Materialize all 50,012 files into working tree + index via `git checkout -f HEAD`
    const tCheckout0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', 'checkout', '-f', '-q', 'HEAD'], {}, 180_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    // Pack ALL 50,000+ objects AND refs via REAL `git gc --quiet`!
    const tGc0 = performance.now();
    gitSync(mainRepo, ['gc', '--quiet'], {}, 240_000);
    const gitGcMs = Math.round(performance.now() - tGc0);

    // Create REAL linked git worktree (`wt-edge`) from the 50,000-file packed object store
    // + one-time `git update-index --refresh` (after racy-git 1s window) so BOTH stat caches are warm!
    const tWt0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', 'worktree', 'add', '-q', '-b', 'edge/canary', wtEdge], {}, 180_000);
    await new Promise((r) => setTimeout(r, 1050));
    await Promise.all([
      gitAsync(mainRepo, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
      gitAsync(wtEdge, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
    ]);
    const wtMs = Math.round(performance.now() - tWt0);

    // Wire gitignored node_modules/.bin/tsc symlink in BOTH worktrees
    for (const checkout of [mainRepo, wtEdge]) {
      const binDir = join(checkout, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(TSC_BIN, join(binDir, 'tsc'));
    }

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      mainRepo,
      wtEdge,
      dshHome,
      seedMs,
      fastImportMs,
      checkoutMs,
      gitGcMs,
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
// Main Live Execution (50,000-File 100-Service Planetary Telco & Edge Cloud Monorepo)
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
  sandbox = await createPlanetaryTelco50kSandbox();
  const { mainRepo, wtEdge, dshHome, seedMs, fastImportMs, checkoutMs, gitGcMs, wtMs } = sandbox;

  console.log(
    'Large-Project Demo #51: 50,000-File 100-Service Planetary Telco & Edge Cloud Monorepo (5,000,000 Layer-File Pairs + Real git fast-import + git gc Packed Objects + Linked git worktree wt-edge)',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Worktree  : ${wtEdge}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 50,000-File `git gc` Packed Repo + Linked Worktree `wt-edge` Scale Benchmark
  // ==========================================================================
  stage(1, '50,000-File git gc Packed Repo + Linked Worktree wt-edge Scale Benchmark');

  const trackedTelcoFiles = gitSync(mainRepo, ['ls-files', 'telco']).split('\n').filter(Boolean);
  assert.equal(
    trackedTelcoFiles.length,
    TOTAL_TELCO_FILES,
    `Expected 50,000 tracked telco files, got ${trackedTelcoFiles.length}`,
  );
  const trackedTotal = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean).length;
  assert.equal(existsSync(join(mainRepo, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const svcTsconfigs = TELCO_SERVICES.filter((s) => existsSync(join(mainRepo, `telco/${s}/tsconfig.json`)));
  assert.equal(svcTsconfigs.length, SERVICE_COUNT, `Expected 100 separate tsconfig.json files, got ${svcTsconfigs.length}`);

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

  // Verify inspectGitHead resolves packed-refs and identical commonDir across main-repo & wt-edge!
  const headShaMain = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const headShaWt = gitSync(wtEdge, ['rev-parse', 'HEAD']);
  assert.equal(headShaMain, headShaWt);
  const hiMain = inspectGitHead(mainRepo);
  const hiWt = inspectGitHead(wtEdge);
  assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
  assert.equal(hiWt.ok, true, `inspectGitHead(wtEdge) failed: ${hiWt.ok ? '' : hiWt.detail}`);
  assert.equal(hiMain.headOid, headShaMain, `inspectGitHead(mainRepo) headOid mismatch: ${hiMain.headOid} vs ${headShaMain}`);
  assert.equal(hiWt.headOid, headShaWt, `inspectGitHead(wtEdge) headOid mismatch: ${hiWt.headOid} vs ${headShaWt}`);
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiWt.commonDir), 'main-repo and wt-edge must share identical commonDir');

  // Verify linked worktree + shared external state.db via --git-common-dir
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtEdge, '.git')).isFile(), true);
  const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtList.length, 2, `Expected 2 active worktrees, got ${wtList.length}`);
  assert.ok(wtList.includes(mainRepo) && wtList.includes(wtEdge));

  const [revMain, revEdge] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtEdge, ['rev-parse', '--git-common-dir']),
  ]);
  assert.equal(revMain.exitCode, 0);
  assert.equal(revEdge.exitCode, 0);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbEdge = resolveExternalDbPath(resolve(wtEdge, revEdge.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbEdge.dbPath, 'main-repo and wt-edge MUST resolve identical external state.db');
  assert.equal(dbMain.repoHash, dbEdge.repoHash);
  const sharedDbPath = dbMain.dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared state.db under DSH_HOME, got ${sharedDbPath}`);

  // 1a. Pure-Node scanIndexClean inside verifyGitControlPlane on 50,000 tracked files (< 120ms base, 0 ENOBUFS!)
  const cpMainSamples = [];
  const cpWtSamples = [];
  for (let i = 0; i < 5; i += 1) {
    const tM = performance.now();
    const cpM = await verifyGitControlPlane(mainRepo);
    cpMainSamples.push(performance.now() - tM);
    assert.equal(cpM.ok, true, `verifyGitControlPlane failed on main-repo (50k): ${cpM.detail}`);
    assert.match(cpM.digest, /^[0-9a-f]{64}$/);

    const tW = performance.now();
    const cpW = await verifyGitControlPlane(wtEdge);
    cpWtSamples.push(performance.now() - tW);
    assert.equal(cpW.ok, true, `verifyGitControlPlane failed on wt-edge (50k): ${cpW.detail}`);
    assert.match(cpW.digest, /^[0-9a-f]{64}$/);
  }
  const cpMainFirstMs = cpMainSamples[0];
  const cpMainMedianMs = median(cpMainSamples);
  const cpWtMedianMs = median(cpWtSamples);
  const scanIndexCleanBudgetMs = machineBudget(SCAN_INDEX_CLEAN_MAX_MS);
  if (cpMainFirstMs >= scanIndexCleanBudgetMs || cpWtSamples[0] >= scanIndexCleanBudgetMs) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:136,192 verifyGitControlPlane() first-call reached >= ${scanIndexCleanBudgetMs}ms (base ${SCAN_INDEX_CLEAN_MAX_MS}ms) on ${trackedTotal} packed files (mainFirst=${cpMainFirstMs.toFixed(1)}ms, wtFirst=${cpWtSamples[0].toFixed(1)}ms).`,
    );
  }
  assert.ok(
    cpMainMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 50,000 files (main), got median=${cpMainMedianMs.toFixed(1)}ms`,
  );
  assert.ok(
    cpWtMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 50,000 files (wt-edge), got median=${cpWtMedianMs.toFixed(1)}ms`,
  );

  // 1b. Clean initial status on BOTH 50k packed worktrees
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean packed main-repo');
  assert.deepEqual(await listDirtyPaths(wtEdge), [], 'Expected clean packed wt-edge');

  // 1c. O(dirty) capture + reconcile benchmark across 50,000 real packed tracked files (< 2,500ms median on BOTH!)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'telco/svc-001/src/handlers/handler-001.ts';
  const benchOrig = readFileSync(join(mainRepo, benchRel), 'utf8');
  const runDirtyCycle = async (targetRepo, tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(targetRepo, ['telco/svc-001/tests/unit.test.mjs']);
    writeFileSync(join(targetRepo, benchRel), `${benchOrig}// bench50k:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot: targetRepo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['telco/svc-001/src/**'],
      lockedPaths: ['telco/svc-001/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected 50k benchmark cycle ok on ${targetRepo}, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  const coldDirtyMs = await runDirtyCycle(mainRepo, 'cold-warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 5; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(mainRepo, `iter-${i}`));
  }
  writeFileSync(join(mainRepo, benchRel), benchOrig, 'utf8');

  const wtDirtyColdMs = await runDirtyCycle(wtEdge, 'wt-edge-cold');
  const wtDirtyWarmSamples = [];
  for (let i = 1; i <= 3; i += 1) {
    wtDirtyWarmSamples.push(await runDirtyCycle(wtEdge, `wt-edge-warm-${i}`));
  }
  writeFileSync(join(wtEdge, benchRel), benchOrig, 'utf8');

  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  const wtDirtyMs = median(wtDirtyWarmSamples);
  assert.ok(medianDirtyMs < perfBudget(4000), `Expected O(dirty) median < 4000ms on 50,000 files (main), got ${medianDirtyMs.toFixed(1)}ms`);
  assert.ok(wtDirtyMs < perfBudget(4000), `Expected O(dirty) median < 4000ms on 50,000 files (wt-edge), got ${wtDirtyMs.toFixed(1)}ms`);
  if (medianDirtyMs > machineBudget(1200) || wtDirtyMs > machineBudget(1200)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:250 O(dirty) capture+reconcile exceeded 1200ms on ${trackedTotal} packed files (mainMedian=${medianDirtyMs.toFixed(1)}ms, cold=${coldDirtyMs.toFixed(1)}ms; wtEdgeMedian=${wtDirtyMs.toFixed(1)}ms, cold=${wtDirtyColdMs.toFixed(1)}ms).`,
    );
  }

  // 1d. Atomic `git cat-file` firewall rollback verification at 50,000 packed files
  const snapBlocked = await gitEngine.capturePreDispatchSnapshot(mainRepo, ['telco/svc-100/tests/unit.test.mjs']);
  const strayRel = 'telco/svc-100/src/handlers/handler-495.ts';
  const strayOrig = readFileSync(join(mainRepo, strayRel), 'utf8');
  const strayHeadBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${strayRel}`], {
    cwd: mainRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(strayOrig, strayHeadBlob, 'Expected clean tracked file to match git cat-file blob HEAD');

  writeFileSync(join(mainRepo, strayRel), `${strayOrig}// unauthorized-tamper-50k\n`, 'utf8');
  const tRb0 = performance.now();
  const recBlocked = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapBlocked,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['telco/svc-001/src/**'],
    lockedPaths: ['telco/svc-100/tests/unit.test.mjs'],
  });
  const rollbackMs = performance.now() - tRb0;
  assert.equal(recBlocked.ok, false, 'Expected out-of-scope tamper to telco/svc-100 to be blocked');
  assert.equal(recBlocked.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBlocked.rolledBackPaths.includes(strayRel));
  assert.equal(readFileSync(join(mainRepo, strayRel), 'utf8'), strayHeadBlob, 'Atomic git cat-file rollback must restore file byte-exact');
  const strayDirLeftovers = readdirSync(dirname(join(mainRepo, strayRel))).filter((f) => f.startsWith('.berry-rb-'));
  assert.deepEqual(strayDirLeftovers, [], `Expected 0 leftover .berry-rb-* temp files, found: ${strayDirLeftovers.join(', ')}`);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected main-repo clean immediately after atomic git cat-file rollback');

  console.log(
    `Scale verified : 100 services x 500 = ${trackedTelcoFiles.length} telco files (${trackedTotal} tracked) | git fast-import=${(fastImportMs).toFixed(1)}ms, checkout=${(checkoutMs).toFixed(1)}ms, gc=${(gitGcMs).toFixed(1)}ms, wt=${(wtMs).toFixed(1)}ms (totalSeed=${(seedMs).toFixed(1)}ms) | packed=${packFiles.length} pack (${Math.round(packBytes / 1024)}KB, packed-refs=${packedRefsExists}) | 2 worktrees (main, wt-edge) | tsconfigs=100 (no root) | layers=100 (${LAYER_FILE_PAIRS} pairs)`,
  );
  console.log(
    `Shared state.db: repoHash=${dbMain.repoHash} | dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=${cpMainMedianMs.toFixed(1)}ms (first=${cpMainFirstMs.toFixed(1)}ms) wt=${cpWtMedianMs.toFixed(1)}ms (< ${SCAN_INDEX_CLEAN_MAX_MS}ms base, ${scanIndexCleanBudgetMs}ms budget) | ENOBUFS=0`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms | cold=${coldDirtyMs.toFixed(1)}ms | wt=${wtDirtyMs.toFixed(1)}ms (wtCold=${wtDirtyColdMs.toFixed(1)}ms, < 4000ms on 50,000 packed files) | atomicCatFileRollback=PASS (${rollbackMs.toFixed(1)}ms, leftovers=0)`,
  );

  // ==========================================================================
  // Stage 2 — 100-Package allMode (100/100 tsconfigs!) + 50,000-File tscRepoDigest Cold vs Cached + 5,000,000-Pair arch-fitness (Packed HEAD Fast-Path!)
  // ==========================================================================
  stage(
    2,
    '100-Package allMode (100/100 tsconfigs!) + 50,000-File tscRepoDigest Cold vs Cached + 5,000,000-Pair arch-fitness (Packed HEAD Fast-Path)',
  );

  // 2a. Verify detectNativeAnalyzers(mainRepo, []) and detectNativeAnalyzers(wtEdge, []) discover ALL 100/100 tsconfigs!
  const tAllMode = performance.now();
  const allModeTscSpecs = detectNativeAnalyzers(mainRepo, []).filter((s) => s.name === 'tsc');
  const allModeMs = performance.now() - tAllMode;
  assert.equal(
    allModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected allMode detectNativeAnalyzers(mainRepo, []) to discover 100/100 tsconfigs, got ${allModeTscSpecs.length}`,
  );
  const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
  assert.ok(allModeCfgs.includes('telco/svc-001/tsconfig.json'));
  assert.ok(allModeCfgs.includes('telco/svc-050/tsconfig.json'));
  assert.ok(allModeCfgs.includes('telco/svc-100/tsconfig.json'));

  const wtAllModeTscSpecs = detectNativeAnalyzers(wtEdge, []).filter((s) => s.name === 'tsc');
  assert.equal(
    wtAllModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected wt-edge allMode to discover 100/100 tsconfigs, got ${wtAllModeTscSpecs.length}`,
  );

  // 2b. Dirty telco/svc-001, telco/svc-050, telco/svc-100 (real TS2322 in svc-100!)
  const dirtyTsPaths = DIRTY_TSC_SERVICES.map((s) => `telco/${s}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(mainRepo, rel), 'utf8'));
  }

  const detectedDirtyTsc = detectNativeAnalyzers(mainRepo, dirtyTsPaths).filter((s) => s.name === 'tsc');
  assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

  writeFileSync(
    join(mainRepo, 'telco/svc-001/src/index.ts'),
    `${origIndexContents.get('telco/svc-001/src/index.ts')}// dirty-stage2:svc-001\n`,
    'utf8',
  );
  writeFileSync(
    join(mainRepo, 'telco/svc-050/src/index.ts'),
    `${origIndexContents.get('telco/svc-050/src/index.ts')}// dirty-stage2:svc-050\n`,
    'utf8',
  );
  writeFileSync(join(mainRepo, 'telco/svc-100/src/index.ts'), makeSvc100BrokenIndexTs(), 'utf8');

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in telco/svc-100/src/index.ts');
  const ts2322 = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'telco/svc-100/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(ts2322, `Expected TS2322 finding in telco/svc-100/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

  // 2c. Fix telco/svc-100/src/index.ts -> measure 50,000-file cold vs cached tscRepoDigest speedup!
  writeFileSync(
    join(mainRepo, 'telco/svc-100/src/index.ts'),
    `${origIndexContents.get('telco/svc-100/src/index.ts')}// fixed-stage2:svc-100\n`,
    'utf8',
  );

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing svc-100, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  assert.ok(cachedMs < coldMs, `Expected cached (${cachedMs.toFixed(1)}ms) faster than cold (${coldMs.toFixed(1)}ms)`);

  if (cachedMs > machineBudget(600)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/native-analyzers.ts:68-104 tscRepoDigest() cached re-run took ${cachedMs.toFixed(1)}ms on ${trackedTotal} packed files (cold=${coldMs.toFixed(1)}ms, ${speedup.toFixed(2)}x).`,
    );
  }

  // 2d. 5,000,000-pair arch-fitness: verify Packed `HEAD` `git grep` fast-path on BOTH packed main & packed wt-edge!
  const mainPackActive =
    existsSync(join(hiMain.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiMain.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  const wtPackActive =
    existsSync(join(hiWt.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiWt.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  assert.equal(mainPackActive, true, 'Packed HEAD fast-path packfile must be visible from main-repo');
  assert.equal(wtPackActive, true, 'Packed HEAD fast-path packfile must be visible from wt-edge via commonDir');

  // Directly verify `git grep -l -a -F ... HEAD` operates cleanly against the packfile in BOTH worktrees
  const probeGrepMain = gitSync(mainRepo, ['grep', '-l', '-a', '-F', '-e', 'computeTelcoEdgeRoutingDigest', 'HEAD', '--', 'telco/svc-100']);
  const probeGrepWt = gitSync(wtEdge, ['grep', '-l', '-a', '-F', '-e', 'computeTelcoEdgeRoutingDigest', 'HEAD', '--', 'telco/svc-100']);
  assert.ok(probeGrepMain.includes('HEAD:telco/svc-100/src/unit.mjs'));
  assert.ok(probeGrepWt.includes('HEAD:telco/svc-100/src/unit.mjs'));

  const tArchInc = performance.now();
  const archIncClean = runArchFitnessCheck(mainRepo, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings: ${JSON.stringify(archIncClean)}`);

  const tArchFull = performance.now();
  const archFullClean = runArchFitnessCheck(mainRepo, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings on packed main: ${JSON.stringify(archFullClean)}`);

  const tArchWtFull = performance.now();
  const archWtFullClean = runArchFitnessCheck(wtEdge, []);
  const archWtFullMs = performance.now() - tArchWtFull;
  assert.equal(archWtFullClean.length, 0, `Unexpected full-repo arch findings on packed wt-edge: ${JSON.stringify(archWtFullClean)}`);

  if (archFullMs > machineBudget(2500) || archWtFullMs > machineBudget(2500)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/arch-fitness.ts:139-164 runArchFitnessCheck(..., []) packed HEAD full-repo scan on 50,000 files x 100 layers (5,000,000 pairs) took main=${archFullMs.toFixed(1)}ms, wtEdge=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 3 files).`,
    );
  }

  // 2e. Multi-line static import & multi-line dynamic import() svc-001 -> svc-100 on BOTH packed main AND packed wt-edge!
  const multiLineIllegalTs = [
    '// Multi-line upward import torture test (telco/svc-001 -> telco/svc-100)',
    'import {',
    '  SVC_100_TELCO_TIER,',
    "} from '../../svc-100/src/index.ts';",
    '',
    'export const BAD_UPWARD_TELCO_REF = SVC_100_TELCO_TIER;',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'telco/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');

  const multiLineIncFindings = runArchFitnessCheck(mainRepo, ['telco/svc-001/src/index.ts']);
  const multiLineFullFindings = runArchFitnessCheck(mainRepo, []);
  const incHit = multiLineIncFindings.find(
    (f) => f.path === 'telco/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  const fullHit = multiLineFullFindings.find(
    (f) => f.path === 'telco/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
  if (!fullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line illegal upward import in telco/svc-001/src/index.ts.',
    );
  }
  assert.ok(fullHit, `Full-repo packed arch-fitness missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);

  const multiLineDynImportTs = [
    '// Multi-line dynamic import() torture test (telco/svc-001 -> telco/svc-100)',
    'export async function loadIllegalSvc100() {',
    '  return import(',
    "    '../../svc-100/src/index.ts'",
    '  );',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'telco/svc-001/src/index.ts'), multiLineDynImportTs, 'utf8');
  const dynFullFindings = runArchFitnessCheck(mainRepo, []);
  const dynHit = dynFullFindings.find(
    (f) => f.path === 'telco/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!dynHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:12,155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line dynamic import() in telco/svc-001/src/index.ts.',
    );
  }
  assert.ok(dynHit, `Full-repo packed arch-fitness missed multi-line dynamic import(): ${JSON.stringify(dynFullFindings)}`);

  // Also verify packed HEAD + dirty merge on linked worktree `wt-edge`!
  const wtSvc001Orig = readFileSync(join(wtEdge, 'telco/svc-001/src/index.ts'), 'utf8');
  writeFileSync(join(wtEdge, 'telco/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');
  const wtFullIllegalFindings = runArchFitnessCheck(wtEdge, []);
  const wtFullHit = wtFullIllegalFindings.find(
    (f) => f.path === 'telco/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!wtFullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(wtEdge, []) missed dirty multi-line upward import in linked worktree wt-edge.',
    );
  }
  assert.ok(wtFullHit, `Packed wt-edge full-repo arch-fitness missed multi-line import: ${JSON.stringify(wtFullIllegalFindings)}`);
  writeFileSync(join(wtEdge, 'telco/svc-001/src/index.ts'), wtSvc001Orig, 'utf8');

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(mainRepo, rel), orig, 'utf8');
  }

  console.log(
    `allMode 100-pkg: detectNativeAnalyzers(mainRepo, []) discovered ${allModeTscSpecs.length}/100 tsconfigs (wt=${wtAllModeTscSpecs.length}/100, ${allModeMs.toFixed(1)}ms) | dirty=3/3 [svc-001, svc-050, svc-100] | caught TS2322 in telco/svc-100/src/index.ts (${failMs.toFixed(1)}ms)`,
  );
  console.log(
    `50k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 50,000-file packed digest) | speedup=${speedup.toFixed(2)}x`,
  );
  console.log(
    `Arch-fitness50k: packedHeadFastPath(main&wt)=VERIFIED | incremental(3 files)=${archIncMs.toFixed(1)}ms | full-repo(50,000 files x 100 layers = 5,000,000 pairs) main=${archFullMs.toFixed(1)}ms wt=${archWtFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT`,
  );

  // ==========================================================================
  // Stage 3 — Dual-Worktree 50k Execution (Main T3 V8 100% + wt-edge T2 Go + Python) + 50k Crash Recovery
  // ==========================================================================
  stage(
    3,
    'Dual-Worktree 50k Execution (Main T3 node --test V8 100% + wt-edge T2 Go go test -json + Python unittest) + 50k Non-Destructive Crash Recovery',
  );

  const hostMod = await importBuiltHost('dual-50k');
  const clientMod = loadBuiltClient();

  const hostMain = createIsolatedDshHost('main-repo');
  const hostEdge = createIsolatedDshHost('wt-edge');
  hosts.push(hostMain, hostEdge);

  const mainService = await hostMain.mountBuiltHost(hostMod, { dshHome });
  hostMain.mountBuiltClient(clientMod);
  const edgeService = await hostEdge.mountBuiltHost(hostMod, { dshHome });
  hostEdge.mountBuiltClient(clientMod);

  assert.equal(mainService.getVerifiers().length, 0, 'main-repo must start with 0 custom verifiers');
  assert.equal(edgeService.getVerifiers().length, 0, 'wt-edge must start with 0 custom verifiers');

  const mainAgent = { id: 'agent-telco-main-50k', sessionId: 'sess-telco-main-50k', parentId: null, workspaceRoot: mainRepo, cwd: mainRepo };
  const edgeAgent = { id: 'agent-telco-edge-50k', sessionId: 'sess-telco-edge-50k', parentId: null, workspaceRoot: wtEdge, cwd: wtEdge };
  hostMain.registerAgent(mainAgent);
  hostEdge.registerAgent(edgeAgent);

  const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
  const edgeCtx = { sessionId: edgeAgent.sessionId, workspaceRoot: wtEdge, agent: edgeAgent };

  // 3a. Start BOTH Runs CONCURRENTLY across the two 50,000-file packed worktrees!
  const startMain = await hostMain.runCommandHandler(
    'ultracode',
    'Deliver 50,000-file 100-service Planetary Telco & Edge Cloud Monorepo across 2 slices --budget 2.00 --hours 4',
    mainCtx,
  );
  assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
  assert.ok(startMain.text.includes('Started T3 run'));

  const startEdge = await hostEdge.runCommandHandler(
    'berry',
    'Deliver Go edge anycast BGP router and Python 5G slice QoS admission policy in wt-edge',
    edgeCtx,
  );
  assert.equal(startEdge.ok, true, `wt-edge T2 start failed: ${startEdge.text}`);
  assert.ok(startEdge.text.includes('Started T2 run'));

  const mainState = hostMain.getState();
  const edgeState = hostEdge.getState();
  const storeMain = mainState.stores.get(mainRepo);
  const storeEdge = edgeState.stores.get(wtEdge);
  assert.ok(storeMain && storeEdge, 'Expected both 50k worktree hosts to open SqliteStateStore');
  assert.equal(storeMain.dbPath, sharedDbPath);
  assert.equal(storeEdge.dbPath, sharedDbPath);
  assert.notEqual(storeMain, storeEdge, 'Expected two distinct concurrent SQLite writer handles');

  const activeMainRun = storeMain.getActiveRun(mainRepo);
  const activeEdgeRun = storeEdge.getActiveRun(wtEdge);
  assert.ok(activeMainRun && activeEdgeRun);
  const mainRunId = activeMainRun.runId;
  const edgeRunId = activeEdgeRun.runId;
  assert.notEqual(mainRunId, edgeRunId);
  assert.equal(activeMainRun.tier, 3);
  assert.equal(activeEdgeRun.tier, 2);

  let falseTamperCount = 0;
  const assertBothSentinelsClean = (phaseLabel) => {
    for (const [name, st] of [
      ['main-repo', storeMain],
      ['wt-edge', storeEdge],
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
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-tc-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-tc-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-tc-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-telco-50k',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '50,000-file 100-service Planetary Telco & Edge Cloud Monorepo seeded via git fast-import + git gc with linked wt-edge worktree',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm 100-layer Planetary Telco DAG, 0-custom-verifier polyglot execution, and canonical computeTelcoEdgeRoutingDigest in telco/svc-100/src/unit.mjs?' }],
        autoResolvedDecisions: [
          {
            topic: '100-layer Planetary Telco DAG',
            decision: 'svc-001 -> svc-100 strict DAG enforced by .berrycode/arch-manifest.yaml across 5,000,000 layer-file pairs',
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
          answer: 'Enforce 100-layer Planetary Telco DAG, dual-worktree shared state.db isolation, and 100% V8 diff coverage for computeTelcoEdgeRoutingDigest',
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
            statement: 'Enforce 100-layer Planetary Telco DAG, 0-custom-verifier polyglot oracles, and 100% V8 diff coverage on canonical telco/svc-100/src/unit.mjs',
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
          { reqId: 'REQ-SVC001', kind: 'REQ', statement: 'Implement computeSvc001Score in telco/svc-001/src/unit.mjs under 100-layer DAG + diff-guard' },
          { reqId: 'REQ-SVC050', kind: 'REQ', statement: 'Implement computeSvc050Score in telco/svc-050/src/unit.mjs' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: RAN Ingress (svc-001) & Regional Backhaul Core (svc-050)',
            reqIds: ['CLAR-1', 'REQ-SVC001', 'REQ-SVC050'],
          },
          {
            unitId: 'u-s1-svc001',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement computeSvc001Score in telco/svc-001/src/unit.mjs',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            allowedWriteGlobs: ['telco/svc-001/src/**'],
          },
          {
            unitId: 'u-s1-svc050',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement computeSvc050Score in telco/svc-050/src/unit.mjs',
            reqIds: ['REQ-SVC050'],
            allowedWriteGlobs: ['telco/svc-050/src/**'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2: Subsea Optical Mesh (svc-099) & Canonical Edge Routing Digest V8 100% (svc-100) (Sketch)',
            reqIds: ['REQ-SVC099', 'REQ-TELCO-DIGEST'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc001',
            kind: 'unit',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            argv: [process.execPath, '--test', 'telco/svc-001/tests/unit.test.mjs'],
            lockedTestPaths: ['telco/svc-001/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc050',
            kind: 'unit',
            reqIds: ['REQ-SVC050'],
            argv: [process.execPath, '--test', 'telco/svc-050/tests/unit.test.mjs'],
            lockedTestPaths: ['telco/svc-050/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `main-repo lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);

  // Interleaved: Lock wt-edge T2 Plan (Go `go test -json` Edge Anycast Router + Python `unittest` 5G Slice QoS Policy)!
  const lockEdge = parseJson(
    await hostEdge.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-GO-ROUTER', kind: 'REQ', statement: 'Implement Go edge anycast BGP router verified by built-in go test -json ./...' },
          { reqId: 'REQ-PY-QOS', kind: 'REQ', statement: 'Implement Python 5G slice QoS admission policy verified by built-in python3 -m unittest' },
        ],
        units: [
          {
            unitId: 'u-edge-go',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement Go edge anycast BGP router in services/edge-router-go/router/router.go',
            reqIds: ['REQ-GO-ROUTER'],
            allowedWriteGlobs: ['services/edge-router-go/router/router.go'],
          },
          {
            unitId: 'u-edge-py',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement Python 5G slice QoS admission policy in services/slice-qos-py/qos_policy.py',
            reqIds: ['REQ-PY-QOS'],
            allowedWriteGlobs: ['services/slice-qos-py/qos_policy.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-edge-go',
            kind: 'unit',
            cwd: 'services/edge-router-go',
            reqIds: ['REQ-GO-ROUTER'],
            argv: ['go', 'test', '-json', './...'],
            lockedTestPaths: ['services/edge-router-go/router/router_test.go'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-edge-py',
            kind: 'unit',
            cwd: 'services/slice-qos-py',
            reqIds: ['REQ-PY-QOS'],
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            lockedTestPaths: ['services/slice-qos-py/tests/test_qos_policy.py'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      edgeCtx,
    ),
  );
  assert.equal(lockEdge.ok, true, `wt-edge lock_plan failed: ${JSON.stringify(lockEdge)}`);
  assertBothSentinelsClean('post-dual-lock');

  const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
  const dockEdge = hostEdge.renderBrowserDock(edgeCtx.sessionId);
  assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main-repo, got ${JSON.stringify(dockMain)}`);
  assert.ok(dockEdge && JSON.stringify(dockEdge).includes('T2'), `Expected live T2 dock on wt-edge, got ${JSON.stringify(dockEdge)}`);

  const reqEvidenceRef = new Map([['CLAR-1', '.berrycode/arch-manifest.yaml:1']]);
  const provenReqIds = ['CLAR-1'];

  // --- 3c. Main-Repo S-1 Unit 1: telco/svc-001 (Dynamic Secret Diff-Guard + Multi-line Arch Guard -> Clean -> Done!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc001' }, mainCtx)).ok, true);

  // Inject dynamically assembled synthetic secret -> caught by runDiffGuard & /berry review!
  const taintedSvc001 = `${makeTelcoUnitImpl(1)}export const TELCO_CORE_API_KEY = "${SYNTH_PLANETARY_TELCO_SECRET}";\n`;
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-001/src/unit.mjs', taintedSvc001, mainCtx)).isError, false);
  const taintedDiff = gitSync(mainRepo, ['diff', 'HEAD', '--', 'telco/svc-001/src/unit.mjs']);
  const taintedDg = runDiffGuard({
    repoRoot: mainRepo,
    changedPaths: ['telco/svc-001/src/unit.mjs'],
    diffText: taintedDiff,
  });
  assert.equal(taintedDg.ok, false, 'Expected dynamic synthetic secret to fail diff-guard');
  assert.ok(taintedDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === 'telco/svc-001/src/unit.mjs'));
  const reviewTainted = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewTainted.diffGuardOk, false, 'Expected /berry review to catch dynamic secret');
  assert.ok(reviewTainted.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));

  // Inject illegal multi-line upward import svc-001 -> svc-100 -> blocked by T3 submit_unit arch-manifest gate!
  const illegalMultiLineUnitSrc = [
    'import {',
    '  computeTelcoEdgeRoutingDigest',
    "} from '../../svc-100/src/unit.mjs';",
    'export function computeSvc001Score(input) {',
    '  return computeTelcoEdgeRoutingDigest(input, 100).length;',
    '}',
    '',
  ].join('\n');
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-001/src/unit.mjs', illegalMultiLineUnitSrc, mainCtx)).isError, false);
  const badSvc001Submit = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Attempt illegal multi-line import svc-001 -> svc-100' },
      mainCtx,
    ),
  );
  assert.equal(badSvc001Submit.ok, false, 'Expected T3 submit_unit arch-manifest gate to block multi-line svc-001 -> svc-100 import');
  assert.equal(badSvc001Submit.code, 'ORACLE_FAILED');
  assert.ok(String(badSvc001Submit.detail).includes('Layer layer-svc-001 forbids import'));

  // Clean implementation -> /berry review PASS -> submit_unit PASS!
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-001/src/unit.mjs', makeTelcoUnitImpl(1), mainCtx)).isError, false);
  const reviewClean = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewClean.ok, true, `Expected clean /berry review, got: ${JSON.stringify(reviewClean)}`);
  assert.equal(reviewClean.diffGuardOk, true);
  const svc001Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Verified telco/svc-001 computeSvc001Score' },
      mainCtx,
    ),
  );
  assert.equal(svc001Green.ok, true, `u-s1-svc001 submit failed: ${JSON.stringify(svc001Green)}`);
  reqEvidenceRef.set('REQ-SVC001', 'telco/svc-001/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC001');

  // --- 3d. Interleaved wt-edge T2 Unit 1: Real Go Edge Anycast Router (`go test -json ./...`, RED -> GREEN, 0 custom verifiers) ---
  assert.equal(parseJson(await hostEdge.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-edge-go' }, edgeCtx)).ok, true);
  const goRed = parseJson(
    await hostEdge.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-edge-go', changedPaths: ['services/edge-router-go/router/router.go'] },
      edgeCtx,
    ),
  );
  assert.equal(goRed.ok, false, 'Expected RED go test -json on stub router.go');
  assert.equal(goRed.code, 'ORACLE_FAILED');
  assert.ok(goRed.receipts[0].failedCount >= 1);

  assert.equal((await hostEdge.dispatchWriteTool('services/edge-router-go/router/router.go', GO_EDGE_ROUTER_IMPL, edgeCtx)).isError, false);
  const goGreen = parseJson(
    await hostEdge.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-edge-go',
        changedPaths: ['services/edge-router-go/router/router.go'],
        summary: 'Verified Go edge anycast BGP router in wt-edge via built-in go test -json ./...',
      },
      edgeCtx,
    ),
  );
  assert.equal(goGreen.ok, true, `u-edge-go submit failed: ${JSON.stringify(goGreen)}`);
  assert.equal(goGreen.receipts[0].passedCount, 3);
  assert.ok(readFileSync(join(mainRepo, 'services/edge-router-go/router/router.go'), 'utf8').includes('return -1'));

  // --- 3e. Main-Repo S-1 Unit 2: telco/svc-050 ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc050' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-050/src/unit.mjs', makeTelcoUnitImpl(50), mainCtx)).isError, false);
  const svc050Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc050', summary: 'Verified telco/svc-050 computeSvc050Score' },
      mainCtx,
    ),
  );
  assert.equal(svc050Green.ok, true, `u-s1-svc050 submit failed: ${JSON.stringify(svc050Green)}`);
  reqEvidenceRef.set('REQ-SVC050', 'telco/svc-050/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC050');

  // --- 3f. Interleaved wt-edge T2 Unit 2: Real Python 5G Slice QoS Policy (`python3 -m unittest`, RED -> GREEN, 0 __pycache__, 0 custom verifiers) ---
  assert.equal(parseJson(await hostEdge.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-edge-py' }, edgeCtx)).ok, true);
  const pyRed = parseJson(
    await hostEdge.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-edge-py', changedPaths: ['services/slice-qos-py/qos_policy.py'] },
      edgeCtx,
    ),
  );
  assert.equal(pyRed.ok, false, 'Expected RED python3 -m unittest on stub qos_policy.py');
  assert.equal(pyRed.code, 'ORACLE_FAILED');
  assert.ok(pyRed.receipts[0].failedCount >= 1);

  assert.equal((await hostEdge.dispatchWriteTool('services/slice-qos-py/qos_policy.py', PY_SLICE_QOS_IMPL, edgeCtx)).isError, false);
  const pyGreen = parseJson(
    await hostEdge.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-edge-py',
        changedPaths: ['services/slice-qos-py/qos_policy.py'],
        summary: 'Verified Python 5G network-slice QoS policy in wt-edge via built-in python3 -m unittest',
      },
      edgeCtx,
    ),
  );
  assert.equal(pyGreen.ok, true, `u-edge-py submit failed: ${JSON.stringify(pyGreen)}`);
  assert.equal(pyGreen.receipts[0].passedCount, 3);
  const pycacheEdge = listMatchingFiles(wtEdge, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(pycacheEdge, [], `Expected 0 __pycache__/.pyc in wt-edge, found: ${pycacheEdge.join(', ')}`);
  assert.ok(readFileSync(join(mainRepo, 'services/slice-qos-py/qos_policy.py'), 'utf8').includes('return "UNKNOWN"'));

  // Record distinct per-worktree debt notes while BOTH runs are concurrently active!
  const mainDebtRec = parseJson(
    await hostMain.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'telco/svc-100/src/unit.mjs',
        title: 'MAIN-TELCO-DEBT: Subsea optical reroute pre-computation',
        summary: 'Pre-compute backup subsea fiber failover tables before 6G orbital handoff peak.',
        ceiling: 'max 500k edge PoP BGP route updates/sec per regional core',
        upgradePlan: 'Enable hardware-offloaded Segment Routing v6 (SRv6) fast reroute in Phase 2.',
      },
      mainCtx,
    ),
  );
  assert.equal(mainDebtRec.ok, true, `main-repo record_debt failed: ${JSON.stringify(mainDebtRec)}`);
  const mainDebtId = mainDebtRec.noteId;

  const edgeDebtId = 'debt-wt-edge-bgp-radix-trie';
  storeEdge.upsertLedgerNote(wtEdge, {
    noteId: edgeDebtId,
    kind: 'debt',
    scopePath: 'services/edge-router-go/router/router.go',
    title: 'EDGE-ROUTER-DEBT: Linear PoP scan in SelectLowestLatencyPop',
    summary: 'Replace linear edge route scan with SIMD-friendly radix trie for planetary anycast tables.',
    ceiling: 'wt-edge canary PoP table <= 1024 active peers',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Switch to lock-free radix trie after BGP replay benchmark.',
    status: 'active',
  });
  assertBothSentinelsClean('post-interleaved-polyglot-and-debt');

  // --- 3g. Close S-1 -> refine & lock S-2 (telco/svc-099 + canonical telco/svc-100 V8 100%) ---
  hostMain.setWorkflowHandler(async (opts) => {
    assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-a', toolName: 'read', payload: { callId: 's1-r' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-b', toolName: 'grep', payload: { callId: 's1-g' } });
    return {
      id: 'wf-telco-slice-S1',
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
        reqIds: ['REQ-SVC099', 'REQ-TELCO-DIGEST'],
        tasks: [
          {
            unitId: 'u-s2-svc099',
            seq: 1,
            wave: 1,
            title: 'Implement computeSvc099Score in telco/svc-099/src/unit.mjs',
            reqIds: ['REQ-SVC099'],
            allowedWriteGlobs: ['telco/svc-099/src/**'],
          },
          {
            unitId: 'u-s2-svc100-edge',
            seq: 2,
            wave: 2,
            title: 'Implement canonical computeTelcoEdgeRoutingDigest in telco/svc-100/src/unit.mjs with V8 100% coverage',
            reqIds: ['REQ-TELCO-DIGEST'],
            allowedWriteGlobs: ['telco/svc-100/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc099',
            kind: 'unit',
            reqIds: ['REQ-SVC099'],
            argv: [process.execPath, '--test', 'telco/svc-099/tests/unit.test.mjs'],
            lockedTestPaths: ['telco/svc-099/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc100-edge',
            kind: 'unit',
            reqIds: ['REQ-TELCO-DIGEST'],
            argv: [process.execPath, '--test', 'telco/svc-100/tests/unit.test.mjs'],
            lockedTestPaths: ['telco/svc-100/tests/unit.test.mjs'],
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
          { reqId: 'REQ-SVC099', kind: 'REQ', statement: 'Implement computeSvc099Score in telco/svc-099/src/unit.mjs' },
          { reqId: 'REQ-TELCO-DIGEST', kind: 'REQ', statement: 'Implement canonical computeTelcoEdgeRoutingDigest in telco/svc-100/src/unit.mjs with 100% V8 diff coverage' },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
  const catalogBytes = Buffer.byteLength(mainState.reuseCatalogs.get(mainRunId) ?? '', 'utf8');
  assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);

  // --- 3h. 50,000-File Non-Destructive Crash Recovery (refs/berrycode/crash/..., WIP preserved, HEAD untouched!) ---
  const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const managedRel = 'telco/svc-099/src/unit.mjs';
  const managedOrig = readFileSync(join(mainRepo, managedRel), 'utf8');
  const wipRel = 'notes/planetary-telco-noc-wip.txt';
  const wipContent = 'Human planetary telco NOC incident WIP notes — must survive SIGKILL crash recovery untouched at 50,000 packed files.\n';
  const staleLockRel = '.git/index.lock';

  writeFileSync(join(mainRepo, managedRel), '// partial-crashed-write-before-sigkill-50k\nexport const CRASHED = true;\n', 'utf8');
  mkdirSync(join(mainRepo, 'notes'), { recursive: true });
  writeFileSync(join(mainRepo, wipRel), wipContent, 'utf8');
  writeFileSync(join(mainRepo, staleLockRel), '999999\n', 'utf8');

  const tCrash = performance.now();
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot: mainRepo,
    runId: mainRunId,
    state: 'EXECUTING',
    activeUnitId: 'u-s2-svc099',
    managedPaths: [managedRel],
    preRunWipPaths: [wipRel],
    lastEventsSummary: ['slice S-1 verified (svc-001/svc-050)', 'wt-edge T2 verified (Go/Python)', 'SIGKILL simulated at 50,000 packed files'],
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
  assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill-50k'), 'Crash snapshot ref must preserve crashed dirty state');
  const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);

  if (crashMs > machineBudget(2500)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/forensics.ts:123-181 recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on ${trackedTotal} packed files.`,
    );
  }
  rmSync(join(mainRepo, 'notes'), { recursive: true, force: true });

  // --- 3i. Complete Main-Repo S-2 Units: svc-099 and Canonical svc-100 Edge Routing Digest (node --test V8 100%!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc099' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-099/src/unit.mjs', makeTelcoUnitImpl(99), mainCtx)).isError, false);
  const svc099Green = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-svc099', summary: 'Verified telco/svc-099 computeSvc099Score' }, mainCtx),
  );
  assert.equal(svc099Green.ok, true, `u-s2-svc099 submit failed: ${JSON.stringify(svc099Green)}`);
  reqEvidenceRef.set('REQ-SVC099', 'telco/svc-099/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC099');

  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc100-edge' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('telco/svc-100/src/unit.mjs', makeTelcoUnitImpl(100), mainCtx)).isError, false);
  const telcoDigestGreen = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-s2-svc100-edge',
        changedPaths: ['telco/svc-100/src/unit.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
        summary: 'Verified canonical Planetary Telco edge routing digest with 100% V8 diff coverage',
      },
      mainCtx,
    ),
  );
  assert.equal(telcoDigestGreen.ok, true, `u-s2-svc100-edge submit failed: ${JSON.stringify(telcoDigestGreen)}`);
  assert.equal(telcoDigestGreen.receipts[0].passedCount, 1);
  assert.equal(telcoDigestGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${telcoDigestGreen.receipts[0].v8DiffCoverage}`);
  const persistedTelcoOracle = queryOracleRow(storeMain.dbPath, mainRunId, 'orc-svc100-edge');
  assert.equal(Number(persistedTelcoOracle.v8_diff_coverage), 1);
  reqEvidenceRef.set('REQ-TELCO-DIGEST', 'telco/svc-100/src/unit.mjs:3');
  provenReqIds.push('REQ-TELCO-DIGEST');

  // --- 3j. Close BOTH Concurrent Runs (wt-edge T2 + main-repo T3) Cleanly -> IDLE / completed ---
  const closeEdge = parseJson(
    await hostEdge.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Linked worktree wt-edge T2 verified Go edge anycast BGP router (go test -json) and Python 5G slice QoS admission policy (unittest) with 0 custom verifiers.',
      },
      edgeCtx,
    ),
  );
  assert.equal(closeEdge.ok, true, `wt-edge close failed: ${JSON.stringify(closeEdge)}`);
  assert.equal(closeEdge.state, 'IDLE');
  assert.equal(closeEdge.outcome, 'completed');
  assert.equal(hostEdge.renderBrowserDock(edgeCtx.sessionId), null, 'wt-edge browser dock must hide after IDLE closeout');

  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-telco-50k',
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
        finalSummary: '50,000-file 100-service Planetary Telco & Edge Cloud Monorepo verified across concurrent main T3 + wt-edge T2 with 0 custom verifiers.',
      },
      mainCtx,
    ),
  );
  assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
  assert.equal(closeMain.state, 'IDLE');
  assert.equal(closeMain.outcome, 'completed');
  assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null, 'main-repo browser dock must hide after IDLE closeout');

  assert.equal(mainService.getVerifiers().length, 0);
  assert.equal(edgeService.getVerifiers().length, 0);
  assertBothSentinelsClean('post-dual-close');

  const mainEvents = storeMain.listEvents(mainRunId);
  const edgeEvents = storeEdge.listEvents(edgeRunId);
  assert.equal(verifyEventHashChain(mainEvents).ok, true, 'main-repo event hash chain must be valid');
  assert.equal(verifyEventHashChain(edgeEvents).ok, true, 'wt-edge event hash chain must be valid');
  assert.ok(mainEvents.length >= 25, `Expected >= 25 main-repo events, got ${mainEvents.length}`);
  assert.ok(edgeEvents.length >= 10, `Expected >= 10 wt-edge events, got ${edgeEvents.length}`);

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
    `wt-edge Go     : built-in runOracleInPlace (cwd=services/edge-router-go) | go test -json ./... | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `wt-edge Py     : built-in runOracleInPlace (cwd=services/slice-qos-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}) | __pycache__=0 | customVerifiers=0`,
  );
  console.log(
    `main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=${telcoDigestGreen.receipts[0].passedCount}) | canonical=telco/svc-100/src/unit.mjs | customVerifiers=0`,
  );
  console.log(
    `Dual 50k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=${catalogBytes}B, ${closeMain.state}/${closeMain.outcome}) + wt-edge=T2(2/2 units, 2/2 oracles, ${closeEdge.state}/${closeEdge.outcome}) | falseTamperCount=${falseTamperCount} | debtIsolated=true`,
  );
  console.log(
    `Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=telco/svc-099/src/unit.mjs | wipPreserved=notes/planetary-telco-noc-wip.txt | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`,
  );
  console.log(
    `Event chains   : main=${mainRunId}(events=${mainEvents.length}, VALID) | wt-edge=${edgeRunId}(events=${edgeEvents.length}, VALID) | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested telco/svc-100/src/ (Both Main & wt-edge!) + Curia Strict (0 warnings) + Worktree Cleanup Audit
  // ==========================================================================
  stage(
    4,
    'Compiled CLI From Deep Nested telco/svc-100/src/ (Both Main & wt-edge!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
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
      subdir: join(mainRepo, 'telco/svc-100/src'),
      runId: mainRunId,
      expectedUnits: 4,
      expectedOracles: 4,
      debtId: mainDebtId,
      debtTag: 'MAIN-TELCO-DEBT',
      foreignDebtId: edgeDebtId,
    },
    {
      name: 'wt-edge',
      root: wtEdge,
      subdir: join(wtEdge, 'telco/svc-100/src'),
      runId: edgeRunId,
      expectedUnits: 2,
      expectedOracles: 2,
      debtId: edgeDebtId,
      debtTag: 'EDGE-ROUTER-DEBT',
      foreignDebtId: mainDebtId,
    },
  ];

  const cliCheckTimings = [];
  const curiaSummaries = [];

  for (const wt of deepWorktrees) {
    assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);

    // 4a. Compiled CLI `berrycode check` from deep nested telco/svc-100/src/ forbidding node:sqlite!
    const tCheck = performance.now();
    const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook]);
    const checkMs = performance.now() - tCheck;
    cliCheckTimings.push(`${wt.name}=${checkMs.toFixed(1)}ms`);
    assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

    // 4b. Compiled CLI `berrycode status` from deep nested telco/svc-100/src/
    const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
    assert.equal(cliStatus.status, 0, `${wt.name} deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    // 4c. Compiled CLI `berrycode debt` from deep nested telco/svc-100/src/ (strict per-worktree isolation!)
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

    // 4d. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested telco/svc-100/src/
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

  // 4f. Worktree Cleanup & Purity Audit across BOTH 50k packed worktrees!
  for (const [name, rootDir] of [
    ['main-repo', mainRepo],
    ['wt-edge', wtEdge],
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

  // Clean worktree removal & prune at 50,000-file packed scale
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtEdge]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);

  console.log(`Deep CLI check : cwd=telco/svc-100/src (main & wt-edge) | exit=0 | zero node:sqlite | ${cliCheckTimings.join(', ')} | PASS`);
  console.log(`Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-edge=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)`);
  console.log(`Deep CLI export: main=4/4 units & oracles (VALID) | wt-edge=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents`);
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
    `Summary        : PASS in ${elapsedSec}s | 100 svcs/50000 files/5000000 layer-pairs/git fast-import+gc packed/2 worktrees | scanIndexClean=${cpMainMedianMs.toFixed(1)}ms(wt=${cpWtMedianMs.toFixed(1)}ms) | O(dirty)=${medianDirtyMs.toFixed(1)}ms(wt=${wtDirtyMs.toFixed(1)}ms) | atomicRollback=${rollbackMs.toFixed(1)}ms | 50k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms(wt=${archWtFullMs.toFixed(1)}ms) | crash=${crashMs.toFixed(1)}ms | 0 false tamper | 0 custom verifiers | zero repo pollution | proves=50k-file telco monorepo holds at scale`,
  );
} finally {
  for (const h of hosts) {
    try {
      h.disposeAsRemoval();
    } catch {
      /* ignore */
    }
  }
  if (sandbox && !worktreeRemoved && existsSync(sandbox.wtEdge)) {
    try {
      gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtEdge]);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
