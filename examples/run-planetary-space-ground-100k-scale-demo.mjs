#!/usr/bin/env node
/**
 * Large-Project Demo #66:
 * 100,000-File 200-Service Planetary Space-Ground Network Monorepo
 * (20,000,000 Layer-File Pairs + Real `git fast-import` Seeding + Real `git gc --quiet` Packed Objects +
 * Real `git multi-pack-index write` + Real `git commit-graph write --reachable` +
 * Real Linked `git worktree` (`wt-ground`) at 100,000-File Scale Sharing ONE External `state.db` +
 * Dual-Worktree Polyglot Execution: Main T3 `node --test` V8 100% + `wt-ground` T2 Go `go test -json` +
 * Python `unittest` + 100k Non-Destructive Crash Recovery + Deep Nested CLI + Curia Strict).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + linked worktree + external
 * `$DSH_HOME`, 100% cleaned in `finally`.
 *
 * Run with: node examples/run-planetary-space-ground-100k-scale-demo.mjs
 */
import assert from 'node:assert/strict';
import { machineBudget, perfBudget } from './perf-budget.mjs';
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
import { delimiter, dirname, join, relative, resolve } from 'node:path';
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

const SERVICE_COUNT = 200;
const FILES_PER_SERVICE = 500; // 200 x 500 = 100,000 real tracked planetary space-ground network files!
const TOTAL_SPACE_FILES = SERVICE_COUNT * FILES_PER_SERVICE;
const LAYER_FILE_PAIRS = TOTAL_SPACE_FILES * SERVICE_COUNT; // 20,000,000 layer-file pairs!
const DIRTY_TSC_SERVICES = ['svc-001', 'svc-100', 'svc-200'];
const REUSE_CATALOG_MAX_BYTES = 1200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;
const SCAN_INDEX_CLEAN_MAX_MS = 300;
const DIRTY_MEDIAN_MAX_MS = perfBudget(5000); // real git cat-file/status work: base 5000ms, host-scaled
const GIT_SYNC_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const ENGINES_LS_TREE_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // execHardenedGit default maxBuffer (git-workspace.ts)

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_PLANETARY_SPACE_GROUND_NETWORK_SECRET = ['sk', 'proj', 'PlanetarySpaceGroundNetworkUplinkKey10063184725'].join('-');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo66=${tag}-${++importSeq}-${Date.now()}`);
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

// maxBuffer watch at 100,000-file / 20,000,000-pair scale: track the largest git stdout we capture.
let peakGitStdoutBytes = 0;
const watchGitStdout = (stdout) => {
  peakGitStdoutBytes = Math.max(peakGitStdoutBytes, Buffer.byteLength(stdout, 'utf8'));
};

function gitSync(cwd, args, extraEnv = {}, timeout = 240_000) {
  const stdout = execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_SYNC_MAX_BUFFER_BYTES,
    timeout,
  });
  watchGitStdout(stdout);
  return stdout.trim();
}

async function gitAsync(cwd, args, extraEnv = {}, timeout = 120_000) {
  const { stdout } = await execFileAsync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    maxBuffer: GIT_SYNC_MAX_BUFFER_BYTES,
    timeout,
  });
  watchGitStdout(stdout);
  return stdout.trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// W87-04 structural memoization probe: a temporary PATH shim (created OUTSIDE the repo, removed
// in a finally) logs every real `git` invocation. A cold verify may spawn config/cache-health
// commands; warm verify on an unchanged control plane must spawn ZERO of the memoized commands.
const MEMOIZED_GIT_SUBCOMMANDS = new Set(['config', 'show-index', 'verify-pack', 'multi-pack-index', 'commit-graph']);
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function createGitSpawnShim() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-git-spawn-shim-')));
  try {
    const logPath = join(dir, 'spawn.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    assert.match(realGit, /^\//, `Expected absolute git binary path for spawn shim, got: ${realGit}`);
    writeFileSync(logPath, '');
    writeFileSync(
      join(dir, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(logPath)}\nexec ${shellQuote(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    return { dir, logPath };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function readGitSpawnLog(logPath) {
  let text;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  const invocations = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const argv = line.trim().split(/\s+/);
    let i = 0;
    while (i < argv.length) {
      const token = argv[i];
      if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'].includes(token)) {
        i += 2;
        continue;
      }
      if (token.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    invocations.push({ argv, subcommand: argv[i] ?? '' });
  }
  return invocations;
}

const describeGitSpawns = (spawns) => spawns.map((s) => `git ${s.argv.join(' ')}`).join(' | ');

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
// 200-Service Planetary Space-Ground Network Monorepo Templates
// ============================================================================

const SPACE_SERVICES = Array.from({ length: SERVICE_COUNT }, (_, idx) => `svc-${String(idx + 1).padStart(3, '0')}`);

function buildArchManifestYaml() {
  const lines = [
    '# 200-Layer Planetary Space-Ground Network Monorepo Architecture Manifest (20,000,000 Layer-File Pairs)',
    'layers:',
  ];
  for (let i = 0; i < SPACE_SERVICES.length; i += 1) {
    const svc = SPACE_SERVICES[i];
    const forbidden = SPACE_SERVICES.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${svc}`);
    lines.push(`    globs: ["space/${svc}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push('  computeSpaceGroundLinkDigest: space/svc-200/src/unit.mjs');
  lines.push('public_api:');
  lines.push('  space/svc-200/src/unit.mjs: [computeSpaceGroundLinkDigest]');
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

function makeSpaceIndexTs(svcNum, svcName, extraComment = '') {
  const id = String(svcNum).padStart(3, '0');
  return [
    extraComment ? `// ${extraComment}` : `// Entry point for @planetary-space-ground-network/${svcName}`,
    'export interface SpaceLinkSlice {',
    '  readonly groundStationId: number;',
    '  readonly serviceCode: string;',
    '  readonly downlinkCapacityMbps: number;',
    '}',
    '',
    `export type Svc${id}SpaceLinkSlice = SpaceLinkSlice;`,
    '',
    `export const SVC_${id}_SPACE_TIER = ${svcNum};`,
    '',
    `export function createSvc${id}SpaceLinkSlice(downlinkCapacityMbps: number): Svc${id}SpaceLinkSlice {`,
    `  return { groundStationId: ${svcNum}, serviceCode: '${svcName}', downlinkCapacityMbps };`,
    '}',
    '',
    `export function estimateSvc${id}DownlinkMbps(slice: Svc${id}SpaceLinkSlice, peakMultiplier: number): number {`,
    '  return slice.downlinkCapacityMbps * peakMultiplier + slice.groundStationId;',
    '}',
    '',
  ].join('\n');
}

function makeSvc200BrokenIndexTs() {
  return [
    '// Deliberate TS2322 type regression in space/svc-200/src/index.ts (#200 alphabetically)',
    'export interface SpaceLinkSlice {',
    '  readonly groundStationId: number;',
    '  readonly serviceCode: string;',
    '  readonly downlinkCapacityMbps: number;',
    '}',
    '',
    'export type Svc200SpaceLinkSlice = SpaceLinkSlice;',
    '',
    'export const SVC_200_SPACE_TIER = 200;',
    '',
    'export function createSvc200SpaceLinkSlice(downlinkCapacityMbps: number): Svc200SpaceLinkSlice {',
    "  const invalidStation: number = 'planetary-space-ground-network-200-type-mismatch';",
    "  return { groundStationId: invalidStation, serviceCode: 'svc-200', downlinkCapacityMbps };",
    '}',
    '',
    'export function estimateSvc200DownlinkMbps(slice: Svc200SpaceLinkSlice, peakMultiplier: number): number {',
    '  return slice.downlinkCapacityMbps * peakMultiplier + slice.groundStationId;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 200) {
    return [
      'export function computeSpaceGroundLinkDigest(spaceRegion, activeBeams = 200) {',
      '  return `stub:${activeBeams}:${String(spaceRegion)}`;',
      '}',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 100 || svcNum === 199) {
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
  if (svcNum === 200) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeSpaceGroundLinkDigest } from '../src/unit.mjs';",
      '',
      "test('computeSpaceGroundLinkDigest aggregates svc-199 score and validates space-ground link bounds', () => {",
      "  assert.equal(computeSpaceGroundLinkDigest('leo-polar-ground'), 'ground-200:LEO-POLAR-GROUND:41790');",
      "  assert.equal(computeSpaceGroundLinkDigest('mars-relay-ground', 10), 'ground-200:MARS-RELAY-GROUND:3980');",
      "  assert.throws(() => computeSpaceGroundLinkDigest('   ', 10), RangeError);",
      "  assert.throws(() => computeSpaceGroundLinkDigest('leo-polar-ground', 0), RangeError);",
      "  assert.throws(() => computeSpaceGroundLinkDigest('leo-polar-ground', Number.NaN), TypeError);",
      '});',
      '',
    ].join('\n');
  }
  if (svcNum === 1 || svcNum === 100 || svcNum === 199) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { computeSvc${id}Score } from '../src/unit.mjs';`,
      '',
      `test('computeSvc${id}Score computes verified Planetary Space-Ground Network ${id} link score', () => {`,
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
    `test('computeSvc${id}Score executes planetary space-ground network ${id} formula', () => {`,
    `  assert.equal(computeSvc${id}Score(10), ${10 + svcNum});`,
    '});',
    '',
  ].join('\n');
}

function makeSpaceUnitImpl(svcNum) {
  const id = String(svcNum).padStart(3, '0');
  if (svcNum === 200) {
    return [
      "import { computeSvc199Score } from '../../svc-199/src/unit.mjs';",
      '',
      'export function computeSpaceGroundLinkDigest(spaceRegion, activeBeams = 200) {',
      '  const normalized = String(spaceRegion).trim().toUpperCase();',
      '  if (!normalized || activeBeams <= 0) {',
      "    throw new RangeError('spaceRegion and positive activeBeams are required');",
      '  }',
      '  const upstream = computeSvc199Score(activeBeams);',
      '  return `ground-200:${normalized}:${upstream}`;',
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

// --- Real Go Ground-Link Router (`go test -json ./...` in wt-ground T2) ---
const GO_GROUND_LINK_ROUTER_STUB = [
  'package groundlink',
  '',
  'type GroundLink struct {',
  '\tStationID     string',
  '\tLatencyMicros int',
  '\tHopCount      int',
  '}',
  '',
  'func ComputeLinkMetric(latencyMicros, hopCount int) int {',
  '\treturn -1',
  '}',
  '',
  'func SelectBestGroundStation(maxLatencyMicros int, links []GroundLink) (string, bool) {',
  '\treturn "", false',
  '}',
  '',
].join('\n');

const GO_GROUND_LINK_ROUTER_IMPL = [
  'package groundlink',
  '',
  'type GroundLink struct {',
  '\tStationID     string',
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
  'func SelectBestGroundStation(maxLatencyMicros int, links []GroundLink) (string, bool) {',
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
  '\t\t\t(lk.LatencyMicros == bestLatency && lk.HopCount == bestHops && lk.StationID < bestID) {',
  '\t\t\tbestID = lk.StationID',
  '\t\t\tbestLatency = lk.LatencyMicros',
  '\t\t\tbestHops = lk.HopCount',
  '\t\t\tfound = true',
  '\t\t}',
  '\t}',
  '\treturn bestID, found',
  '}',
  '',
].join('\n');

const GO_GROUND_LINK_ROUTER_TEST = [
  'package groundlink',
  '',
  'import "testing"',
  '',
  'func TestComputeLinkMetric(t *testing.T) {',
  '\tif got := ComputeLinkMetric(420, 3); got != 4950 {',
  '\t\tt.Fatalf("expected 4950, got %d", got)',
  '\t}',
  '}',
  '',
  'func TestSelectBestGroundStationDeterministicTieBreak(t *testing.T) {',
  '\tlinks := []GroundLink{',
  '\t\t{StationID: "station-leo-02", LatencyMicros: 1800, HopCount: 2},',
  '\t\t{StationID: "station-meo-01", LatencyMicros: 1800, HopCount: 2},',
  '\t\t{StationID: "station-geo-03", LatencyMicros: 2400, HopCount: 1},',
  '\t}',
  '\tid, ok := SelectBestGroundStation(2000, links)',
  '\tif !ok || id != "station-leo-02" {',
  '\t\tt.Fatalf("expected station-leo-02, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
  'func TestSelectBestGroundStationRejectsAboveSla(t *testing.T) {',
  '\tlinks := []GroundLink{{StationID: "station-deepspace", LatencyMicros: 9500, HopCount: 4}}',
  '\tif id, ok := SelectBestGroundStation(5000, links); ok || id != "" {',
  '\t\tt.Fatalf("expected SLA rejection, got (%q, %v)", id, ok)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Real Python Link-Budget QoS & Admission Policy (`python3 -m unittest` in wt-ground T2) ---
const PY_LINK_BUDGET_QOS_STUB = [
  'def evaluate_link_admission(beam_id: str, stale_beams: set[str], fade_margin_pct: float = 0.05, max_fade_pct: float = 0.20) -> str:',
  '    return "UNKNOWN"',
  '',
  'def is_valid_beam_key(token: str) -> bool:',
  '    return False',
  '',
].join('\n');

const PY_LINK_BUDGET_QOS_IMPL = [
  'def evaluate_link_admission(beam_id: str, stale_beams: set[str], fade_margin_pct: float = 0.05, max_fade_pct: float = 0.20) -> str:',
  '    cleaned = beam_id.strip().upper()',
  '    if not cleaned:',
  '        raise ValueError("beam_id must be non-empty")',
  '    if cleaned in {s.upper() for s in stale_beams}:',
  '        return "STALE_SHED"',
  '    if fade_margin_pct < 0.0 or fade_margin_pct > max_fade_pct:',
  '        return "REJECT_SLA"',
  '    return "ADMITTED"',
  '',
  '',
  'def is_valid_beam_key(token: str) -> bool:',
  '    if not token.startswith("BEAM_") or len(token) < 6 or len(token) > 36:',
  '        return False',
  '    body = token[5:]',
  '    return all(ch.isalnum() or ch in {"_", "-"} for ch in body)',
  '',
].join('\n');

const PY_LINK_BUDGET_QOS_TEST = [
  'import unittest',
  'from link_budget_policy import evaluate_link_admission, is_valid_beam_key',
  '',
  '',
  'class TestLinkBudgetQosPolicy(unittest.TestCase):',
  '    def test_stale_beam_shed(self):',
  '        self.assertEqual(evaluate_link_admission("BEAM-01", {"BEAM-01"}), "STALE_SHED")',
  '',
  '    def test_fade_sla_and_admitted_states(self):',
  '        self.assertEqual(evaluate_link_admission("DOWNLINK-02", set(), fade_margin_pct=0.45, max_fade_pct=0.20), "REJECT_SLA")',
  '        self.assertEqual(evaluate_link_admission("DOWNLINK-02", {"BEAM-01"}, fade_margin_pct=0.08), "ADMITTED")',
  '',
  '    def test_beam_key_and_empty_beam_validation(self):',
  '        self.assertTrue(is_valid_beam_key("BEAM_space_svc-200"))',
  '        self.assertFalse(is_valid_beam_key("legacy-beam"))',
  '        with self.assertRaises(ValueError):',
  '            evaluate_link_admission("   ", set())',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// ULTRA-FAST `git fast-import` 100,000-File Seeding + `git checkout -f HEAD` +
// `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable` +
// Linked Worktree (`wt-ground`)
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

  // Mark :1 = shared tsconfig.json blob reused across all 200 services!
  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  const commitMsg = 'feat(space-ground): seed 100,000-file 200-service planetary space-ground network monorepo';
  const commitMsgBytes = Buffer.byteLength(commitMsg, 'utf8');
  await pushStr(
    [
      'commit refs/heads/main',
      'mark :2',
      'author Planetary Space-Ground Network Release <release@planetary-space-ground-network.local> 1767225600 +0000',
      'committer Planetary Space-Ground Network Release <release@planetary-space-ground-network.local> 1767225600 +0000',
      `data ${commitMsgBytes}`,
      commitMsg,
      '',
    ].join('\n'),
  );

  for (const [relPath, content] of rootEntries) {
    await pushInlineFile(relPath, content);
  }

  for (let s = 0; s < SPACE_SERVICES.length; s += 1) {
    const svcNum = s + 1;
    const id = String(svcNum).padStart(3, '0');
    const svc = SPACE_SERVICES[s];

    await pushInlineFile(
      `space/${svc}/package.json`,
      `${JSON.stringify({ name: `@planetary-space-ground-network/${svc}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
    );
    await pushStr(`M 100644 :1 space/${svc}/tsconfig.json\n`);
    await pushInlineFile(`space/${svc}/src/index.ts`, makeSpaceIndexTs(svcNum, svc));
    await pushInlineFile(`space/${svc}/src/unit.mjs`, makeDefaultUnitMjs(svcNum));
    await pushInlineFile(`space/${svc}/tests/unit.test.mjs`, makeDefaultUnitTestMjs(svcNum));

    const handlerCount = FILES_PER_SERVICE - 5; // 495 per service -> 500 exact files per service!
    for (let h = 1; h <= handlerCount; h += 1) {
      const hStr = String(h).padStart(3, '0');
      const opCode = svcNum * 1000 + h;
      const handlerContent = `import type { SpaceLinkSlice } from '../index.js';\nexport const SPACE_SVC_${id}_HANDLER_${hStr}_ID = ${opCode};\nexport function handleSpaceLink${id}_${hStr}(slice: SpaceLinkSlice, multiplier: number): number { return slice.groundStationId + multiplier + ${opCode}; }\n`;
      await pushInlineFile(`space/${svc}/src/handlers/handler-${hStr}.ts`, handlerContent);
    }
  }

  await pushStr('\ndone\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

async function createPlanetarySpaceGround100kSandbox() {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-planetary-space-ground-100k-demo-')));
  try {
    const mainRepo = join(root, 'main-repo');
    const wtGround = join(root, 'wt-ground');
    const dshHome = join(root, 'dsh-home');

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    const rootEntries = [
      ['.gitignore', ['node_modules/', 'dist/', 'space/*/dist/', '__pycache__/', '*.pyc', '.env.local', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          {
            name: 'planetary-space-ground-network-100k-monorepo',
            private: true,
            type: 'module',
            workspaces: ['space/*'],
          },
          null,
          2,
        )}\n`,
      ],
      [
        'README.md',
        '# Planetary Space-Ground Network Monorepo (100,000 Files / 200 Services / 20,000,000 Layer-File Pairs / Real `git fast-import` + `git gc` + `multi-pack-index` + `commit-graph` / Linked `git worktree`)\n\n200 Planetary Space-Ground Network services (`space/svc-001` .. `space/svc-200`) x 500 tracked files = 100,000 real tracked files, 200 separate `tsconfig.json`s (no root `tsconfig.json`), 200-layer `.berrycode/arch-manifest.yaml` (20,000,000 layer-file pairs), seeded via single-stream `git fast-import` + `git checkout -f HEAD` + `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable`, linked `git worktree` (`wt-ground`), plus Go ground-link router and Python link-budget QoS policy services.\n',
      ],
      [
        'docs/PLANETARY_SPACE_GROUND_NETWORK_ARCH.md',
        [
          '# Planetary Space-Ground Network Architecture Standard',
          '',
          'Type: standard',
          'Status: current',
          'Updated: 2026-12-04',
          'Version: 16.0.0',
          '',
          'Strict 200-layer unidirectional Planetary Space-Ground Network DAG (`space/svc-001` through `space/svc-200`) verified across 100,000 packed tracked files (20,000,000 layer-file pairs) with `multi-pack-index` + `commit-graph` acceleration, linked `wt-ground` worktree sharing one external `state.db`, TypeScript space-ground link digest (`space/svc-200/src/unit.mjs` with 100% V8 diff coverage), Go ground-link router, and Python link-budget QoS admission policy engine.',
          '',
        ].join('\n'),
      ],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml()],
      [
        '.berrycode/specs/planetary-space-ground-network-200layer-contract.md',
        [
          '# Planetary Space-Ground Network 200-Layer Contract',
          '',
          '- Lower space-ground services (`svc-001..svc-199`) must never import from higher services (single-line or multi-line).',
          '- `computeSpaceGroundLinkDigest` is canonically owned by `space/svc-200/src/unit.mjs`.',
          '- Every space-ground service maintains an independent `tsconfig.json` without a root `tsconfig.json`.',
          '- Packed object storage (`git fast-import` + `git gc --quiet` + `git multi-pack-index write` + `git commit-graph write --reachable`) and linked worktrees (`wt-ground`) share a single external `state.db`.',
          '',
        ].join('\n'),
      ],
      // Go Ground-Link Router (`go test -json ./...` in wt-ground T2)
      ['services/ground-link-router-go/go.mod', 'module example.com/spaceground/groundlinkrouter\n\ngo 1.21\n'],
      ['services/ground-link-router-go/groundlink/groundlink.go', GO_GROUND_LINK_ROUTER_STUB],
      ['services/ground-link-router-go/groundlink/groundlink_test.go', GO_GROUND_LINK_ROUTER_TEST],
      // Python Link-Budget QoS Policy (`python3 -m unittest` in wt-ground T2)
      ['services/link-budget-qos-py/pyproject.toml', '[project]\nname = "spaceground-link-budget-qos-policy"\nversion = "0.1.0"\n'],
      ['services/link-budget-qos-py/link_budget_policy.py', PY_LINK_BUDGET_QOS_STUB],
      ['services/link-budget-qos-py/tests/test_link_budget_policy.py', PY_LINK_BUDGET_QOS_TEST],
    ];

    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', 'Planetary Space-Ground Network Release']);
    gitSync(mainRepo, ['config', 'user.email', 'release@planetary-space-ground-network.local']);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);

    // CRITICAL SPEED TECHNIQUE: Stream ALL 100,012 real tracked files via a single `git fast-import`!
    const tFastImport0 = performance.now();
    await seedViaGitFastImport(mainRepo, rootEntries, makeServiceTsconfig());
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    // Materialize all 100,012 files into working tree + index via `git checkout -f HEAD`
    // (checkout.workers=0 = parallel checkout across all cores for 100k-file materialization!)
    const tCheckout0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'checkout', '-f', '-q', 'HEAD'], {}, 180_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    // Pack ALL 100,000+ objects AND refs via REAL `git gc --quiet`!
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

    // Create REAL linked git worktree (`wt-ground`) from the 100,000-file packed object store
    // + one-time `git update-index --refresh` (after racy-git 1s window) so BOTH stat caches are warm!
    const tWt0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'worktree', 'add', '-q', '-b', 'ground/canary', wtGround], {}, 180_000);
    await new Promise((r) => setTimeout(r, 1050));
    await Promise.all([
      gitAsync(mainRepo, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
      gitAsync(wtGround, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
    ]);
    const wtMs = Math.round(performance.now() - tWt0);

    // Wire gitignored node_modules/.bin/tsc symlink in BOTH worktrees
    for (const checkout of [mainRepo, wtGround]) {
      const binDir = join(checkout, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(TSC_BIN, join(binDir, 'tsc'));
    }

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      mainRepo,
      wtGround,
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
// Main Live Execution (100,000-File 200-Service Planetary Space-Ground Network Monorepo)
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
  sandbox = await createPlanetarySpaceGround100kSandbox();
  const { mainRepo, wtGround, dshHome, seedMs, fastImportMs, checkoutMs, gitGcMs, midxMs, commitGraphMs, wtMs } = sandbox;

  console.log(
    'Large-Project Demo #66: 100,000-File 200-Service Planetary Space-Ground Network Monorepo (20,000,000 Layer-File Pairs + Real git fast-import + git gc + multi-pack-index + commit-graph + Linked git worktree wt-ground)',
  );
  console.log(`Temp Main repo : ${mainRepo}`);
  console.log(`Temp Worktree  : ${wtGround}`);
  console.log(`External DSH   : ${dshHome}`);

  // ==========================================================================
  // Stage 1 — 100,000-File `git gc` + midx + commit-graph Packed Repo + Linked Worktree `wt-ground` Scale Benchmark
  // ==========================================================================
  stage(1, '100,000-File git gc + midx + commit-graph Packed Repo + Linked Worktree wt-ground Scale Benchmark');

  const trackedSpaceFiles = gitSync(mainRepo, ['ls-files', 'space']).split('\n').filter(Boolean);
  assert.equal(
    trackedSpaceFiles.length,
    TOTAL_SPACE_FILES,
    `Expected 100,000 tracked space files, got ${trackedSpaceFiles.length}`,
  );
  const trackedTotal = gitSync(mainRepo, ['ls-files']).split('\n').filter(Boolean).length;
  assert.equal(existsSync(join(mainRepo, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
  const svcTsconfigs = SPACE_SERVICES.filter((s) => existsSync(join(mainRepo, `space/${s}/tsconfig.json`)));
  assert.equal(svcTsconfigs.length, SERVICE_COUNT, `Expected 200 separate tsconfig.json files, got ${svcTsconfigs.length}`);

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

  // maxBuffer watch: `git ls-tree -r -z HEAD` feeds engines loadHeadSpecials()/resolveHeadGitlinks()
  // through execHardenedGit's 16MB default maxBuffer — at 100,012 tracked files (~9.4MB feed) it MUST stay under budget.
  const lsTreeHeadRaw = execFileSync('git', ['ls-tree', '-r', '-z', 'HEAD'], {
    cwd: mainRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_SYNC_MAX_BUFFER_BYTES,
    timeout: 120_000,
  });
  const lsTreeHeadBytes = Buffer.byteLength(lsTreeHeadRaw, 'utf8');
  if (lsTreeHeadBytes >= ENGINES_LS_TREE_MAX_BUFFER_BYTES) {
    exposedBugs.push(
      `[ENOBUFS] packages/engines/src/git-workspace.ts:86 execHardenedGit() default maxBuffer=16MB would overflow: git ls-tree -r -z HEAD emits ${lsTreeHeadBytes}B at ${trackedTotal} tracked files (loadHeadSpecials/resolveHeadGitlinks/tscRepoDigest fast-path).`,
    );
  }
  assert.ok(
    lsTreeHeadBytes < ENGINES_LS_TREE_MAX_BUFFER_BYTES,
    `git ls-tree -r -z HEAD output ${lsTreeHeadBytes}B exceeds engines execHardenedGit 16MB maxBuffer at 100,000 files`,
  );

  // Verify inspectGitHead resolves packed-refs and identical commonDir across main-repo & wt-ground!
  const headShaMain = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const headShaWt = gitSync(wtGround, ['rev-parse', 'HEAD']);
  assert.equal(headShaMain, headShaWt);
  const hiMain = inspectGitHead(mainRepo);
  const hiWt = inspectGitHead(wtGround);
  assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
  assert.equal(hiWt.ok, true, `inspectGitHead(wtGround) failed: ${hiWt.ok ? '' : hiWt.detail}`);
  assert.equal(hiMain.headOid, headShaMain, `inspectGitHead(mainRepo) headOid mismatch: ${hiMain.headOid} vs ${headShaMain}`);
  assert.equal(hiWt.headOid, headShaWt, `inspectGitHead(wtGround) headOid mismatch: ${hiWt.headOid} vs ${headShaWt}`);
  assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiWt.commonDir), 'main-repo and wt-ground must share identical commonDir');

  // midx + commit-graph must be visible from the linked worktree via shared commonDir!
  assert.equal(existsSync(join(hiWt.commonDir, 'objects', 'pack', 'multi-pack-index')), true, 'midx must be visible from wt-ground commonDir');
  assert.equal(existsSync(join(hiWt.commonDir, 'objects', 'info', 'commit-graph')), true, 'commit-graph must be visible from wt-ground commonDir');

  // Verify linked worktree + shared external state.db via --git-common-dir
  assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
  assert.equal(lstatSync(join(wtGround, '.git')).isFile(), true);
  const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => realpathSync(l.slice('worktree '.length).trim()));
  assert.equal(wtList.length, 2, `Expected 2 active worktrees, got ${wtList.length}`);
  assert.ok(wtList.includes(mainRepo) && wtList.includes(wtGround));

  const [revMain, revGround] = await Promise.all([
    execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
    execHardenedGit(wtGround, ['rev-parse', '--git-common-dir']),
  ]);
  assert.equal(revMain.exitCode, 0);
  assert.equal(revGround.exitCode, 0);
  const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
  const dbGround = resolveExternalDbPath(resolve(wtGround, revGround.stdout.trim()), dshHome);
  assert.equal(dbMain.dbPath, dbGround.dbPath, 'main-repo and wt-ground MUST resolve identical external state.db');
  assert.equal(dbMain.repoHash, dbGround.repoHash);
  const sharedDbPath = dbMain.dbPath;
  assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared state.db under DSH_HOME, got ${sharedDbPath}`);

  // 1a. Pure-Node scanIndexClean inside verifyGitControlPlane on 100,000 tracked files (< 300ms, 0 ENOBUFS!)
  //     + W87-04 memoization is proven STRUCTURALLY, not by racing two wall-clock samples: with a
  //     temporary PATH shim logging every git invocation, one cold verify plus N warm verify calls
  //     must show ZERO warm `git config`/`show-index`/`verify-pack`/`multi-pack-index`/`commit-graph`
  //     spawns on BOTH checkouts. Latency is reported (and guarded only by an absolute machine budget).
  const cpMainSamples = [];
  const cpWtSamples = [];
  const cpMainDigests = new Set();
  const cpWtDigests = new Set();
  const gitSpawnShim = createGitSpawnShim();
  let cpMainColdGitSpawns = [];
  let cpMainWarmGitSpawns = [];
  let cpWtColdGitSpawns = [];
  let cpWtWarmGitSpawns = [];
  try {
    const measureControlPlane = async (repoRoot, label, samples, digests) => {
      const originalPath = process.env.PATH ?? '';
      process.env.PATH = `${gitSpawnShim.dir}${delimiter}${originalPath}`;
      try {
        writeFileSync(gitSpawnShim.logPath, '');
        const tCold = performance.now();
        const cold = await verifyGitControlPlane(repoRoot);
        samples.push(performance.now() - tCold);
        assert.equal(cold.ok, true, `verifyGitControlPlane failed on ${label}: ${cold.detail}`);
        assert.match(cold.digest, /^[0-9a-f]{64}$/);
        digests.add(cold.digest);
        const coldSpawns = readGitSpawnLog(gitSpawnShim.logPath);

        writeFileSync(gitSpawnShim.logPath, '');
        for (let i = 1; i < 5; i += 1) {
          const tWarm = performance.now();
          const warm = await verifyGitControlPlane(repoRoot);
          samples.push(performance.now() - tWarm);
          assert.equal(warm.ok, true, `verifyGitControlPlane failed on ${label}: ${warm.detail}`);
          assert.match(warm.digest, /^[0-9a-f]{64}$/);
          digests.add(warm.digest);
        }
        return { coldSpawns, warmSpawns: readGitSpawnLog(gitSpawnShim.logPath) };
      } finally {
        process.env.PATH = originalPath;
      }
    };

    ({ coldSpawns: cpMainColdGitSpawns, warmSpawns: cpMainWarmGitSpawns } = await measureControlPlane(
      mainRepo,
      'main-repo (100k)',
      cpMainSamples,
      cpMainDigests,
    ));
    ({ coldSpawns: cpWtColdGitSpawns, warmSpawns: cpWtWarmGitSpawns } = await measureControlPlane(
      wtGround,
      'wt-ground (100k)',
      cpWtSamples,
      cpWtDigests,
    ));
  } finally {
    rmSync(gitSpawnShim.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  assert.equal(cpMainDigests.size, 1, 'verifyGitControlPlane digest must stay stable across an unchanged main-repo control plane');
  assert.equal(cpWtDigests.size, 1, 'verifyGitControlPlane digest must stay stable across an unchanged wt-ground control plane');
  const cpMainFirstMs = cpMainSamples[0];
  const cpMainMedianMs = median(cpMainSamples);
  const cpMainWarmMs = median(cpMainSamples.slice(1));
  const cpWtFirstMs = cpWtSamples[0];
  const cpWtMedianMs = median(cpWtSamples);
  const cpWtWarmMs = median(cpWtSamples.slice(1));
  const scanIndexCleanBudgetMs = machineBudget(SCAN_INDEX_CLEAN_MAX_MS);
  assert.ok(
    cpMainMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 100,000 files (main), got median=${cpMainMedianMs.toFixed(1)}ms`,
  );
  assert.ok(
    cpWtMedianMs < scanIndexCleanBudgetMs,
    `Expected pure-Node scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms on 100,000 files (wt-ground), got median=${cpWtMedianMs.toFixed(1)}ms`,
  );
  const memoizedGitSpawns = (spawns) => spawns.filter((s) => MEMOIZED_GIT_SUBCOMMANDS.has(s.subcommand));
  const cpMainColdMemoSpawns = memoizedGitSpawns(cpMainColdGitSpawns);
  const cpMainWarmMemoSpawns = memoizedGitSpawns(cpMainWarmGitSpawns);
  const cpWtColdMemoSpawns = memoizedGitSpawns(cpWtColdGitSpawns);
  const cpWtWarmMemoSpawns = memoizedGitSpawns(cpWtWarmGitSpawns);
  assert.ok(
    cpMainColdMemoSpawns.length > 0,
    'Git spawn shim self-check failed on main-repo: cold verify spawned no memoized git command (shim not on PATH?)',
  );
  assert.ok(
    cpWtColdMemoSpawns.length > 0,
    'Git spawn shim self-check failed on wt-ground: cold verify spawned no memoized git command (shim not on PATH?)',
  );
  assert.equal(
    cpMainWarmMemoSpawns.length,
    0,
    `W87-04 memoization must hold on main-repo: warm verifyGitControlPlane must spawn ZERO git config/show-index/verify-pack/multi-pack-index/commit-graph subprocesses, got ${cpMainWarmMemoSpawns.length}: ${describeGitSpawns(cpMainWarmMemoSpawns)}`,
  );
  assert.equal(
    cpWtWarmMemoSpawns.length,
    0,
    `W87-04 memoization must hold on wt-ground: warm verifyGitControlPlane must spawn ZERO git config/show-index/verify-pack/multi-pack-index/commit-graph subprocesses, got ${cpWtWarmMemoSpawns.length}: ${describeGitSpawns(cpWtWarmMemoSpawns)}`,
  );

  // 1b. Clean initial status on BOTH 100k packed worktrees (midx + commit-graph active)
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean packed main-repo');
  assert.deepEqual(await listDirtyPaths(wtGround), [], 'Expected clean packed wt-ground');

  // 1c. O(dirty) capture + reconcile benchmark across 100,000 real packed tracked files (< 5,000ms median on BOTH!)
  const gitEngine = new GitWorkspaceEngine({ dshHome });
  const benchRel = 'space/svc-001/src/handlers/handler-001.ts';
  const benchOrig = readFileSync(join(mainRepo, benchRel), 'utf8');
  const runDirtyCycle = async (targetRepo, tag) => {
    const t0 = performance.now();
    const snap = await gitEngine.capturePreDispatchSnapshot(targetRepo, ['space/svc-001/tests/unit.test.mjs']);
    writeFileSync(join(targetRepo, benchRel), `${benchOrig}// bench100k:${tag}\n`, 'utf8');
    const rec = await gitEngine.reconcilePostDispatch({
      repoRoot: targetRepo,
      snapshot: snap,
      forbiddenGlobs: [],
      allowedWriteGlobs: ['space/svc-001/src/**'],
      lockedPaths: ['space/svc-001/tests/unit.test.mjs'],
    });
    const ms = performance.now() - t0;
    assert.equal(rec.ok, true, `Expected 100k benchmark cycle ok on ${targetRepo}, got: ${rec.detail}`);
    assert.deepEqual(rec.changedPaths, [benchRel]);
    return ms;
  };

  const coldDirtyMs = await runDirtyCycle(mainRepo, 'cold-warmup');
  const dirtyLatencies = [];
  for (let i = 1; i <= 3; i += 1) {
    dirtyLatencies.push(await runDirtyCycle(mainRepo, `iter-${i}`));
  }
  writeFileSync(join(mainRepo, benchRel), benchOrig, 'utf8');

  const wtDirtyColdMs = await runDirtyCycle(wtGround, 'wt-ground-cold');
  const wtDirtyWarmSamples = [];
  for (let i = 1; i <= 3; i += 1) {
    wtDirtyWarmSamples.push(await runDirtyCycle(wtGround, `wt-ground-warm-${i}`));
  }
  writeFileSync(join(wtGround, benchRel), benchOrig, 'utf8');

  const medianDirtyMs = median(dirtyLatencies);
  const maxDirtyMs = Math.max(...dirtyLatencies);
  const wtDirtyMs = median(wtDirtyWarmSamples);
  assert.ok(medianDirtyMs < DIRTY_MEDIAN_MAX_MS, `Expected O(dirty) median < ${DIRTY_MEDIAN_MAX_MS}ms on 100,000 files (main), got ${medianDirtyMs.toFixed(1)}ms`);
  assert.ok(wtDirtyMs < DIRTY_MEDIAN_MAX_MS, `Expected O(dirty) median < ${DIRTY_MEDIAN_MAX_MS}ms on 100,000 files (wt-ground), got ${wtDirtyMs.toFixed(1)}ms`);
  if (medianDirtyMs > machineBudget(3000) || wtDirtyMs > machineBudget(3000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/git-workspace.ts:397,414 O(dirty) capture+reconcile exceeded ${machineBudget(3000)}ms on ${trackedTotal} packed files with midx+commit-graph (mainMedian=${medianDirtyMs.toFixed(1)}ms, cold=${coldDirtyMs.toFixed(1)}ms; wtGroundMedian=${wtDirtyMs.toFixed(1)}ms, cold=${wtDirtyColdMs.toFixed(1)}ms).`,
    );
  }

  // 1d. Atomic `git cat-file` firewall rollback verification at 100,000 packed files
  const snapBlocked = await gitEngine.capturePreDispatchSnapshot(mainRepo, ['space/svc-200/tests/unit.test.mjs']);
  const strayRel = 'space/svc-200/src/handlers/handler-495.ts';
  const strayOrig = readFileSync(join(mainRepo, strayRel), 'utf8');
  const strayHeadBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${strayRel}`], {
    cwd: mainRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(strayOrig, strayHeadBlob, 'Expected clean tracked file to match git cat-file blob HEAD');

  writeFileSync(join(mainRepo, strayRel), `${strayOrig}// unauthorized-tamper-100k\n`, 'utf8');
  const tRb0 = performance.now();
  const recBlocked = await gitEngine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapBlocked,
    forbiddenGlobs: [],
    allowedWriteGlobs: ['space/svc-001/src/**'],
    lockedPaths: ['space/svc-200/tests/unit.test.mjs'],
  });
  const rollbackMs = performance.now() - tRb0;
  assert.equal(recBlocked.ok, false, 'Expected out-of-scope tamper to space/svc-200 to be blocked');
  assert.equal(recBlocked.violationCode, 'FIREWALL_BLOCKED');
  assert.ok(recBlocked.rolledBackPaths.includes(strayRel));
  assert.equal(readFileSync(join(mainRepo, strayRel), 'utf8'), strayHeadBlob, 'Atomic git cat-file rollback must restore file byte-exact');
  const strayDirLeftovers = readdirSync(dirname(join(mainRepo, strayRel))).filter((f) => f.startsWith('.berry-rb-'));
  assert.deepEqual(strayDirLeftovers, [], `Expected 0 leftover .berry-rb-* temp files, found: ${strayDirLeftovers.join(', ')}`);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected main-repo clean immediately after atomic git cat-file rollback');

  if (peakGitStdoutBytes >= GIT_SYNC_MAX_BUFFER_BYTES) {
    exposedBugs.push(`[ENOBUFS] demo git capture peak stdout ${peakGitStdoutBytes}B reached the ${GIT_SYNC_MAX_BUFFER_BYTES}B maxBuffer cap at ${trackedTotal} tracked files.`);
  }
  assert.ok(peakGitStdoutBytes < GIT_SYNC_MAX_BUFFER_BYTES, `Demo git stdout peak ${peakGitStdoutBytes}B must stay under ${GIT_SYNC_MAX_BUFFER_BYTES}B maxBuffer`);

  console.log(
    `Scale verified : 200 services x 500 = ${trackedSpaceFiles.length} space files (${trackedTotal} tracked) | git fast-import=${(fastImportMs).toFixed(1)}ms, checkout=${(checkoutMs).toFixed(1)}ms, gc=${(gitGcMs).toFixed(1)}ms, midx=${(midxMs).toFixed(1)}ms, commitGraph=${(commitGraphMs).toFixed(1)}ms, wt=${(wtMs).toFixed(1)}ms (totalSeed=${(seedMs).toFixed(1)}ms) | packed=${packFiles.length} pack (${Math.round(packBytes / 1024)}KB, packed-refs=${packedRefsExists}) | midx=VERIFIED (${midxBytes}B) commitGraph=VERIFIED (${commitGraphBytes}B) | 2 worktrees (main, wt-ground) | tsconfigs=200 (no root) | layers=200 (${LAYER_FILE_PAIRS} pairs)`,
  );
  console.log(
    `maxBuffer watch: peakGitStdout=${Math.round(peakGitStdoutBytes / 1024)}KB / 65536KB | lsTreeHead=${Math.round(lsTreeHeadBytes / 1024)}KB / 16384KB | ENOBUFS=0`,
  );
  console.log(
    `Shared state.db: repoHash=${dbMain.repoHash} | dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0`,
  );
  console.log(
    `Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=${cpMainMedianMs.toFixed(1)}ms (first=${cpMainFirstMs.toFixed(1)}ms) wt=${cpWtMedianMs.toFixed(1)}ms (< ${scanIndexCleanBudgetMs}ms) | memoization=HOLD(warmTrackedGitSpawns=main:${cpMainWarmMemoSpawns.length},wt:${cpWtWarmMemoSpawns.length}, coldTrackedGitSpawns=main:${cpMainColdMemoSpawns.length},wt:${cpWtColdMemoSpawns.length}, warmMain=${cpMainWarmMs.toFixed(1)}ms/first=${cpMainFirstMs.toFixed(1)}ms, warmWt=${cpWtWarmMs.toFixed(1)}ms/first=${cpWtFirstMs.toFixed(1)}ms) | ENOBUFS=0`,
  );
  console.log(
    `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms | cold=${coldDirtyMs.toFixed(1)}ms | wt=${wtDirtyMs.toFixed(1)}ms (wtCold=${wtDirtyColdMs.toFixed(1)}ms, < 5000ms on 100,000 packed files) | atomicCatFileRollback=PASS (${rollbackMs.toFixed(1)}ms, leftovers=0)`,
  );

  // ==========================================================================
  // Stage 2 — 200-Package allMode (200/200 tsconfigs!) + 100,000-File tscRepoDigest Cold vs Cached + 20,000,000-Pair arch-fitness (Packed HEAD Fast-Path!)
  // ==========================================================================
  stage(
    2,
    '200-Package allMode (200/200 tsconfigs!) + 100,000-File tscRepoDigest Cold vs Cached + 20,000,000-Pair arch-fitness (Packed HEAD Fast-Path)',
  );

  // 2a. Verify detectNativeAnalyzers(mainRepo, []) and detectNativeAnalyzers(wtGround, []) discover ALL 200/200 tsconfigs!
  const tAllMode = performance.now();
  const allModeTscSpecs = detectNativeAnalyzers(mainRepo, []).filter((s) => s.name === 'tsc');
  const allModeMs = performance.now() - tAllMode;
  assert.equal(
    allModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected allMode detectNativeAnalyzers(mainRepo, []) to discover 200/200 tsconfigs, got ${allModeTscSpecs.length}`,
  );
  const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
  assert.ok(allModeCfgs.includes('space/svc-001/tsconfig.json'));
  assert.ok(allModeCfgs.includes('space/svc-100/tsconfig.json'));
  assert.ok(allModeCfgs.includes('space/svc-200/tsconfig.json'));

  const wtAllModeTscSpecs = detectNativeAnalyzers(wtGround, []).filter((s) => s.name === 'tsc');
  assert.equal(
    wtAllModeTscSpecs.length,
    SERVICE_COUNT,
    `Expected wt-ground allMode to discover 200/200 tsconfigs, got ${wtAllModeTscSpecs.length}`,
  );

  // 2b. Dirty space/svc-001, space/svc-100, space/svc-200 (real TS2322 in svc-200!)
  const dirtyTsPaths = DIRTY_TSC_SERVICES.map((s) => `space/${s}/src/index.ts`);
  const origIndexContents = new Map();
  for (const rel of dirtyTsPaths) {
    origIndexContents.set(rel, readFileSync(join(mainRepo, rel), 'utf8'));
  }

  const detectedDirtyTsc = detectNativeAnalyzers(mainRepo, dirtyTsPaths).filter((s) => s.name === 'tsc');
  assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

  writeFileSync(
    join(mainRepo, 'space/svc-001/src/index.ts'),
    `${origIndexContents.get('space/svc-001/src/index.ts')}// dirty-stage2:svc-001\n`,
    'utf8',
  );
  writeFileSync(
    join(mainRepo, 'space/svc-100/src/index.ts'),
    `${origIndexContents.get('space/svc-100/src/index.ts')}// dirty-stage2:svc-100\n`,
    'utf8',
  );
  writeFileSync(join(mainRepo, 'space/svc-200/src/index.ts'), makeSvc200BrokenIndexTs(), 'utf8');

  const tFail = performance.now();
  const failReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const failMs = performance.now() - tFail;
  assert.equal(failReport.ok, false, 'Expected runNativeAnalyzers to fail on TS2322 in space/svc-200/src/index.ts');
  const ts2322 = failReport.findings.find(
    (f) => f.analyzer === 'tsc' && f.path === 'space/svc-200/src/index.ts' && f.message.includes('TS2322'),
  );
  assert.ok(ts2322, `Expected TS2322 finding in space/svc-200/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

  // 2c. Fix space/svc-200/src/index.ts -> measure 100,000-file cold vs cached tscRepoDigest speedup!
  writeFileSync(
    join(mainRepo, 'space/svc-200/src/index.ts'),
    `${origIndexContents.get('space/svc-200/src/index.ts')}// fixed-stage2:svc-200\n`,
    'utf8',
  );

  const tCold = performance.now();
  const coldReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const coldMs = performance.now() - tCold;
  assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing svc-200, got: ${JSON.stringify(coldReport.findings)}`);
  assert.equal(coldReport.findings.length, 0);

  const tCached = performance.now();
  const cachedReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
  const cachedMs = performance.now() - tCached;
  assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
  assert.equal(cachedReport.findings.length, 0);
  const speedup = coldMs / Math.max(cachedMs, 0.1);
  // Structural cache proof: the cold pass must actually run the tsc analyzer, and the cached
  // pass must skip it entirely (digest cache hit). Latency is a reported metric, guarded only
  // by a machine-adaptive absolute bound — never a sample-vs-sample comparison.
  const coldTscCacheHits = (coldReport.cachedAnalyzers ?? []).filter((name) => name === 'tsc').length;
  const cachedTscCacheHits = (cachedReport.cachedAnalyzers ?? []).filter((name) => name === 'tsc').length;
  const cachedBudgetMs = machineBudget(1000);
  assert.equal(coldTscCacheHits, 0, `Expected cold tsc pass to MISS the digest cache, got ${JSON.stringify(coldReport.cachedAnalyzers)}`);
  assert.ok(cachedTscCacheHits > 0, `Expected cached tsc pass to HIT the digest cache, got ${JSON.stringify(cachedReport.cachedAnalyzers)}`);
  assert.ok(cachedMs < cachedBudgetMs, `Expected cached tsc pass < ${cachedBudgetMs}ms, got ${cachedMs.toFixed(1)}ms`);

  // 2d. 20,000,000-pair arch-fitness: verify Packed `HEAD` `git grep` fast-path on BOTH packed main & packed wt-ground!
  const mainPackActive =
    existsSync(join(hiMain.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiMain.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  const wtPackActive =
    existsSync(join(hiWt.commonDir, 'objects', 'pack')) &&
    readdirSync(join(hiWt.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
  assert.equal(mainPackActive, true, 'Packed HEAD fast-path packfile must be visible from main-repo');
  assert.equal(wtPackActive, true, 'Packed HEAD fast-path packfile must be visible from wt-ground via commonDir');

  // Directly verify `git grep -l -a -F ... HEAD` operates cleanly against the packfile (+midx) in BOTH worktrees
  const probeGrepMain = gitSync(mainRepo, ['grep', '-l', '-a', '-F', '-e', 'computeSpaceGroundLinkDigest', 'HEAD', '--', 'space/svc-200']);
  const probeGrepWt = gitSync(wtGround, ['grep', '-l', '-a', '-F', '-e', 'computeSpaceGroundLinkDigest', 'HEAD', '--', 'space/svc-200']);
  assert.ok(probeGrepMain.includes('HEAD:space/svc-200/src/unit.mjs'));
  assert.ok(probeGrepWt.includes('HEAD:space/svc-200/src/unit.mjs'));

  // Replicate engines/src/arch-fitness.ts forbidTokens() + gitGrepCandidates() pattern budget to
  // detect whether the packed HEAD git-grep fast-path is ACTUALLY eligible at 200 layers.
  // gitGrepCandidates() bails to a working-tree walk when pats.length > 1024 (arch-fitness.ts:141).
  const archManifestText = readFileSync(join(mainRepo, '.berrycode/arch-manifest.yaml'), 'utf8');
  const forbidTokenSet = new Set();
  for (const m of archManifestText.matchAll(/"\*\*\/([^/*?]+)\/\*\*"/g)) forbidTokenSet.add(`${m[1]}/`);
  const ownerSymCount = 1; // canonical owner computeSpaceGroundLinkDigest
  const archGrepPatternCount = forbidTokenSet.size + ownerSymCount;
  const ARCH_GREP_PATTERN_CAP = 1024; // packages/engines/src/arch-fitness.ts:141
  const archFastPathEligible = archGrepPatternCount <= ARCH_GREP_PATTERN_CAP;

  const rssBeforeArch = process.memoryUsage().rss;

  const tArchInc = performance.now();
  const archIncClean = runArchFitnessCheck(mainRepo, dirtyTsPaths);
  const archIncMs = performance.now() - tArchInc;
  assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings on main: ${JSON.stringify(archIncClean)}`);

  const tArchIncWt = performance.now();
  const archIncWtClean = runArchFitnessCheck(wtGround, dirtyTsPaths);
  const archIncWtMs = performance.now() - tArchIncWt;
  assert.equal(archIncWtClean.length, 0, `Unexpected incremental arch findings on wt-ground: ${JSON.stringify(archIncWtClean)}`);

  const tArchFull = performance.now();
  const archFullClean = runArchFitnessCheck(mainRepo, []);
  const archFullMs = performance.now() - tArchFull;
  assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings on packed main: ${JSON.stringify(archFullClean)}`);

  const tArchWtFull = performance.now();
  const archWtFullClean = runArchFitnessCheck(wtGround, []);
  const archWtFullMs = performance.now() - tArchWtFull;
  assert.equal(archWtFullClean.length, 0, `Unexpected full-repo arch findings on packed wt-ground: ${JSON.stringify(archWtFullClean)}`);

  const rssAfterArch = process.memoryUsage().rss;
  const archRssDeltaMb = (rssAfterArch - rssBeforeArch) / (1024 * 1024);
  if (rssAfterArch > 1024 * 1024 * 1024) {
    exposedBugs.push(
      `[MEM] packages/engines/src/arch-fitness.ts:165-177 runArchFitnessCheck() RSS reached ${Math.round(rssAfterArch / (1024 * 1024))}MB (delta=${archRssDeltaMb.toFixed(1)}MB) during 20,000,000-pair scans on ${trackedTotal} packed files — possible memory blowup.`,
    );
  }

  if (archFullMs > 5000 || archWtFullMs > 5000) {
    if (!archFastPathEligible) {
      exposedBugs.push(
        `[BUG] packages/engines/src/arch-fitness.ts:141 gitGrepCandidates() hard-caps grep patterns at 1024 (pats.length > 1024 -> return null). The 200-layer manifest yields ${forbidTokenSet.size} forbid tokens + ${ownerSymCount} canonical owner = ${archGrepPatternCount} patterns > 1024, so the packed HEAD git-grep fast-path is silently DISABLED and runArchFitnessCheck(..., []) falls back to a full working-tree walk + per-file read on 100,000 files x 200 layers (20,000,000 pairs): main=${archFullMs.toFixed(1)}ms, wtGround=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental). Repos with <= 1024 patterns keep the fast-path; >= 1025-layer DAGs silently lose packed-HEAD acceleration.`,
      );
    } else {
      exposedBugs.push(
        `[PERF] packages/engines/src/arch-fitness.ts:165-177 runArchFitnessCheck(..., []) packed HEAD full-repo scan on 100,000 files x 200 layers (20,000,000 pairs) took main=${archFullMs.toFixed(1)}ms, wtGround=${archWtFullMs.toFixed(1)}ms (vs ${archIncMs.toFixed(1)}ms incremental on 3 files).`,
      );
    }
  }

  // 2e. Multi-line static import & multi-line dynamic import() svc-001 -> svc-200 on BOTH packed main AND packed wt-ground!
  const multiLineIllegalTs = [
    '// Multi-line upward import torture test (space/svc-001 -> space/svc-200)',
    'import {',
    '  SVC_200_SPACE_TIER,',
    "} from '../../svc-200/src/index.ts';",
    '',
    'export const BAD_UPWARD_SPACE_REF = SVC_200_SPACE_TIER;',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'space/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');

  const multiLineIncFindings = runArchFitnessCheck(mainRepo, ['space/svc-001/src/index.ts']);
  const multiLineFullFindings = runArchFitnessCheck(mainRepo, []);
  const incHit = multiLineIncFindings.find(
    (f) => f.path === 'space/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  const fullHit = multiLineFullFindings.find(
    (f) => f.path === 'space/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
  if (!fullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line illegal upward import in space/svc-001/src/index.ts.',
    );
  }
  assert.ok(fullHit, `Full-repo packed arch-fitness missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);

  const multiLineDynImportTs = [
    '// Multi-line dynamic import() torture test (space/svc-001 -> space/svc-200)',
    'export async function loadIllegalSvc200() {',
    '  return import(',
    "    '../../svc-200/src/index.ts'",
    '  );',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(mainRepo, 'space/svc-001/src/index.ts'), multiLineDynImportTs, 'utf8');
  const dynFullFindings = runArchFitnessCheck(mainRepo, []);
  const dynHit = dynFullFindings.find(
    (f) => f.path === 'space/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!dynHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:12,155-159 packed HEAD full-repo runArchFitnessCheck(mainRepo, []) missed dirty multi-line dynamic import() in space/svc-001/src/index.ts.',
    );
  }
  assert.ok(dynHit, `Full-repo packed arch-fitness missed multi-line dynamic import(): ${JSON.stringify(dynFullFindings)}`);

  // Also verify packed HEAD + dirty merge on linked worktree `wt-ground`!
  const wtSvc001Orig = readFileSync(join(wtGround, 'space/svc-001/src/index.ts'), 'utf8');
  writeFileSync(join(wtGround, 'space/svc-001/src/index.ts'), multiLineIllegalTs, 'utf8');
  const wtFullIllegalFindings = runArchFitnessCheck(wtGround, []);
  const wtFullHit = wtFullIllegalFindings.find(
    (f) => f.path === 'space/svc-001/src/index.ts' && f.message.includes('Layer layer-svc-001 forbids import'),
  );
  if (!wtFullHit) {
    exposedBugs.push(
      '[BUG] packages/engines/src/arch-fitness.ts:155-159 packed HEAD full-repo runArchFitnessCheck(wtGround, []) missed dirty multi-line upward import in linked worktree wt-ground.',
    );
  }
  assert.ok(wtFullHit, `Packed wt-ground full-repo arch-fitness missed multi-line import: ${JSON.stringify(wtFullIllegalFindings)}`);
  writeFileSync(join(wtGround, 'space/svc-001/src/index.ts'), wtSvc001Orig, 'utf8');

  // Restore clean Stage 2 files before Stage 3
  for (const [rel, orig] of origIndexContents.entries()) {
    writeFileSync(join(mainRepo, rel), orig, 'utf8');
  }

  console.log(
    `allMode 200-pkg: detectNativeAnalyzers(mainRepo, []) discovered ${allModeTscSpecs.length}/200 tsconfigs (wt=${wtAllModeTscSpecs.length}/200, ${allModeMs.toFixed(1)}ms) | dirty=3/3 [svc-001, svc-100, svc-200] | caught TS2322 in space/svc-200/src/index.ts (${failMs.toFixed(1)}ms)`,
  );
  console.log(
    `100k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, 100,000-file packed digest) | speedup=${speedup.toFixed(2)}x | tscCacheHits=cold:${coldTscCacheHits}/cached:${cachedTscCacheHits}`,
  );
  console.log(
    `Arch-fitness100k: packedHeadGrepProbe(main&wt)=VERIFIED | incremental(3 files) main=${archIncMs.toFixed(1)}ms wt=${archIncWtMs.toFixed(1)}ms | full-repo(100,000 files x 200 layers = 20,000,000 pairs) main=${archFullMs.toFixed(1)}ms wt=${archWtFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT`,
  );
  console.log(
    `Arch fast-path : forbidTokens=${forbidTokenSet.size} + ownerSyms=${ownerSymCount} = ${archGrepPatternCount} grep patterns | cap=1024 | engineFastPath=${archFastPathEligible ? 'ELIGIBLE' : 'BYPASSED(>1024 cap -> working-tree fallback)'}`,
  );
  console.log(
    `Arch mem watch : rssBefore=${Math.round(rssBeforeArch / (1024 * 1024))}MB rssAfter=${Math.round(rssAfterArch / (1024 * 1024))}MB delta=${archRssDeltaMb.toFixed(1)}MB (20,000,000 pairs, ${archFastPathEligible ? 'packed HEAD git grep fast-path' : 'working-tree fallback (>1024 pattern cap)'}, no materialized matrix)`,
  );

  // ==========================================================================
  // Stage 3 — Dual-Worktree 100k Execution (Main T3 V8 100% + wt-ground T2 Go + Python) + 100k Crash Recovery
  // ==========================================================================
  stage(
    3,
    'Dual-Worktree 100k Execution (Main T3 node --test V8 100% + wt-ground T2 Go go test -json + Python unittest) + 100k Non-Destructive Crash Recovery',
  );

  const hostMod = await importBuiltHost('dual-100k');
  const clientMod = loadBuiltClient();

  const hostMain = createIsolatedDshHost('main-repo');
  const hostGround = createIsolatedDshHost('wt-ground');
  hosts.push(hostMain, hostGround);

  const mainService = await hostMain.mountBuiltHost(hostMod, { dshHome });
  hostMain.mountBuiltClient(clientMod);
  const groundService = await hostGround.mountBuiltHost(hostMod, { dshHome });
  hostGround.mountBuiltClient(clientMod);

  assert.equal(mainService.getVerifiers().length, 0, 'main-repo must start with 0 custom verifiers');
  assert.equal(groundService.getVerifiers().length, 0, 'wt-ground must start with 0 custom verifiers');

  const mainAgent = { id: 'agent-space-main-100k', sessionId: 'sess-space-main-100k', parentId: null, workspaceRoot: mainRepo, cwd: mainRepo };
  const groundAgent = { id: 'agent-space-wt-100k', sessionId: 'sess-space-wt-100k', parentId: null, workspaceRoot: wtGround, cwd: wtGround };
  hostMain.registerAgent(mainAgent);
  hostGround.registerAgent(groundAgent);

  const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
  const groundCtx = { sessionId: groundAgent.sessionId, workspaceRoot: wtGround, agent: groundAgent };

  // 3a. Start BOTH Runs CONCURRENTLY across the two 100,000-file packed worktrees!
  const startMain = await hostMain.runCommandHandler(
    'ultracode',
    'Deliver 100,000-file 200-service Planetary Space-Ground Network Monorepo across 2 slices --budget 2.00 --hours 4',
    mainCtx,
  );
  assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
  assert.ok(startMain.text.includes('Started T3 run'));

  const startGround = await hostGround.runCommandHandler(
    'berry',
    'Deliver Go ground-link router and Python link-budget QoS admission policy in wt-ground',
    groundCtx,
  );
  assert.equal(startGround.ok, true, `wt-ground T2 start failed: ${startGround.text}`);
  assert.ok(startGround.text.includes('Started T2 run'));

  const mainState = hostMain.getState();
  const groundState = hostGround.getState();
  const storeMain = mainState.stores.get(mainRepo);
  const storeGround = groundState.stores.get(wtGround);
  assert.ok(storeMain && storeGround, 'Expected both 100k worktree hosts to open SqliteStateStore');
  assert.equal(storeMain.dbPath, sharedDbPath);
  assert.equal(storeGround.dbPath, sharedDbPath);
  assert.notEqual(storeMain, storeGround, 'Expected two distinct concurrent SQLite writer handles');

  const activeMainRun = storeMain.getActiveRun(mainRepo);
  const activeGroundRun = storeGround.getActiveRun(wtGround);
  assert.ok(activeMainRun && activeGroundRun);
  const mainRunId = activeMainRun.runId;
  const groundRunId = activeGroundRun.runId;
  assert.notEqual(mainRunId, groundRunId);
  assert.equal(activeMainRun.tier, 3);
  assert.equal(activeGroundRun.tier, 2);

  let falseTamperCount = 0;
  const assertBothSentinelsClean = (phaseLabel) => {
    for (const [name, st] of [
      ['main-repo', storeMain],
      ['wt-ground', storeGround],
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
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-space-1', toolName: 'read', payload: { callId: 'pre-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-space-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-space-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
    return {
      id: 'wf-preflight-space-100k',
      agentsStarted: 3,
      result: Promise.resolve({
        codebaseSummary: '100,000-file 200-service Planetary Space-Ground Network Monorepo seeded via git fast-import + git gc + multi-pack-index + commit-graph with linked wt-ground worktree',
        blockingQuestions: [{ id: 'Q1', question: 'Confirm 200-layer Planetary Space-Ground Network DAG, 0-custom-verifier polyglot execution, and canonical computeSpaceGroundLinkDigest in space/svc-200/src/unit.mjs?' }],
        autoResolvedDecisions: [
          {
            topic: '200-layer Planetary Space-Ground Network DAG',
            decision: 'svc-001 -> svc-200 strict DAG enforced by .berrycode/arch-manifest.yaml across 20,000,000 layer-file pairs',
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
          answer: 'Enforce 200-layer Planetary Space-Ground Network DAG, dual-worktree shared state.db isolation, and 100% V8 diff coverage for computeSpaceGroundLinkDigest',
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
            statement: 'Enforce 200-layer Planetary Space-Ground Network DAG, 0-custom-verifier polyglot oracles, and 100% V8 diff coverage on canonical space/svc-200/src/unit.mjs',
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
          { reqId: 'REQ-SVC001', kind: 'REQ', statement: 'Implement computeSvc001Score in space/svc-001/src/unit.mjs under 200-layer DAG + diff-guard' },
          { reqId: 'REQ-SVC100', kind: 'REQ', statement: 'Implement computeSvc100Score in space/svc-100/src/unit.mjs' },
        ],
        units: [
          {
            unitId: 'S-1',
            kind: 'slice',
            seq: 1,
            isSketch: false,
            title: 'Slice 1: Ground Ingress (svc-001) & Regional Downlink Core (svc-100)',
            reqIds: ['CLAR-1', 'REQ-SVC001', 'REQ-SVC100'],
          },
          {
            unitId: 'u-s1-svc001',
            parentId: 'S-1',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement computeSvc001Score in space/svc-001/src/unit.mjs',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            allowedWriteGlobs: ['space/svc-001/src/**'],
          },
          {
            unitId: 'u-s1-svc100',
            parentId: 'S-1',
            kind: 'task',
            seq: 2,
            wave: 1,
            title: 'Implement computeSvc100Score in space/svc-100/src/unit.mjs',
            reqIds: ['REQ-SVC100'],
            allowedWriteGlobs: ['space/svc-100/src/**'],
          },
          {
            unitId: 'S-2',
            kind: 'slice',
            seq: 2,
            isSketch: true,
            title: 'Slice 2: LEO Relay Ground (svc-199) & Canonical Link Digest V8 100% (svc-200) (Sketch)',
            reqIds: ['REQ-SVC199', 'REQ-SPACE-GROUND-LINK'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc001',
            kind: 'unit',
            reqIds: ['CLAR-1', 'REQ-SVC001'],
            argv: [process.execPath, '--test', 'space/svc-001/tests/unit.test.mjs'],
            lockedTestPaths: ['space/svc-001/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc100',
            kind: 'unit',
            reqIds: ['REQ-SVC100'],
            argv: [process.execPath, '--test', 'space/svc-100/tests/unit.test.mjs'],
            lockedTestPaths: ['space/svc-100/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS1.ok, true, `main-repo lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);

  // Interleaved: Lock wt-ground T2 Plan (Go `go test -json` Ground-Link Router + Python `unittest` Link-Budget QoS Policy)!
  const lockGround = parseJson(
    await hostGround.callBerryTool(
      'berry_plan',
      {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-GO-GROUNDLINK', kind: 'REQ', statement: 'Implement Go ground-link router verified by built-in go test -json ./...' },
          { reqId: 'REQ-PY-LINKBUDGET', kind: 'REQ', statement: 'Implement Python link-budget QoS admission policy verified by built-in python3 -m unittest' },
        ],
        units: [
          {
            unitId: 'u-ground-go',
            kind: 'task',
            seq: 1,
            wave: 0,
            title: 'Implement Go ground-link router in services/ground-link-router-go/groundlink/groundlink.go',
            reqIds: ['REQ-GO-GROUNDLINK'],
            allowedWriteGlobs: ['services/ground-link-router-go/groundlink/groundlink.go'],
          },
          {
            unitId: 'u-ground-py',
            kind: 'task',
            seq: 2,
            wave: 0,
            title: 'Implement Python link-budget QoS admission policy in services/link-budget-qos-py/link_budget_policy.py',
            reqIds: ['REQ-PY-LINKBUDGET'],
            allowedWriteGlobs: ['services/link-budget-qos-py/link_budget_policy.py'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-ground-go',
            kind: 'unit',
            cwd: 'services/ground-link-router-go',
            reqIds: ['REQ-GO-GROUNDLINK'],
            argv: ['go', 'test', '-json', './...'],
            lockedTestPaths: ['services/ground-link-router-go/groundlink/groundlink_test.go'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-ground-py',
            kind: 'unit',
            cwd: 'services/link-budget-qos-py',
            reqIds: ['REQ-PY-LINKBUDGET'],
            argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
            lockedTestPaths: ['services/link-budget-qos-py/tests/test_link_budget_policy.py'],
            timeoutTier: 'fast_30s',
          },
        ],
      },
      groundCtx,
    ),
  );
  assert.equal(lockGround.ok, true, `wt-ground lock_plan failed: ${JSON.stringify(lockGround)}`);
  assertBothSentinelsClean('post-dual-lock');

  const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
  const dockGround = hostGround.renderBrowserDock(groundCtx.sessionId);
  assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main-repo, got ${JSON.stringify(dockMain)}`);
  assert.ok(dockGround && JSON.stringify(dockGround).includes('T2'), `Expected live T2 dock on wt-ground, got ${JSON.stringify(dockGround)}`);

  const reqEvidenceRef = new Map([['CLAR-1', '.berrycode/arch-manifest.yaml:1']]);
  const provenReqIds = ['CLAR-1'];

  // --- 3c. Main-Repo S-1 Unit 1: space/svc-001 (Dynamic Secret Diff-Guard + Multi-line Arch Guard -> Clean -> Done!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc001' }, mainCtx)).ok, true);

  // Inject dynamically assembled synthetic secret -> caught by runDiffGuard & /berry review!
  const taintedSvc001 = `${makeSpaceUnitImpl(1)}export const SPACE_CORE_API_KEY = "${SYNTH_PLANETARY_SPACE_GROUND_NETWORK_SECRET}";\n`;
  assert.equal((await hostMain.dispatchWriteTool('space/svc-001/src/unit.mjs', taintedSvc001, mainCtx)).isError, false);
  const taintedDiff = gitSync(mainRepo, ['diff', 'HEAD', '--', 'space/svc-001/src/unit.mjs']);
  const taintedDg = runDiffGuard({
    repoRoot: mainRepo,
    changedPaths: ['space/svc-001/src/unit.mjs'],
    diffText: taintedDiff,
  });
  assert.equal(taintedDg.ok, false, 'Expected dynamic synthetic secret to fail diff-guard');
  assert.ok(taintedDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === 'space/svc-001/src/unit.mjs'));
  const reviewTainted = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewTainted.diffGuardOk, false, 'Expected /berry review to catch dynamic secret');
  assert.ok(reviewTainted.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE'));

  // Inject illegal multi-line upward import svc-001 -> svc-200 -> blocked by T3 submit_unit arch-manifest gate!
  const illegalMultiLineUnitSrc = [
    'import {',
    '  computeSpaceGroundLinkDigest',
    "} from '../../svc-200/src/unit.mjs';",
    'export function computeSvc001Score(input) {',
    '  return computeSpaceGroundLinkDigest(input, 200).length;',
    '}',
    '',
  ].join('\n');
  assert.equal((await hostMain.dispatchWriteTool('space/svc-001/src/unit.mjs', illegalMultiLineUnitSrc, mainCtx)).isError, false);
  const badSvc001Submit = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Attempt illegal multi-line import svc-001 -> svc-200' },
      mainCtx,
    ),
  );
  assert.equal(badSvc001Submit.ok, false, 'Expected T3 submit_unit arch-manifest gate to block multi-line svc-001 -> svc-200 import');
  assert.equal(badSvc001Submit.code, 'ORACLE_FAILED');
  assert.ok(String(badSvc001Submit.detail).includes('Layer layer-svc-001 forbids import'));

  // Clean implementation -> /berry review PASS -> submit_unit PASS!
  assert.equal((await hostMain.dispatchWriteTool('space/svc-001/src/unit.mjs', makeSpaceUnitImpl(1), mainCtx)).isError, false);
  const reviewClean = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
  assert.equal(reviewClean.ok, true, `Expected clean /berry review, got: ${JSON.stringify(reviewClean)}`);
  assert.equal(reviewClean.diffGuardOk, true);
  const svc001Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc001', summary: 'Verified space/svc-001 computeSvc001Score' },
      mainCtx,
    ),
  );
  assert.equal(svc001Green.ok, true, `u-s1-svc001 submit failed: ${JSON.stringify(svc001Green)}`);
  reqEvidenceRef.set('REQ-SVC001', 'space/svc-001/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC001');

  // --- 3d. Interleaved wt-ground T2 Unit 1: Real Go Ground-Link Router (`go test -json ./...`, RED -> GREEN, 0 custom verifiers) ---
  assert.equal(parseJson(await hostGround.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-ground-go' }, groundCtx)).ok, true);
  const goRed = parseJson(
    await hostGround.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ground-go', changedPaths: ['services/ground-link-router-go/groundlink/groundlink.go'] },
      groundCtx,
    ),
  );
  assert.equal(goRed.ok, false, 'Expected RED go test -json on stub groundlink.go');
  assert.equal(goRed.code, 'ORACLE_FAILED');
  assert.ok(goRed.receipts[0].failedCount >= 1);

  assert.equal((await hostGround.dispatchWriteTool('services/ground-link-router-go/groundlink/groundlink.go', GO_GROUND_LINK_ROUTER_IMPL, groundCtx)).isError, false);
  const goGreen = parseJson(
    await hostGround.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-ground-go',
        changedPaths: ['services/ground-link-router-go/groundlink/groundlink.go'],
        summary: 'Verified Go ground-link router in wt-ground via built-in go test -json ./...',
      },
      groundCtx,
    ),
  );
  assert.equal(goGreen.ok, true, `u-ground-go submit failed: ${JSON.stringify(goGreen)}`);
  assert.equal(goGreen.receipts[0].passedCount, 3);
  assert.ok(readFileSync(join(mainRepo, 'services/ground-link-router-go/groundlink/groundlink.go'), 'utf8').includes('return -1'));

  // --- 3e. Main-Repo S-1 Unit 2: space/svc-100 ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s1-svc100' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('space/svc-100/src/unit.mjs', makeSpaceUnitImpl(100), mainCtx)).isError, false);
  const svc100Green = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-s1-svc100', summary: 'Verified space/svc-100 computeSvc100Score' },
      mainCtx,
    ),
  );
  assert.equal(svc100Green.ok, true, `u-s1-svc100 submit failed: ${JSON.stringify(svc100Green)}`);
  reqEvidenceRef.set('REQ-SVC100', 'space/svc-100/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC100');

  // --- 3f. Interleaved wt-ground T2 Unit 2: Real Python Link-Budget QoS Policy (`python3 -m unittest`, RED -> GREEN, 0 __pycache__, 0 custom verifiers) ---
  assert.equal(parseJson(await hostGround.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-ground-py' }, groundCtx)).ok, true);
  const pyRed = parseJson(
    await hostGround.callBerryTool(
      'berry_step',
      { action: 'submit_unit', unitId: 'u-ground-py', changedPaths: ['services/link-budget-qos-py/link_budget_policy.py'] },
      groundCtx,
    ),
  );
  assert.equal(pyRed.ok, false, 'Expected RED python3 -m unittest on stub link_budget_policy.py');
  assert.equal(pyRed.code, 'ORACLE_FAILED');
  assert.ok(pyRed.receipts[0].failedCount >= 1);

  assert.equal((await hostGround.dispatchWriteTool('services/link-budget-qos-py/link_budget_policy.py', PY_LINK_BUDGET_QOS_IMPL, groundCtx)).isError, false);
  const pyGreen = parseJson(
    await hostGround.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-ground-py',
        changedPaths: ['services/link-budget-qos-py/link_budget_policy.py'],
        summary: 'Verified Python link-budget QoS policy in wt-ground via built-in python3 -m unittest',
      },
      groundCtx,
    ),
  );
  assert.equal(pyGreen.ok, true, `u-ground-py submit failed: ${JSON.stringify(pyGreen)}`);
  assert.equal(pyGreen.receipts[0].passedCount, 3);
  const pycacheGround = listMatchingFiles(wtGround, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
  assert.deepEqual(pycacheGround, [], `Expected 0 __pycache__/.pyc in wt-ground, found: ${pycacheGround.join(', ')}`);
  assert.ok(readFileSync(join(mainRepo, 'services/link-budget-qos-py/link_budget_policy.py'), 'utf8').includes('return "UNKNOWN"'));

  // Record distinct per-worktree debt notes while BOTH runs are concurrently active!
  const mainDebtRec = parseJson(
    await hostMain.callBerryTool(
      'berry_recall',
      {
        action: 'record_debt',
        scopePath: 'space/svc-200/src/unit.mjs',
        title: 'MAIN-SPACE-GROUND-DEBT: Inter-station beam handover pre-computation',
        summary: 'Pre-compute backup LEO ground-station failover tables before planetary downlink storm peak.',
        ceiling: 'max 1M space-ground downlink frames/sec per station core',
        upgradePlan: 'Enable hardware-offloaded laser-link fast reroute for LEO ground relays in Phase 2.',
      },
      mainCtx,
    ),
  );
  assert.equal(mainDebtRec.ok, true, `main-repo record_debt failed: ${JSON.stringify(mainDebtRec)}`);
  const mainDebtId = mainDebtRec.noteId;

  const groundDebtId = 'debt-wt-ground-link-radix-trie';
  storeGround.upsertLedgerNote(wtGround, {
    noteId: groundDebtId,
    kind: 'debt',
    scopePath: 'services/ground-link-router-go/groundlink/groundlink.go',
    title: 'GROUND-LINK-DEBT: Linear station scan in SelectBestGroundStation',
    summary: 'Replace linear ground-link scan with SIMD-friendly radix trie for planetary station tables.',
    ceiling: 'wt-ground canary ground-link table <= 1024 active peers',
    dueAt: null,
    maxFileLoc: null,
    upgradePlan: 'Switch to lock-free radix trie after LEO replay benchmark.',
    status: 'active',
  });
  assertBothSentinelsClean('post-interleaved-polyglot-and-debt');

  // --- 3g. Close S-1 -> refine & lock S-2 (space/svc-199 + canonical space/svc-200 V8 100%) ---
  hostMain.setWorkflowHandler(async (opts) => {
    assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-a', toolName: 'read', payload: { callId: 's1-r' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-b', toolName: 'grep', payload: { callId: 's1-g' } });
    return {
      id: 'wf-space-slice-S1',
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
        reqIds: ['REQ-SVC199', 'REQ-SPACE-GROUND-LINK'],
        tasks: [
          {
            unitId: 'u-s2-svc199',
            seq: 1,
            wave: 1,
            title: 'Implement computeSvc199Score in space/svc-199/src/unit.mjs',
            reqIds: ['REQ-SVC199'],
            allowedWriteGlobs: ['space/svc-199/src/**'],
          },
          {
            unitId: 'u-s2-svc200-link',
            seq: 2,
            wave: 2,
            title: 'Implement canonical computeSpaceGroundLinkDigest in space/svc-200/src/unit.mjs with V8 100% coverage',
            reqIds: ['REQ-SPACE-GROUND-LINK'],
            allowedWriteGlobs: ['space/svc-200/src/**'],
          },
        ],
        oracles: [
          {
            oracleId: 'orc-svc199',
            kind: 'unit',
            reqIds: ['REQ-SVC199'],
            argv: [process.execPath, '--test', 'space/svc-199/tests/unit.test.mjs'],
            lockedTestPaths: ['space/svc-199/tests/unit.test.mjs'],
            timeoutTier: 'fast_30s',
          },
          {
            oracleId: 'orc-svc200-link',
            kind: 'unit',
            reqIds: ['REQ-SPACE-GROUND-LINK'],
            argv: [process.execPath, '--test', 'space/svc-200/tests/unit.test.mjs'],
            lockedTestPaths: ['space/svc-200/tests/unit.test.mjs'],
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
          { reqId: 'REQ-SVC199', kind: 'REQ', statement: 'Implement computeSvc199Score in space/svc-199/src/unit.mjs' },
          { reqId: 'REQ-SPACE-GROUND-LINK', kind: 'REQ', statement: 'Implement canonical computeSpaceGroundLinkDigest in space/svc-200/src/unit.mjs with 100% V8 diff coverage' },
        ],
      },
      mainCtx,
    ),
  );
  assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
  const catalogBytes = Buffer.byteLength(mainState.reuseCatalogs.get(mainRunId) ?? '', 'utf8');
  assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);

  // --- 3h. 100,000-File Non-Destructive Crash Recovery (refs/berrycode/crash/..., WIP preserved, HEAD untouched!) ---
  const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);
  const managedRel = 'space/svc-199/src/unit.mjs';
  const managedOrig = readFileSync(join(mainRepo, managedRel), 'utf8');
  const wipRel = 'notes/planetary-space-ground-network-noc-wip.txt';
  const wipContent = 'Human planetary space-ground network NOC incident WIP notes — must survive SIGKILL crash recovery untouched at 100,000 packed files.\n';
  const staleLockRel = '.git/index.lock';

  writeFileSync(join(mainRepo, managedRel), '// partial-crashed-write-before-sigkill-100k\nexport const CRASHED = true;\n', 'utf8');
  mkdirSync(join(mainRepo, 'notes'), { recursive: true });
  writeFileSync(join(mainRepo, wipRel), wipContent, 'utf8');
  writeFileSync(join(mainRepo, staleLockRel), '999999\n', 'utf8');

  const tCrash = performance.now();
  const recoveryPlan = await recoverCrashNonDestructively({
    repoRoot: mainRepo,
    runId: mainRunId,
    state: 'EXECUTING',
    activeUnitId: 'u-s2-svc199',
    managedPaths: [managedRel],
    preRunWipPaths: [wipRel],
    lastEventsSummary: ['slice S-1 verified (svc-001/svc-100)', 'wt-ground T2 verified (Go/Python)', 'SIGKILL simulated at 100,000 packed files'],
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
  assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill-100k'), 'Crash snapshot ref must preserve crashed dirty state');
  const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
  assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);

  if (crashMs > machineBudget(3000)) {
    exposedBugs.push(
      `[PERF] packages/engines/src/forensics.ts:123-181 recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on ${trackedTotal} packed files with midx+commit-graph.`,
    );
  }
  rmSync(join(mainRepo, 'notes'), { recursive: true, force: true });

  // --- 3i. Complete Main-Repo S-2 Units: svc-199 and Canonical svc-200 Space-Ground Link Digest (node --test V8 100%!) ---
  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc199' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('space/svc-199/src/unit.mjs', makeSpaceUnitImpl(199), mainCtx)).isError, false);
  const svc199Green = parseJson(
    await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-s2-svc199', summary: 'Verified space/svc-199 computeSvc199Score' }, mainCtx),
  );
  assert.equal(svc199Green.ok, true, `u-s2-svc199 submit failed: ${JSON.stringify(svc199Green)}`);
  reqEvidenceRef.set('REQ-SVC199', 'space/svc-199/src/unit.mjs:1');
  provenReqIds.push('REQ-SVC199');

  assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-s2-svc200-link' }, mainCtx)).ok, true);
  assert.equal((await hostMain.dispatchWriteTool('space/svc-200/src/unit.mjs', makeSpaceUnitImpl(200), mainCtx)).isError, false);
  const spaceLinkGreen = parseJson(
    await hostMain.callBerryTool(
      'berry_step',
      {
        action: 'submit_unit',
        unitId: 'u-s2-svc200-link',
        changedPaths: ['space/svc-200/src/unit.mjs'],
        enforceCoverage: true,
        minCoverage: 1.0,
        summary: 'Verified canonical Planetary Space-Ground Network link digest with 100% V8 diff coverage',
      },
      mainCtx,
    ),
  );
  assert.equal(spaceLinkGreen.ok, true, `u-s2-svc200-link submit failed: ${JSON.stringify(spaceLinkGreen)}`);
  assert.equal(spaceLinkGreen.receipts[0].passedCount, 1);
  assert.equal(spaceLinkGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${spaceLinkGreen.receipts[0].v8DiffCoverage}`);
  const persistedSpaceOracle = queryOracleRow(storeMain.dbPath, mainRunId, 'orc-svc200-link');
  assert.equal(Number(persistedSpaceOracle.v8_diff_coverage), 1);
  reqEvidenceRef.set('REQ-SPACE-GROUND-LINK', 'space/svc-200/src/unit.mjs:3');
  provenReqIds.push('REQ-SPACE-GROUND-LINK');

  // --- 3j. Close BOTH Concurrent Runs (wt-ground T2 + main-repo T3) Cleanly -> IDLE / completed ---
  const closeGround = parseJson(
    await hostGround.callBerryTool(
      'berry_step',
      {
        action: 'close',
        finalSummary: 'Linked worktree wt-ground T2 verified Go ground-link router (go test -json) and Python link-budget QoS admission policy (unittest) with 0 custom verifiers.',
      },
      groundCtx,
    ),
  );
  assert.equal(closeGround.ok, true, `wt-ground close failed: ${JSON.stringify(closeGround)}`);
  assert.equal(closeGround.state, 'IDLE');
  assert.equal(closeGround.outcome, 'completed');
  assert.equal(hostGround.renderBrowserDock(groundCtx.sessionId), null, 'wt-ground browser dock must hide after IDLE closeout');

  hostMain.setWorkflowHandler(async (opts) => {
    assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
    hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
    return {
      id: 'wf-final-100pct-space-100k',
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
        finalSummary: '100,000-file 200-service Planetary Space-Ground Network Monorepo verified across concurrent main T3 + wt-ground T2 with 0 custom verifiers.',
      },
      mainCtx,
    ),
  );
  assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
  assert.equal(closeMain.state, 'IDLE');
  assert.equal(closeMain.outcome, 'completed');
  assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null, 'main-repo browser dock must hide after IDLE closeout');

  assert.equal(mainService.getVerifiers().length, 0);
  assert.equal(groundService.getVerifiers().length, 0);
  assertBothSentinelsClean('post-dual-close');

  const mainEvents = storeMain.listEvents(mainRunId);
  const groundEvents = storeGround.listEvents(groundRunId);
  assert.equal(verifyEventHashChain(mainEvents).ok, true, 'main-repo event hash chain must be valid');
  assert.equal(verifyEventHashChain(groundEvents).ok, true, 'wt-ground event hash chain must be valid');
  assert.ok(mainEvents.length >= 25, `Expected >= 25 main-repo events, got ${mainEvents.length}`);
  assert.ok(groundEvents.length >= 10, `Expected >= 10 wt-ground events, got ${groundEvents.length}`);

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
    `wt-ground Go   : built-in runOracleInPlace (cwd=services/ground-link-router-go) | go test -json ./... | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
  );
  console.log(
    `wt-ground Py   : built-in runOracleInPlace (cwd=services/link-budget-qos-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}) | __pycache__=0 | customVerifiers=0`,
  );
  console.log(
    `main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=${spaceLinkGreen.receipts[0].passedCount}) | canonical=space/svc-200/src/unit.mjs | customVerifiers=0`,
  );
  console.log(
    `Dual 100k runs  : main=T3(2 slices, 4/4 units, 4/4 oracles, catalog=${catalogBytes}B, ${closeMain.state}/${closeMain.outcome}) + wt-ground=T2(2/2 units, 2/2 oracles, ${closeGround.state}/${closeGround.outcome}) | falseTamperCount=${falseTamperCount} | debtIsolated=true`,
  );
  console.log(
    `Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=space/svc-199/src/unit.mjs | wipPreserved=notes/planetary-space-ground-network-noc-wip.txt | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`,
  );
  console.log(
    `Event chains   : main=${mainRunId}(events=${mainEvents.length}, VALID) | wt-ground=${groundRunId}(events=${groundEvents.length}, VALID) | PRAGMA integrity_check=ok`,
  );

  // ==========================================================================
  // Stage 4 — Compiled CLI From Deep Nested space/svc-200/src/ (Both Main & wt-ground!) + Curia Strict (0 warnings) + Worktree Cleanup Audit
  // ==========================================================================
  stage(
    4,
    'Compiled CLI From Deep Nested space/svc-200/src/ (Both Main & wt-ground!) + Curia Strict (0 warnings) + Worktree Cleanup Audit',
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
      subdir: join(mainRepo, 'space/svc-200/src'),
      runId: mainRunId,
      expectedUnits: 4,
      expectedOracles: 4,
      debtId: mainDebtId,
      debtTag: 'MAIN-SPACE-GROUND-DEBT',
      foreignDebtId: groundDebtId,
    },
    {
      name: 'wt-ground',
      root: wtGround,
      subdir: join(wtGround, 'space/svc-200/src'),
      runId: groundRunId,
      expectedUnits: 2,
      expectedOracles: 2,
      debtId: groundDebtId,
      debtTag: 'GROUND-LINK-DEBT',
      foreignDebtId: mainDebtId,
    },
  ];

  const cliCheckTimings = [];
  const curiaSummaries = [];

  for (const wt of deepWorktrees) {
    assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);

    // 4a. Compiled CLI `berrycode check` from deep nested space/svc-200/src/ forbidding node:sqlite!
    const tCheck = performance.now();
    const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook], 90_000);
    const checkMs = performance.now() - tCheck;
    cliCheckTimings.push(`${wt.name}=${checkMs.toFixed(1)}ms`);
    assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

    // 4b. Compiled CLI `berrycode status` from deep nested space/svc-200/src/
    const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
    assert.equal(cliStatus.status, 0, `${wt.name} deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    // 4c. Compiled CLI `berrycode debt` from deep nested space/svc-200/src/ (strict per-worktree isolation!)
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

    // 4d. Copy real .agents/tools/check-docs.mjs & run `berrycode export --json --curia` from deep nested space/svc-200/src/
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

  // 4f. Worktree Cleanup & Purity Audit across BOTH 100k packed worktrees (single combined walk per checkout!)
  for (const [name, rootDir] of [
    ['main-repo', mainRepo],
    ['wt-ground', wtGround],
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

  // Clean worktree removal & prune at 100,000-file packed scale
  gitSync(mainRepo, ['worktree', 'remove', '--force', wtGround]);
  gitSync(mainRepo, ['worktree', 'prune']);
  worktreeRemoved = true;
  const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
  const wtMetaDir = join(mainRepo, '.git', 'worktrees');
  const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
  assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);

  console.log(`Deep CLI check : cwd=space/svc-200/src (main & wt-ground) | exit=0 | zero node:sqlite | ${cliCheckTimings.join(', ')} | PASS`);
  console.log(`Deep CLI status: main=IDLE/sentinel=PINNED@open | wt-ground=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)`);
  console.log(`Deep CLI export: main=4/4 units & oracles (VALID) | wt-ground=2/2 units & oracles (VALID) | curia=worktreeRoot/.agents`);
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
    `Summary        : PASS in ${elapsedSec}s | 200 svcs/100000 files/20000000 layer-pairs/git fast-import+gc+midx+commit-graph packed/2 worktrees | scanIndexClean=${cpMainMedianMs.toFixed(1)}ms(wt=${cpWtMedianMs.toFixed(1)}ms) | O(dirty)=${medianDirtyMs.toFixed(1)}ms(wt=${wtDirtyMs.toFixed(1)}ms) | atomicRollback=${rollbackMs.toFixed(1)}ms | 100k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms(wt=${archWtFullMs.toFixed(1)}ms) | crash=${crashMs.toFixed(1)}ms | 0 false tamper | 0 custom verifiers | zero repo pollution | proves=100k-file space-ground monorepo holds at scale`,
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
  if (sandbox && !worktreeRemoved && existsSync(sandbox.wtGround)) {
    try {
      gitSync(sandbox.mainRepo, ['worktree', 'remove', '--force', sandbox.wtGround]);
    } catch {
      /* ignore */
    }
  }
  if (sandbox?.root) {
    rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}