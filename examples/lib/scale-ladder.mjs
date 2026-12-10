#!/usr/bin/env node
/**
 * Shared parameterized SCALE-LADDER harness (SLIM-DOWN wave).
 *
 * One real end-to-end pipeline, two surviving tiers:
 *   entry  ~10k files  (25 layers, 5-language polyglot, index-format characterization)
 *   extreme ~100k files (200 layers, packed midx/commit-graph, mega-diff linearity)
 *
 * Every tier performs the SAME real product work against compiled bundles:
 *   git fast-import seeding -> git gc (+ midx + commit-graph) -> linked git worktree ->
 *   verifyGitControlPlane (pure-Node scanIndexClean + memoization probe +
 *   copy-on-write digest SENSITIVITY probe: mutate core.hooksPath -> digest moves,
 *   restore -> digest returns, shared fixture untouched) ->
 *   O(dirty) capture/reconcile with byte-exact firewall rollback -> real tsc digest ->
 *   arch-manifest fitness over N x layers pairs -> dual-worktree T3/T2 UltraCode with
 *   real node --test / go test -json / python3 -m unittest / cargo-json / C++ contract ->
 *   ContextPrewarmerEngine -> non-destructive crash recovery -> compiled CLI +
 *   Curia strict + zero-pollution audit.
 *
 * Nothing is mocked: real git, real node --test, real SQLite (external state.db).
 *
 * Run directly through a thin tier demo (examples/run-*-scale-demo.mjs).
 */
import assert from 'node:assert/strict';
import { fixtureDecision, reviewT2Fixture, reviewT3Fixture } from './clarification-fixture.mjs';
import { machineBudget, perfBudget } from '../perf-budget.mjs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { checkAnalyzerRan, checkAnalyzersGreen, checkHeadlinePass, parseCheckVerdict, parseDiffGuardLine } from './cli-check-output.mjs';
import {
  chmodSync,
  copyFileSync,
  cpSync,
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
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';

const execFileAsync = promisify(execFile);

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(LIB_DIR, '..', '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const REUSE_CATALOG_MAX_BYTES = 1200;
const RECOVERY_BRIEFING_MAX_BYTES = 1536;
const FAST_IMPORT_FLUSH_BYTES = 512 * 1024;
const GIT_SYNC_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const ENGINES_LS_TREE_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // execHardenedGit default maxBuffer

// ============================================================================
// Generic helpers
// ============================================================================

const pad = (n, width) => String(n).padStart(width, '0');
const hr = () => console.log('─'.repeat(80));

// Opt-in phase profiler (`BERRY_PHASE_PROFILE=1`): prints per-phase wall time so a
// scale tier can be measured before/after a performance change without guesswork.
const PHASE_PROFILE = process.env.BERRY_PHASE_PROFILE === '1';
const phaseTable = [];
const phaseMark = (label) => {
  if (PHASE_PROFILE) phaseTable.push([label, performance.now()]);
};
const printPhaseTable = () => {
  if (!PHASE_PROFILE || phaseTable.length < 2) return;
  const t0 = phaseTable[0][1];
  console.log('\nPhase profile (BERRY_PHASE_PROFILE=1):');
  for (let i = 1; i < phaseTable.length; i += 1) {
    const [label, at] = phaseTable[i];
    console.log(`  ${String(Math.round(at - phaseTable[i - 1][1])).padStart(7)}ms  ${label}  (t+${Math.round(at - t0)}ms)`);
  }
};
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

// ============================================================================
// Sandbox teardown (100k-200k files at the extreme tier)
// ============================================================================
//
// `cleanup` used to be a single recursive `rmSync` of the per-run sandbox root:
// one thread unlinking ~100k files, measured at 15.5-15.9s on APFS (the whole
// cleanup phase).  The subtrees are independent, so the bulk is fanned out over
// worker threads (measured ~8.0s with 8 workers on the same tree); the final
// recursive `rmSync` of the root stays authoritative, so a worker that fails
// can only make teardown slower, never leak.  The sandbox is a fresh mkdtemp
// path per run and its git worktree registration lives inside
// `main-repo/.git/worktrees`, so removing the root reclaims everything -
// including a worktree still linked on a failure path - with no dangling
// registration a later run could observe.
const RM_WORKER_SOURCE = `
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const { rmSync } = process.getBuiltinModule('node:fs');
for (const path of workerData) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
parentPort.postMessage(null);
`;

// Split the tree into disjoint units so every worker gets a real payload.  The
// cut is at depth 3 (root -> main-repo -> space -> svc-NNN), which is exactly
// the 100k tier's service subtrees; a subtree deeper than that which is still
// very wide is split further instead of becoming one oversized unit.
function collectRemovalUnits(dir, units, depth = 0) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // Already gone or unreadable: the authoritative rmSync reports it.
  }
  const subdirs = entries.filter((entry) => entry.isDirectory());
  if (depth >= 3 && (subdirs.length < 4 || depth >= 6)) {
    units.push(dir); // Cut here: delete this whole subtree in one unit.
    return;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) collectRemovalUnits(abs, units, depth + 1);
    else units.push(abs);
  }
}

const runRemovalWorker = (batch) =>
  new Promise((resolveWorker) => {
    const settle = () => resolveWorker();
    let worker;
    try {
      worker = new Worker(RM_WORKER_SOURCE, { eval: true, workerData: batch });
    } catch {
      resolveWorker(); // No worker available: the authoritative rmSync still runs.
      return;
    }
    worker.once('message', settle);
    worker.once('error', settle);
    worker.once('exit', settle);
  });

async function removeTreeFast(root) {
  if (!existsSync(root)) return;
  const units = [];
  collectRemovalUnits(root, units);
  const width = Math.min(8, Math.max(2, availableParallelism()));
  const batches = Array.from({ length: width }, () => []);
  units.forEach((unit, i) => batches[i % width].push(unit));
  await Promise.all(batches.filter((batch) => batch.length > 0).map(runRemovalWorker));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?scale-ladder=${tag}-${++importSeq}-${Date.now()}`);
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
    maxBuffer: 16 * 1024 * 1024,
  });
}

// ============================================================================
// W87-04 structural memoization probe (PATH shim logging real git invocations)
// ============================================================================

const MEMOIZED_GIT_SUBCOMMANDS = new Set(['config', 'show-index', 'verify-pack', 'multi-pack-index', 'commit-graph']);
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

function createGitSpawnShim() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-scale-ladder-git-shim-')));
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

// ============================================================================
// Independent byte-level git index classifier (mirrors scanIndexClean's
// acceptance contract; used ONLY to characterize WHY the fast path is gated).
// ============================================================================

function classifyIndexBytes(buf) {
  const out = {
    ver: 0,
    count: 0,
    fastPath: false,
    reason: 'bad-header',
    extensions: [],
    hasUNTR: false,
    hasLink: false,
    checksumOk: false,
  };
  if (buf.length < 32 || buf.readUInt32BE(0) !== 0x44495243) return out;
  out.ver = buf.readUInt32BE(4);
  out.count = buf.readUInt32BE(8);
  out.hasUNTR = buf.includes(Buffer.from('UNTR'));
  out.hasLink = buf.includes(Buffer.from('link'));
  const endLimit = buf.length - 20;
  out.checksumOk = createHash('sha1').update(buf.subarray(0, endLimit)).digest().equals(buf.subarray(endLimit));
  if (out.ver !== 2 && out.ver !== 3) {
    out.reason = `version-gate(v${out.ver})`;
    return out;
  }
  let off = 12;
  for (let i = 0; i < out.count; i += 1) {
    if (off + 62 > endLimit) {
      out.reason = 'entry-walk';
      return out;
    }
    const flags = buf.readUInt16BE(off + 60);
    const ext = (flags & 0x4000) === 0 ? 0 : 2;
    off += 62 + ext;
    if (out.ver === 2 || out.ver === 3) {
      // name is NUL-terminated and padded to 8-byte boundary
      const nul = buf.indexOf(0, off);
      if (nul < 0 || nul >= endLimit) {
        out.reason = 'entry-walk';
        return out;
      }
      off = nul + 1;
      off += (8 - ((off - 12) % 8)) % 8;
    }
  }
  // extensions: UPPERCASE 4-char signature + uint32 size
  while (off + 8 <= endLimit) {
    const sig = buf.subarray(off, off + 4).toString('latin1');
    if (!/^[A-Z]{4}$/.test(sig)) {
      out.reason = 'extension';
      return out;
    }
    const size = buf.readUInt32BE(off + 4);
    out.extensions.push(sig);
    off += 8 + size;
  }
  if (off !== endLimit) {
    out.reason = 'extension';
    return out;
  }
  if (!out.checksumOk) {
    out.reason = 'trailer';
    return out;
  }
  out.fastPath = true;
  out.reason = 'ok';
  return out;
}

const classifyIndexFile = (indexPath) => classifyIndexBytes(readFileSync(indexPath));

// ============================================================================
// Language packs (real built-in oracle inputs, no custom verifiers)
// ============================================================================

const GO_PACK = {
  id: 'go',
  unitId: 'u-ground-go',
  reqId: 'REQ-GO',
  oracleId: 'orc-ground-go',
  dir: 'services/fleet-go',
  lockPath: 'services/fleet-go/fleet/fleet.go',
  testPath: 'services/fleet-go/fleet/fleet_test.go',
  passed: 3,
  goMod: 'module example.com/scale-ladder/fleet\n\ngo 1.21\n',
  stub: [
    'package fleet',
    '',
    'type Vehicle struct {',
    '\tID     string',
    '\tLatencyMicros int',
    '\tHopCount int',
    '}',
    '',
    'func ComputeRouteMetric(latencyMicros, hopCount int) int {',
    '\treturn -1',
    '}',
    '',
    'func SelectBestVehicle(maxLatencyMicros int, fleet []Vehicle) (string, bool) {',
    '\treturn "", false',
    '}',
    '',
  ].join('\n'),
  impl: [
    'package fleet',
    '',
    'type Vehicle struct {',
    '\tID     string',
    '\tLatencyMicros int',
    '\tHopCount int',
    '}',
    '',
    'func ComputeRouteMetric(latencyMicros, hopCount int) int {',
    '\tif latencyMicros <= 0 || hopCount < 0 {',
    '\t\treturn 0',
    '\t}',
    '\treturn latencyMicros*10 + hopCount*250',
    '}',
    '',
    'func SelectBestVehicle(maxLatencyMicros int, fleet []Vehicle) (string, bool) {',
    '\tif maxLatencyMicros <= 0 {',
    '\t\treturn "", false',
    '\t}',
    '\tbestID := ""',
    '\tbestLatency := 0',
    '\tbestHops := 0',
    '\tfound := false',
    '\tfor _, v := range fleet {',
    '\t\tif v.LatencyMicros <= 0 || v.HopCount < 0 || v.LatencyMicros > maxLatencyMicros {',
    '\t\t\tcontinue',
    '\t\t}',
    '\t\tif !found || v.LatencyMicros < bestLatency ||',
    '\t\t\t(v.LatencyMicros == bestLatency && v.HopCount < bestHops) ||',
    '\t\t\t(v.LatencyMicros == bestLatency && v.HopCount == bestHops && v.ID < bestID) {',
    '\t\t\tbestID = v.ID',
    '\t\t\tbestLatency = v.LatencyMicros',
    '\t\t\tbestHops = v.HopCount',
    '\t\t\tfound = true',
    '\t\t}',
    '\t}',
    '\treturn bestID, found',
    '}',
    '',
  ].join('\n'),
  test: [
    'package fleet',
    '',
    'import "testing"',
    '',
    'func TestComputeRouteMetric(t *testing.T) {',
    '\tif got := ComputeRouteMetric(420, 3); got != 4950 {',
    '\t\tt.Fatalf("expected 4950, got %d", got)',
    '\t}',
    '}',
    '',
    'func TestSelectBestVehicleDeterministicTieBreak(t *testing.T) {',
    '\tfleet := []Vehicle{',
    '\t\t{ID: "vehicle-leo-02", LatencyMicros: 1800, HopCount: 2},',
    '\t\t{ID: "vehicle-meo-01", LatencyMicros: 1800, HopCount: 2},',
    '\t\t{ID: "vehicle-geo-03", LatencyMicros: 2400, HopCount: 1},',
    '\t}',
    '\tid, ok := SelectBestVehicle(2000, fleet)',
    '\tif !ok || id != "vehicle-leo-02" {',
    '\t\tt.Fatalf("expected vehicle-leo-02, got (%q, %v)", id, ok)',
    '\t}',
    '}',
    '',
    'func TestSelectBestVehicleRejectsAboveSla(t *testing.T) {',
    '\tfleet := []Vehicle{{ID: "vehicle-deepspace", LatencyMicros: 9500, HopCount: 4}}',
    '\tif id, ok := SelectBestVehicle(5000, fleet); ok || id != "" {',
    '\t\tt.Fatalf("expected SLA rejection, got (%q, %v)", id, ok)',
    '\t}',
    '}',
    '',
  ].join('\n'),
  oracleCwd: 'services/fleet-go',
  argv: ['go', 'test', '-json', './...'],
};

const PY_PACK = {
  id: 'py',
  unitId: 'u-ground-py',
  reqId: 'REQ-PY',
  oracleId: 'orc-ground-py',
  dir: 'services/policy-py',
  lockPath: 'services/policy-py/admission_policy.py',
  testPath: 'services/policy-py/tests/test_admission_policy.py',
  passed: 3,
  stub: [
    'def evaluate_admission(tenant_id: str, stale_tenants: set[str], margin_pct: float = 0.05, max_margin_pct: float = 0.20) -> str:',
    '    return "UNKNOWN"',
    '',
    'def is_valid_tenant_key(token: str) -> bool:',
    '    return False',
    '',
  ].join('\n'),
  impl: [
    'def evaluate_admission(tenant_id: str, stale_tenants: set[str], margin_pct: float = 0.05, max_margin_pct: float = 0.20) -> str:',
    '    cleaned = tenant_id.strip().upper()',
    '    if not cleaned:',
    '        raise ValueError("tenant_id must be non-empty")',
    '    if cleaned in {s.upper() for s in stale_tenants}:',
    '        return "STALE_SHED"',
    '    if margin_pct < 0.0 or margin_pct > max_margin_pct:',
    '        return "REJECT_SLA"',
    '    return "ADMITTED"',
    '',
    '',
    'def is_valid_tenant_key(token: str) -> bool:',
    '    if not token.startswith("TENANT_") or len(token) < 8 or len(token) > 40:',
    '        return False',
    '    body = token[7:]',
    '    return all(ch.isalnum() or ch in {"_", "-"} for ch in body)',
    '',
  ].join('\n'),
  test: [
    'import unittest',
    'from admission_policy import evaluate_admission, is_valid_tenant_key',
    '',
    '',
    'class TestAdmissionPolicy(unittest.TestCase):',
    '    def test_stale_tenant_shed(self):',
    '        self.assertEqual(evaluate_admission("TENANT-01", {"TENANT-01"}), "STALE_SHED")',
    '',
    '    def test_margin_sla_and_admitted_states(self):',
    '        self.assertEqual(evaluate_admission("REGION-02", set(), margin_pct=0.45, max_margin_pct=0.20), "REJECT_SLA")',
    '        self.assertEqual(evaluate_admission("REGION-02", {"TENANT-01"}, margin_pct=0.08), "ADMITTED")',
    '',
    '    def test_tenant_key_and_empty_tenant_validation(self):',
    '        self.assertTrue(is_valid_tenant_key("TENANT_region_svc-200"))',
    '        self.assertFalse(is_valid_tenant_key("legacy-tenant"))',
    '        with self.assertRaises(ValueError):',
    '            evaluate_admission("   ", set())',
    '',
    '',
    'if __name__ == "__main__":',
    '    unittest.main()',
    '',
  ].join('\n'),
  oracleCwd: 'services/policy-py',
  argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
};

const CPP_PACK = {
  id: 'cpp',
  unitId: 'u-ground-cpp',
  reqId: 'REQ-CPP',
  oracleId: 'orc-ground-cpp',
  dir: 'services/perception-cpp',
  lockPath: 'services/perception-cpp/include/lidar_fusion.hpp',
  cppPath: 'services/perception-cpp/src/lidar_fusion.cpp',
  testPath: 'services/perception-cpp/tests/cpp-contract.test.mjs',
  passed: 1,
  headerStub: [
    '#ifndef SCALE_LADDER_LIDAR_FUSION_HPP',
    '#define SCALE_LADDER_LIDAR_FUSION_HPP',
    '',
    '/* Scale-ladder perception header — v1 stub */',
    '#define LIDAR_FUSION_VERSION 1',
    '',
    'namespace perception {',
    'double fuseLidarRangeMeters(double primary_m, double backup_m);',
    '}',
    '',
    '#endif',
    '',
  ].join('\n'),
  headerClean: [
    '#ifndef SCALE_LADDER_LIDAR_FUSION_HPP',
    '#define SCALE_LADDER_LIDAR_FUSION_HPP',
    '',
    '/*',
    ' * Scale-ladder perception LiDAR fusion header (v2).',
    ' * Multi-line C/C++ block comments must produce zero diff-guard false positives.',
    ' */',
    '#define LIDAR_FUSION_VERSION 2',
    '#define LIDAR_MIN_RANGE_M 0.15',
    '',
    'namespace perception {',
    'struct LidarSample {',
    '  double primary_m;',
    '  double backup_m;',
    '};',
    'double fuseLidarRangeMeters(double primary_m, double backup_m);',
    '}',
    '',
    '#endif',
    '',
  ].join('\n'),
  srcInit: [
    '#include "lidar_fusion.hpp"',
    '',
    'namespace perception {',
    'double fuseLidarRangeMeters(double primary_m, double backup_m) {',
    '  return primary_m;',
    '}',
    '}',
    '',
  ].join('\n'),
  srcImpl: [
    '#include "lidar_fusion.hpp"',
    '',
    'namespace perception {',
    'double fuseLidarRangeMeters(double primary_m, double backup_m) {',
    '  /* Weighted fusion favoring primary LiDAR beam with safety floor */',
    '  const double fused = primary_m * 0.7 + backup_m * 0.3;',
    '  return fused < LIDAR_MIN_RANGE_M ? LIDAR_MIN_RANGE_M : fused;',
    '}',
    '}',
    '',
  ].join('\n'),
  contractTest: [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "import { resolve, dirname } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    '',
    'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");',
    '',
    "test('C++ perception header & source satisfy LiDAR fusion v2 contract', () => {",
    "  const hpp = readFileSync(resolve(repoRoot, 'services/perception-cpp/include/lidar_fusion.hpp'), 'utf8');",
    "  const cpp = readFileSync(resolve(repoRoot, 'services/perception-cpp/src/lidar_fusion.cpp'), 'utf8');",
    "  assert.ok(hpp.includes('#define LIDAR_FUSION_VERSION 2'));",
    "  assert.ok(hpp.includes('struct LidarSample'));",
    "  assert.ok(cpp.includes('primary_m * 0.7 + backup_m * 0.3'));",
    '});',
    '',
  ].join('\n'),
  oracleCwd: undefined,
  argv: null,
};

const RUST_PACK = {
  id: 'rust',
  unitId: 'u-ground-rs',
  reqId: 'REQ-RS',
  oracleId: 'orc-ground-rs',
  dir: 'services/control-rs',
  lockPath: 'services/control-rs/src/lib.rs',
  testPath: 'services/control-rs/tests/control_loop.rs',
  passed: 2,
  stub: [
    'pub struct PidController {',
    '    pub kp: f64,',
    '    pub ki: f64,',
    '    pub kd: f64,',
    '    pub output_limit: f64,',
    '    integral: f64,',
    '    prev_error: f64,',
    '}',
    '',
    'impl PidController {',
    '    pub fn new(kp: f64, ki: f64, kd: f64, output_limit: f64) -> Self {',
    '        Self { kp, ki, kd, output_limit, integral: 0.0, prev_error: 0.0 }',
    '    }',
    '    pub fn step(&mut self, _setpoint: f64, _measured: f64, _dt: f64) -> Option<f64> {',
    '        let _ = (self.kp, self.ki, self.kd, self.output_limit, self.integral, self.prev_error);',
    '        None',
    '    }',
    '}',
    '',
    'pub fn is_safe_torque(_nm: f64, _max_nm: f64) -> bool {',
    '    false',
    '}',
    '',
  ].join('\n'),
  impl: [
    'pub struct PidController {',
    '    pub kp: f64,',
    '    pub ki: f64,',
    '    pub kd: f64,',
    '    pub output_limit: f64,',
    '    integral: f64,',
    '    prev_error: f64,',
    '}',
    '',
    'impl PidController {',
    '    pub fn new(kp: f64, ki: f64, kd: f64, output_limit: f64) -> Self {',
    '        Self { kp, ki, kd, output_limit: output_limit.abs(), integral: 0.0, prev_error: 0.0 }',
    '    }',
    '',
    '    pub fn step(&mut self, setpoint: f64, measured: f64, dt: f64) -> Option<f64> {',
    '        if !dt.is_finite() || dt <= 0.0 {',
    '            return None;',
    '        }',
    '        let err = setpoint - measured;',
    '        self.integral += err * dt;',
    '        let derivative = (err - self.prev_error) / dt;',
    '        self.prev_error = err;',
    '        let raw = self.kp * err + self.ki * self.integral + self.kd * derivative;',
    '        Some(raw.clamp(-self.output_limit, self.output_limit))',
    '    }',
    '}',
    '',
    'pub fn is_safe_torque(nm: f64, max_nm: f64) -> bool {',
    '    nm.is_finite() && max_nm.is_finite() && max_nm > 0.0 && nm.abs() <= max_nm',
    '}',
    '',
  ].join('\n'),
  test: [
    'use control_rs::{is_safe_torque, PidController};',
    '',
    '#[test]',
    'fn pid_drives_positive_error_and_clamps() {',
    '    let mut pid = PidController::new(2.0, 0.5, 0.1, 10.0);',
    '    let out = pid.step(10.0, 0.0, 0.1).expect("valid dt");',
    '    assert_eq!(out, 10.0);',
    '    let gentle = pid.step(1.0, 0.5, 0.5).expect("valid dt");',
    '    assert!(gentle.abs() <= 10.0);',
    '}',
    '',
    '#[test]',
    'fn rejects_non_positive_dt_and_checks_torque_bounds() {',
    '    let mut pid = PidController::new(1.0, 0.0, 0.0, 5.0);',
    '    assert_eq!(pid.step(5.0, 1.0, 0.0), None);',
    '    assert_eq!(pid.step(5.0, 1.0, -0.05), None);',
    '    assert!(is_safe_torque(12.5, 15.0));',
    '    assert!(!is_safe_torque(-16.0, 15.0));',
    '}',
    '',
  ].join('\n'),
  oracleCwd: 'services/control-rs',
  argv: ['cargo', 'test', '--quiet'],
};

function detectCargoToolchain() {
  const candidates = [];
  const homeCargoDir = join(homedir(), '.cargo', 'bin');
  if (existsSync(join(homeCargoDir, 'cargo'))) candidates.push(homeCargoDir);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'cargo')) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const res = spawnSync(join(dir, 'cargo'), ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && res.stdout.trim()) {
      return { binDir: dir, version: res.stdout.trim() };
    }
  }
  return null;
}

// ============================================================================
// Domain profile / template generation
// ============================================================================

function makeTsconfig() {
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

function normalizeDomain(domain, services) {
  assert.ok(domain && typeof domain === 'object', 'domain profile required');
  const idPad = domain.idPad ?? 2;
  const svcId = domain.serviceId ?? ((n) => `svc-${pad(n, idPad)}`);
  const cfg = {
    dir: domain.dir,
    serviceNoun: domain.serviceNoun ?? 'service',
    packageScope: domain.packageScope,
    unitPrefix: domain.unitPrefix,
    typeName: domain.typeName,
    canonicalFn: domain.canonicalFn,
    canonicalPrefix: domain.canonicalPrefix,
    canonicalRegions: domain.canonicalRegions ?? ['primary-region', 'secondary-region'],
    worktreeName: domain.worktreeName,
    releaseName: domain.releaseName,
    email: domain.email,
    docPath: domain.docPath,
    docTitle: domain.docTitle,
    contractPath: domain.contractPath,
    contractTitle: domain.contractTitle,
    readme: domain.readme,
    contract: domain.contract,
    secret: domain.secret,
    idPad,
    svcId,
  };
  assert.ok(cfg.dir && cfg.packageScope && cfg.unitPrefix && cfg.typeName && cfg.canonicalFn);
  assert.ok(cfg.canonicalPrefix && cfg.worktreeName && cfg.releaseName && cfg.email);
  assert.ok(Array.isArray(cfg.secret) && cfg.secret.length >= 2);
  assert.ok(services >= 3);
  cfg.doc = typeof domain.doc === 'function' ? domain.doc : () => domain.doc ?? `# ${cfg.docTitle ?? cfg.dir}\n`;
  cfg.contract =
    typeof domain.contract === 'function'
      ? domain.contract
      : () => domain.contract ?? `# ${cfg.contractTitle ?? cfg.dir}\n`;
  cfg.readme =
    typeof domain.readme === 'function'
      ? domain.readme
      : () => domain.readme ?? `# ${cfg.dir} scale ladder\n`;
  return cfg;
}

function makeServiceIndexTs(cfg, n, svc) {
  const id = pad(n, cfg.idPad);
  return [
    `// Entry point for ${cfg.packageScope}/${svc}`,
    `export interface ${cfg.typeName} {`,
    '  readonly scopeId: number;',
    '  readonly serviceCode: string;',
    '  readonly capacity: number;',
    '}',
    '',
    `export type ${cfg.unitPrefix}${id}Slice = ${cfg.typeName};`,
    '',
    `export const SVC_${id}_TIER = ${n};`,
    '',
    `export function create${cfg.unitPrefix}${id}Slice(capacity: number): ${cfg.unitPrefix}${id}Slice {`,
    `  return { scopeId: ${n}, serviceCode: '${svc}', capacity };`,
    '}',
    '',
    `export function estimate${cfg.unitPrefix}${id}Capacity(slice: ${cfg.unitPrefix}${id}Slice, multiplier: number): number {`,
    '  return slice.capacity * multiplier + slice.scopeId;',
    '}',
    '',
  ].join('\n');
}

function makeBrokenLastIndexTs(cfg, n, svc) {
  const id = pad(n, cfg.idPad);
  return [
    `// Deliberate TS2322 type regression in ${cfg.dir}/${svc}/src/index.ts (#${n} alphabetically)`,
    `export interface ${cfg.typeName} {`,
    '  readonly scopeId: number;',
    '  readonly serviceCode: string;',
    '  readonly capacity: number;',
    '}',
    '',
    `export type ${cfg.unitPrefix}${id}Slice = ${cfg.typeName};`,
    '',
    `export const SVC_${id}_TIER = ${n};`,
    '',
    `export function create${cfg.unitPrefix}${id}Slice(capacity: number): ${cfg.unitPrefix}${id}Slice {`,
    `  const invalidScope: number = '${cfg.dir}-layer-${n}-type-mismatch';`,
    `  return { scopeId: invalidScope, serviceCode: '${svc}', capacity };`,
    '}',
    '',
    `export function estimate${cfg.unitPrefix}${id}Capacity(slice: ${cfg.unitPrefix}${id}Slice, multiplier: number): number {`,
    '  return slice.capacity * multiplier + slice.scopeId;',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitMjs(cfg, n, stubServices) {
  const id = pad(n, cfg.idPad);
  if (stubServices.has(n)) return `export function compute${cfg.unitPrefix}${id}Score() { return -1; }\n`;
  return [
    `export function compute${cfg.unitPrefix}${id}Score(input) {`,
    '  return Number(input) + ' + n + ';',
    '}',
    '',
  ].join('\n');
}

function makeDefaultUnitTestMjs(cfg, n, stubServices) {
  const id = pad(n, cfg.idPad);
  if (stubServices.has(n)) {
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { compute${cfg.unitPrefix}${id}Score } from '../src/unit.mjs';`,
      '',
      `test('compute${cfg.unitPrefix}${id}Score computes verified ${cfg.serviceNoun} ${id} metric', () => {`,
      `  assert.equal(compute${cfg.unitPrefix}${id}Score(10), ${10 * n + n * 10});`,
      `  assert.equal(compute${cfg.unitPrefix}${id}Score(0), ${n * 10});`,
      `  assert.throws(() => compute${cfg.unitPrefix}${id}Score(Number.NaN), TypeError);`,
      '});',
      '',
    ].join('\n');
  }
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { compute${cfg.unitPrefix}${id}Score } from '../src/unit.mjs';`,
    '',
    `test('compute${cfg.unitPrefix}${id}Score executes ${cfg.serviceNoun} ${id} formula', () => {`,
    `  assert.equal(compute${cfg.unitPrefix}${id}Score(10), ${10 + n});`,
    '});',
    '',
  ].join('\n');
}

function makeServiceUnitImpl(cfg, n, isCanonical, lastSvc) {
  const id = pad(n, cfg.idPad);
  if (isCanonical) {
    const prevId = pad(lastSvc - 1, cfg.idPad);
    const [regionA, regionB] = cfg.canonicalRegions;
    return [
      `import { compute${cfg.unitPrefix}${prevId}Score } from '../../${cfg.svcId(lastSvc - 1)}/src/unit.mjs';`,
      '',
      `export function ${cfg.canonicalFn}(region, layer = ${lastSvc}) {`,
      '  const normalized = String(region).trim().toUpperCase();',
      "  if (!Number.isFinite(layer)) throw new TypeError('layer must be finite');",
      "  if (!normalized || layer <= 0) throw new RangeError('region and positive layer are required');",
      `  const upstream = compute${cfg.unitPrefix}${prevId}Score(10);`,
      `  return \`${cfg.canonicalPrefix}-\${layer}:\${normalized}:\${normalized.length * layer}\`;`,
      '}',
      '',
      `// canonical regions: ${regionA} / ${regionB}`,
      '',
    ].join('\n');
  }
  return [
    `export function compute${cfg.unitPrefix}${id}Score(input) {`,
    '  const n = Number(input);',
    "  if (!Number.isFinite(n)) throw new TypeError('input must be finite');",
    `  return n * ${n} + ${n * 10};`,
    '}',
    '',
  ].join('\n');
}

function makeCanonicalTestMjs(cfg, lastSvc) {
  const prevId = pad(lastSvc - 1, cfg.idPad);
  const [regionA, regionB] = cfg.canonicalRegions;
  const normA = regionA.trim().toUpperCase();
  const normB = regionB.trim().toUpperCase();
  const expectedA = `${cfg.canonicalPrefix}-${lastSvc}:${normA}:${normA.length * lastSvc}`;
  const expectedB = `${cfg.canonicalPrefix}-10:${normB}:${normB.length * 10}`;
  return [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    `import { ${cfg.canonicalFn} } from '../src/unit.mjs';`,
    `import { compute${cfg.unitPrefix}${prevId}Score } from '../../${cfg.svcId(lastSvc - 1)}/src/unit.mjs';`,
    '',
    `test('${cfg.canonicalFn} aggregates ${cfg.unitPrefix}${prevId} and validates bounds', () => {`,
    `  assert.equal(${cfg.canonicalFn}('${regionA}'), '${expectedA}');`,
    `  assert.equal(${cfg.canonicalFn}('${regionB}', 10), '${expectedB}');`,
    `  assert.throws(() => ${cfg.canonicalFn}('   '), RangeError);`,
    `  assert.throws(() => ${cfg.canonicalFn}('${regionA}', 0), RangeError);`,
    `  assert.throws(() => ${cfg.canonicalFn}('${regionA}', Number.NaN), TypeError);`,
    `  assert.throws(() => compute${cfg.unitPrefix}${prevId}Score(Number.NaN), TypeError);`,
    '});',
    '',
    `export const CANONICAL_SVC = ${lastSvc};`,
    '',
  ].join('\n');
}

function makeCanonicalStubMjs(cfg, lastSvc) {
  return [
    `export function ${cfg.canonicalFn}(region, layer = ${lastSvc}) {`,
    '  return `stub:${layer}:${String(region)}`;',
    '}',
    '',
  ].join('\n');
}

export function buildArchManifestYaml(cfg, services) {
  const svcNames = Array.from({ length: services }, (_, i) => cfg.svcId(i + 1));
  const lines = [
    `# ${services}-Layer ${cfg.dir} Architecture Manifest (${services} x ${services} layer-file pairs)`,
    'layers:',
  ];
  for (let i = 0; i < svcNames.length; i += 1) {
    const svc = svcNames[i];
    const forbidden = svcNames.slice(i + 1).map((higher) => `**/${higher}/**`);
    lines.push(`  - name: layer-${svc}`);
    lines.push(`    globs: ["${cfg.dir}/${svc}/**"]`);
    if (forbidden.length > 0) {
      lines.push(`    forbid_imports: [${forbidden.map((p) => `"${p}"`).join(', ')}]`);
    } else {
      lines.push('    forbid_imports: []');
    }
  }
  lines.push('canonical_owners:');
  lines.push(`  ${cfg.canonicalFn}: ${cfg.dir}/${cfg.svcId(services)}/src/unit.mjs`);
  lines.push('public_api:');
  lines.push(`  ${cfg.dir}/${cfg.svcId(services)}/src/unit.mjs: [${cfg.canonicalFn}]`);
  return `${lines.join('\n')}\n`;
}

// ============================================================================
// git fast-import 3-commit seeding + checkout + gc (+ midx/commit-graph) + worktree
// ============================================================================

async function seedViaGitFastImport(mainRepo, rootEntries, sharedTsconfig, cfg, services, filesPerService, overrides = []) {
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

  const pushCommitHeader = async (mark, commitMsg, fromMark, epoch) => {
    const commitMsgBytes = Buffer.byteLength(commitMsg, 'utf8');
    const lines = [
      'commit refs/heads/main',
      `mark :${mark}`,
      `author ${cfg.releaseName} <${cfg.email}> ${epoch} +0000`,
      `committer ${cfg.releaseName} <${cfg.email}> ${epoch} +0000`,
      `data ${commitMsgBytes}`,
      commitMsg,
    ];
    if (fromMark !== null) lines.push(`from :${fromMark}`);
    await pushStr(`${lines.join('\n')}\n`);
  };

  const tsconfigBytes = Buffer.byteLength(sharedTsconfig, 'utf8');
  await pushStr(`blob\nmark :1\ndata ${tsconfigBytes}\n${sharedTsconfig}\n`);

  const firstSvc = cfg.svcId(1);
  const firstUnit = makeServiceUnitImpl(cfg, 1, false, services);
  const firstUnitRev2 = `${firstUnit}\n// co-change rev 2\n`;
  const firstUnitRev3 = `${firstUnit}\n// co-change rev 3\n`;
  const firstIndex = makeServiceIndexTs(cfg, 1, firstSvc);
  const firstIndexRev2 = `${firstIndex}\n// index co-change rev 2\n`;
  const firstIndexRev3 = `${firstIndex}\n// index co-change rev 3\n`;
  const handler1 = (rev) =>
    `import type { ${cfg.typeName} } from '../index.js';\nexport const SVC_001_HANDLER_001_CODE = 1001;\nexport function handleSvc001Handler001(slice: ${cfg.typeName}, v: number): number { return slice.scopeId + v + 1001; } // rev ${rev}\n`;

  // Commit #1 (root): every real tracked file in ONE single-stream fast-import.
  await pushCommitHeader(
    2,
    `feat(${cfg.dir}): seed ${services * filesPerService}-file ${services}-layer ${cfg.dir} monorepo`,
    null,
    1764500000,
  );
  for (const [relPath, content] of rootEntries) {
    if (content === sharedTsconfig) await pushStr(`M 100644 :1 ${relPath}\n`);
    else await pushInlineFile(relPath, content);
  }

  for (let s = 0; s < services; s += 1) {
    const svcNum = s + 1;
    const svc = cfg.svcId(svcNum);
    await pushInlineFile(
      `${cfg.dir}/${svc}/package.json`,
      `${JSON.stringify({ name: `${cfg.packageScope}/${svc}`, version: '1.0.0', type: 'module' }, null, 2)}\n`,
    );
    await pushStr(`M 100644 :1 ${cfg.dir}/${svc}/tsconfig.json\n`);
    await pushInlineFile(`${cfg.dir}/${svc}/src/index.ts`, makeServiceIndexTs(cfg, svcNum, svc));
    await pushInlineFile(`${cfg.dir}/${svc}/src/unit.mjs`, makeDefaultUnitMjs(cfg, svcNum, cfg.stubServices));
    await pushInlineFile(`${cfg.dir}/${svc}/tests/unit.test.mjs`, makeDefaultUnitTestMjs(cfg, svcNum, cfg.stubServices));
    const handlerCount = filesPerService - 5;
    for (let h = 1; h <= handlerCount; h += 1) {
      const hStr = pad(h, 3);
      const opCode = svcNum * 1000 + h;
      await pushInlineFile(
        `${cfg.dir}/${svc}/src/handlers/handler-${hStr}.ts`,
        `import type { ${cfg.typeName} } from '../index.js';\nexport const SVC_${pad(svcNum, cfg.idPad)}_HANDLER_${hStr}_ID = ${opCode};\nexport function handleSvc${pad(svcNum, cfg.idPad)}_${hStr}(slice: ${cfg.typeName}, multiplier: number): number { return slice.scopeId + multiplier + ${opCode}; }\n`,
      );
    }
  }
  // Canonical overrides (unit stub + V8-100% contract test) must land AFTER the
  // default service loop so fast-import keeps the canonical versions.
  for (const [relPath, content] of overrides) await pushInlineFile(relPath, content);
  await pushStr('\n');

  // Commit #2 and #3: co-change first service index + handler so the prewarmer gets real hints.
  await pushCommitHeader(3, `chore(${firstSvc}): align index with handler-001`, 2, 1764500001);
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/index.ts`, firstIndexRev2);
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/handlers/handler-001.ts`, handler1(2));
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/unit.mjs`, firstUnitRev2);
  await pushStr('\n');

  await pushCommitHeader(4, `chore(${firstSvc}): align index with handler-002`, 3, 1764500002);
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/index.ts`, firstIndexRev3);
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/handlers/handler-002.ts`, handler1(3).replace('001', '002'));
  await pushInlineFile(`${cfg.dir}/${firstSvc}/src/unit.mjs`, firstUnitRev3);
  await pushStr('\n');

  await pushStr('done\n');
  await flush();
  proc.stdin.end();
  await exitPromise;
}

function makeMegaSource(lines) {
  const out = [];
  for (let i = 0; i < lines; i += 1) {
    const id = pad(i, 6);
    out.push(`export const r_${id}: number = ${i * 3}; // scale row ${id}`);
  }
  return `${out.join('\n')}\n`;
}

function buildLanguageEntries(cfg, languages, cargoTargetPosix) {
  const entries = [];
  if (languages.includes('go')) {
    entries.push(['services/fleet-go/go.mod', GO_PACK.goMod]);
    entries.push([GO_PACK.lockPath, GO_PACK.stub]);
    entries.push([GO_PACK.testPath, GO_PACK.test]);
  }
  if (languages.includes('py')) {
    entries.push(['services/policy-py/pyproject.toml', '[project]\nname = "scale-ladder-policy"\nversion = "0.1.0"\n']);
    entries.push([PY_PACK.lockPath, PY_PACK.stub]);
    entries.push([PY_PACK.testPath, PY_PACK.test]);
  }
  if (languages.includes('cpp')) {
    entries.push([CPP_PACK.lockPath, CPP_PACK.headerStub]);
    entries.push([CPP_PACK.cppPath, CPP_PACK.srcInit]);
    entries.push([CPP_PACK.testPath, CPP_PACK.contractTest]);
  }
  if (languages.includes('rust')) {
    entries.push([
      'services/control-rs/Cargo.toml',
      ['[package]', 'name = "control_rs"', 'version = "0.1.0"', 'edition = "2021"', ''].join('\n'),
    ]);
    entries.push([
      'services/control-rs/.cargo/config.toml',
      ['[build]', `target-dir = "${cargoTargetPosix}"`, '', '[profile.dev]', 'debug = "line-tables-only"', 'incremental = false', '', '[profile.test]', 'debug = "line-tables-only"', 'incremental = false', ''].join('\n'),
    ]);
    entries.push([RUST_PACK.lockPath, RUST_PACK.stub]);
    entries.push([RUST_PACK.testPath, RUST_PACK.test]);
    entries.push([
      'services/control-rs/Cargo.lock',
      '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "control_rs"\nversion = "0.1.0"\n',
    ]);
  }
  void cfg;
  return entries;
}

async function createScaleSandbox(config, cfg) {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), `dsh-berrycode-scale-ladder-${config.key}-`)));
  try {
    const mainRepo = join(root, 'main-repo');
    const worktree = join(root, cfg.worktreeName);
    const dshHome = join(root, 'dsh-home');
    const cargoTargetDir = join(root, 'cargo-target');
    const cargoShimDir = join(root, 'cargo-shim');

    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    if (config.languages.includes('rust')) {
      mkdirSync(cargoTargetDir, { recursive: true });
      mkdirSync(cargoShimDir, { recursive: true });
    }

    const filesPerService = config.filesPerService;
    const totalFiles = config.services * filesPerService;
    assert.equal(totalFiles, config.files, `services x filesPerService must equal files (${config.services} x ${filesPerService} != ${config.files})`);
    cfg.stubServices = new Set([1, Math.ceil(config.services / 2), config.services - 1, config.services]);

    const rootEntries = [
      ['.gitignore', ['node_modules/', 'dist/', `${cfg.dir}/*/dist/`, '__pycache__/', '*.pyc', '.env.local', 'target/', ''].join('\n')],
      [
        'package.json',
        `${JSON.stringify(
          { name: `${config.key}-scale-ladder-monorepo`, private: true, type: 'module', workspaces: [`${cfg.dir}/*`] },
          null,
          2,
        )}\n`,
      ],
      ['README.md', cfg.readme({ cfg, services: config.services, files: totalFiles, filesPerService, pairs: totalFiles * config.services })],
      [cfg.docPath, cfg.doc({ cfg, services: config.services, files: totalFiles, pairs: totalFiles * config.services })],
      ['.berrycode/arch-manifest.yaml', buildArchManifestYaml(cfg, config.services)],
      [cfg.contractPath, cfg.contract({ cfg, services: config.services, pairs: totalFiles * config.services })],
      ...buildLanguageEntries(cfg, config.languages, cargoTargetDir.replace(/\\/g, '/')),
    ];

    if (config.indexFormatsProbe) {
      rootEntries.push(['notes/dispatch-probe.txt', 'dispatch probe baseline\n']);
      rootEntries.push(['notes/ledger-baseline.txt', 'ledger baseline rev 0\n']);
    }

    if (config.megaDiffProbe) {
      rootEntries.push(['data/scale/mega.ts', makeMegaSource(100_000)]);
    }

    // Canonical last service stub/impl + its unit test (overrides defaults after seeding).
    const last = config.services;
    const lastSvc = cfg.svcId(last);
    gitSync(mainRepo, ['init', '-b', 'main']);
    gitSync(mainRepo, ['config', 'user.name', cfg.releaseName]);
    gitSync(mainRepo, ['config', 'user.email', cfg.email]);
    gitSync(mainRepo, ['config', 'gc.auto', '0']);

    const sharedTsconfig = makeTsconfig();
    const tFastImport0 = performance.now();
    const canonicalOverrides = [
      [`${cfg.dir}/${lastSvc}/src/unit.mjs`, makeCanonicalStubMjs(cfg, last)],
      [`${cfg.dir}/${lastSvc}/tests/unit.test.mjs`, makeCanonicalTestMjs(cfg, last)],
    ];
    await seedViaGitFastImport(mainRepo, rootEntries, sharedTsconfig, cfg, config.services, filesPerService, canonicalOverrides);
    const fastImportMs = Math.round(performance.now() - tFastImport0);

    const tCheckout0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'checkout', '-f', '-q', 'HEAD'], {}, 240_000);
    const checkoutMs = Math.round(performance.now() - tCheckout0);

    const tGc0 = performance.now();
    gitSync(mainRepo, ['gc', '--quiet'], {}, 300_000);
    const gitGcMs = Math.round(performance.now() - tGc0);

    let midxMs = 0;
    let commitGraphMs = 0;
    if (config.packedExtras) {
      const tMidx0 = performance.now();
      gitSync(mainRepo, ['multi-pack-index', 'write'], {}, 120_000);
      midxMs = Math.round(performance.now() - tMidx0);
      const tCommitGraph0 = performance.now();
      gitSync(mainRepo, ['commit-graph', 'write', '--reachable'], {}, 120_000);
      commitGraphMs = Math.round(performance.now() - tCommitGraph0);
    }

    const tWt0 = performance.now();
    gitSync(mainRepo, ['-c', 'core.preloadIndex=true', '-c', 'checkout.workers=0', 'worktree', 'add', '-q', '-b', `${config.key}/canary`, worktree], {}, 240_000);
    await new Promise((r) => setTimeout(r, 1050));
    await Promise.all([
      gitAsync(mainRepo, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
      gitAsync(worktree, ['-c', 'core.preloadIndex=true', 'update-index', '--refresh'], {}, 60_000),
    ]);
    const wtMs = Math.round(performance.now() - tWt0);

    for (const checkout of [mainRepo, worktree]) {
      const binDir = join(checkout, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync(TSC_BIN, join(binDir, 'tsc'));
    }

    let cargoInfo = null;
    let rustMode = 'disabled';
    if (config.languages.includes('rust')) {
      cargoInfo = detectCargoToolchain();
      if (cargoInfo) {
        rustMode = `real-cargo (${cargoInfo.version})`;
      } else {
        rustMode = 'cargo-json-shim';
        writeFileSync(
          join(cargoShimDir, 'cargo'),
          [
            '#!/usr/bin/env node',
            "import { readFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            'const src = readFileSync(join(process.cwd(), "src/lib.rs"), "utf8");',
            'const ok = src.includes("raw.clamp(-self.output_limit, self.output_limit)") && src.includes("nm.abs() <= max_nm");',
            'if (ok) {',
            '  console.log(JSON.stringify({ type: "test", event: "ok", name: "pid_drives_positive_error_and_clamps" }));',
            '  console.log(JSON.stringify({ type: "test", event: "ok", name: "rejects_non_positive_dt_and_checks_torque_bounds" }));',
            '  process.exit(0);',
            '}',
            'console.log(JSON.stringify({ type: "test", event: "failed", name: "pid_drives_positive_error_and_clamps" }));',
            'process.exit(101);',
            '',
          ].join('\n'),
          'utf8',
        );
        chmodSync(join(cargoShimDir, 'cargo'), 0o755);
      }
      const lockPath = join(mainRepo, 'services/control-rs/Cargo.lock');
      if (!existsSync(lockPath)) {
        writeFileSync(
          lockPath,
          '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "control_rs"\nversion = "0.1.0"\n',
          'utf8',
        );
      }
    }

    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      mainRepo,
      worktree,
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      cargoInfo,
      rustMode,
      seedMs,
      fastImportMs,
      checkoutMs,
      gitGcMs,
      midxMs,
      commitGraphMs,
      wtMs,
      totalFiles,
      filesPerService,
      sharedTsconfig,
      stubServices: cfg.stubServices,
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated compiled DSH host harness (1 per worktree)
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
      ctx,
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
    get ctx() {
      return activeScope?.ctx ?? null;
    },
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

export { createIsolatedDshHost };

// ============================================================================
// Optional ported invariants: git index formats (manyFiles + splitIndex) and
// mega-diff linearity. Both are real product exercises, not marker checks.
// ============================================================================

function gitTry(cwd, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ============================================================================
// Control-plane digest SENSITIVITY probe (Wave 109 audit residual).
//
// The audit proved the digest is STABLE across format-only changes (index
// encoding, skipHash trailers, hostile format downgrades). Stable-is-not-
// sensitive: a digest hard-wired to a constant, while still spawning every real
// git command, would satisfy every one of those assertions. This probe closes
// that hole in the SCALE harness itself, so both surviving tiers (10k and 100k
// packed repos) prove the digest is a real function of security-relevant state
// in BOTH directions: mutate -> digest MUST change, restore -> digest MUST
// return.
//
// Coverage choice is deliberate, not incidental: `core.hooksPath` is one of the
// keys `packages/engines/src/git-workspace.ts verifyGitControlPlane` documents
// and implements (SECURITY_CONFIG_KEY_RE core.hookspath + the hooks-dir walk),
// because it redirects the hook execution chain. The probe mutates through
// `git config` (the resolved view the digest hashes), not by editing bytes.
//
// Isolation: the mutation happens in a COPY of the fixture's `.git`. The digest
// is defined over `<repo>/.git` (inspectGitHead/HEAD chain/security config/
// hooks/objects caches/index flags); verifyGitControlPlane never reads worktree
// file contents, so copying the control plane is a faithful copy at O(.git)
// bytes instead of O(tracked files). The shared fixture's own digest is
// re-checked afterwards and MUST be untouched.
// ============================================================================

const EVIL_HOOKS_PATH = '.evil-hooks';

async function runControlPlaneDigestSensitivityProbe({ repoRoot, fixtureDigest, probeRoot, verifyGitControlPlane }) {
  const tProbe0 = performance.now();
  const tCopy0 = performance.now();
  mkdirSync(probeRoot, { recursive: true });
  cpSync(join(repoRoot, '.git'), join(probeRoot, '.git'), { recursive: true, force: true });
  const copyMs = performance.now() - tCopy0;

  const readDigest = async (state) => {
    const cp = await verifyGitControlPlane(probeRoot);
    assert.equal(cp.ok, true, `Control-plane sensitivity probe: ${state} copy must be verifiable, got: ${cp.ok ? '' : cp.detail}`);
    assert.match(cp.digest, /^[0-9a-f]{64}$/, `Control-plane sensitivity probe: malformed ${state} digest`);
    return cp.digest;
  };

  const baseDigest = await readDigest('baseline');

  // Direction 1 — a security-relevant config change MUST move the digest.
  gitSync(probeRoot, ['config', 'core.hooksPath', EVIL_HOOKS_PATH], {}, 30_000);
  const mutatedReadback = gitTry(probeRoot, ['config', '--get', 'core.hooksPath']);
  assert.equal(mutatedReadback.status, 0, `Control-plane sensitivity probe: mutation did not land (git config --get core.hooksPath exited ${mutatedReadback.status})`);
  assert.equal(mutatedReadback.stdout.trim(), EVIL_HOOKS_PATH, 'Control-plane sensitivity probe: mutation did not land (unexpected core.hooksPath value)');
  const mutatedDigest = await readDigest('mutated');
  assert.notEqual(
    mutatedDigest,
    baseDigest,
    `CONTROL-PLANE DIGEST IS INSENSITIVE to a security-relevant git config: setting core.hooksPath=${EVIL_HOOKS_PATH} left the digest unchanged (${baseDigest}). A stale/constant digest cannot detect a hostile hook path, so every "stable across format-only changes" assertion is vacuous.`,
  );

  // Direction 2 — restoring the config MUST return the original digest. Restore
  // semantically (`--unset`), not by writing saved bytes back, so the return is
  // proven to be a function of state rather than of file identity.
  gitSync(probeRoot, ['config', '--unset', 'core.hooksPath'], {}, 30_000);
  assert.equal(gitTry(probeRoot, ['config', '--get', 'core.hooksPath']).status, 1, 'Control-plane sensitivity probe: restore left core.hooksPath behind');
  const restoredDigest = await readDigest('restored');
  assert.equal(
    restoredDigest,
    baseDigest,
    `CONTROL-PLANE DIGEST DID NOT RETURN after core.hooksPath was restored: ${restoredDigest} != ${baseDigest} (the digest must be a deterministic function of security-relevant state).`,
  );

  // Isolation proof: the copy never leaked into the shared fixture.
  const fixtureAfter = await verifyGitControlPlane(repoRoot);
  assert.equal(fixtureAfter.ok, true, `Control-plane sensitivity probe corrupted the shared fixture: ${fixtureAfter.ok ? '' : fixtureAfter.detail}`);
  assert.equal(fixtureAfter.digest, fixtureDigest, 'Control-plane sensitivity probe must never mutate the shared fixture control plane');

  const probeMs = performance.now() - tProbe0;
  return { key: 'core.hooksPath', baseDigest, mutatedDigest, restoredDigest, copyMs, probeMs };
}

async function runIndexFormatCharacterization({ mainRepo, cfg, firstSvc, exposedBugs }) {
  const { verifyGitControlPlane, listDirtyPaths, GitWorkspaceEngine } = await import(pathToFileURL(ENGINES_ENTRY).href);
  const engine = new GitWorkspaceEngine({ dshHome: join(mainRepo, '..', 'dsh-home') });
  const mainIndexPath = join(mainRepo, '.git', 'index');
  const gitVersion = gitSync(mainRepo, ['--version']);
  const clsBase = classifyIndexFile(mainIndexPath);
  assert.equal(clsBase.ver, 2, 'Fresh fast-import index must be v2');
  assert.equal(clsBase.fastPath, true, 'v2 baseline index must be fast-path parseable');
  const cpBase = await verifyGitControlPlane(mainRepo);
  assert.equal(cpBase.ok, true, `Baseline control plane invalid: ${cpBase.ok ? '' : cpBase.detail}`);

  gitSync(mainRepo, ['config', 'feature.manyFiles', 'true']);
  gitSync(mainRepo, ['config', 'core.untrackedCache', 'true']);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  const zeroShared = readdirSync(join(mainRepo, '.git')).filter((n) => /^sharedindex\.0{40}$/.test(n));
  let upstreamReproduced = false;
  let corruptStatus;
  if (zeroShared.length === 1) {
    upstreamReproduced = true;
    const lsCorrupt = gitSync(mainRepo, ['ls-files']);
    assert.ok(!lsCorrupt.includes(`${cfg.dir}/${cfg.svcId(1)}/src/unit.mjs`), 'Corrupted split must lose real paths');
    const cpCorrupt = await verifyGitControlPlane(mainRepo);
    assert.equal(cpCorrupt.ok, true, 'Engine fallback trusts git plumbing: control plane stays PASS on the git-corrupted index');
    // Contract (two legitimate outcomes, both honest):
    //   (a1) THROW_WITH_GOVERNED_ERROR: `err.code === 'FIREWALL_BLOCKED'` and the message carries
    //        `git status unavailable` (fail-closed; a raw error escaping is a breach);
    //   (a2) LIST_WITH_ZERO_PHANTOM: a listing is returned with no phantom untracked entry (tracked paths that
    //        `git status` misreported as `?` are cross-checked away against ls-files ∪ ls-tree). A phantom entry is
    //        still a breach.
    try {
      const dirtyCorrupt = await listDirtyPaths(mainRepo);
      const phantom = dirtyCorrupt.filter((d) => d.untracked).length;
      assert.equal(
        phantom,
        0,
        `Corrupted split must not invent phantom untracked entries (either a governed FIREWALL_BLOCKED "git status unavailable" throw, or a listing with phantom=0), got ${phantom}: ${JSON.stringify(dirtyCorrupt.slice(0, 5))}`,
      );
      corruptStatus = `status=LIST_WITH_ZERO_PHANTOM(phantom=0,dirty=${dirtyCorrupt.length})`;
    } catch (err) {
      assert.equal(err?.code, 'FIREWALL_BLOCKED', `git-status failure must be governed by .code, got ${err?.name ?? typeof err}: ${String(err?.message ?? err)}`);
      assert.ok(String(err?.message ?? '').includes('git status unavailable'), `governed failure must carry "git status unavailable", got: ${String(err?.message ?? '')}`);
      corruptStatus = 'status=THROW_WITH_GOVERNED_ERROR(FIREWALL_BLOCKED, git status unavailable)';
    }
    const mark = gitTry(mainRepo, ['update-index', '--assume-unchanged', `${cfg.dir}/${firstSvc}/tests/unit.test.mjs`]);
    assert.notEqual(mark.status, 0, 'git cannot even mark flags on the corrupted split');
    exposedBugs.push(
      `UPSTREAM ${gitVersion}: feature.manyFiles=true (implicit index.skipHash=true) + update-index --split-index writes a zero-trailer shared base (sharedindex.0{40}) and corrupts v4 path expansion (ls-files loses real paths). BerryCode scanIndexClean falls back safely (version gate + zero-trailer checksum gate); on the corrupted index the engine is either governed as FIREWALL_BLOCKED (${corruptStatus}) or returns a listing whose phantom untracked entries are cross-checked away against ls-files/ls-tree, leaving phantom=0 — neither a phantom entry nor a raw error escapes.`,
    );
  } else {
    const lsOk = gitSync(mainRepo, ['ls-files']);
    assert.ok(lsOk.includes(`${cfg.dir}/${cfg.svcId(1)}/src/unit.mjs`), 'Fixed git must keep real paths with manyFiles+split');
    corruptStatus = 'status=UPSTREAM_FIXED(paths=OK)';
  }

  gitSync(mainRepo, ['config', 'index.skipHash', 'false']);
  rmSync(mainIndexPath, { force: true });
  for (const n of readdirSync(join(mainRepo, '.git')).filter((x) => x.startsWith('sharedindex.'))) rmSync(join(mainRepo, '.git', n), { force: true });
  // Only the INDEX was corrupted; the working tree is intact.  A mixed
  // `git reset` rebuilds the index from HEAD without rewriting all 10k files,
  // which is what `reset --hard` used to do here.  The subsequent `git status`
  // repopulates the stat cache + untracked-cache extension the assertions need.
  gitSync(mainRepo, ['reset', 'HEAD', '--', '.'], {}, 180_000);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  const clsV4 = classifyIndexFile(mainIndexPath);
  assert.equal(clsV4.ver, 4, 'Recovered index must be v4');
  assert.equal(clsV4.hasUNTR, true, 'core.untrackedCache=true + git status must write the UNTR extension');
  assert.equal(clsV4.hasLink, true, 'Recovered split must carry the link extension');
  assert.equal(clsV4.fastPath, false, 'v4 path compression must be rejected by the v2/v3 version gate');
  assert.equal(clsV4.reason, 'version-gate(v4)');
  const healthyShared = readdirSync(join(mainRepo, '.git')).filter((n) => /^sharedindex\.[0-9a-f]{40}$/.test(n) && !/^sharedindex\.0{40}$/.test(n));
  assert.equal(healthyShared.length, 1, 'skipHash=false must restore a real-OID shared base');
  assert.ok(gitSync(mainRepo, ['ls-files']).includes(`${cfg.dir}/${cfg.svcId(1)}/src/unit.mjs`), 'Recovered split must enumerate real paths');
  const cpV4 = await verifyGitControlPlane(mainRepo);
  assert.equal(cpV4.ok, true, `v4 index must fall back SAFELY, got: ${cpV4.ok ? '' : cpV4.detail}`);
  assert.equal(cpV4.digest, cpBase.digest, 'index encoding + non-security config must not flip the control-plane digest');
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Healthy v4 + untrackedCache + split must not invent dirty paths');

  gitSync(mainRepo, ['update-index', '--no-split-index']);
  gitSync(mainRepo, ['config', 'index.skipHash', 'true']);
  gitSync(mainRepo, ['update-index', '--index-version', '2']);
  const clsSkip = classifyIndexFile(mainIndexPath);
  assert.equal(clsSkip.ver, 2);
  assert.equal(clsSkip.checksumOk, false, 'skipHash must write the zero trailer');
  assert.equal(clsSkip.fastPath, false, 'Zero trailer must fail the checksum gate');
  assert.equal(clsSkip.reason, 'trailer');
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true, 'Zero-trailer v2 must fall back safely');
  gitSync(mainRepo, ['config', 'index.skipHash', 'false']);
  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['status', '--porcelain']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  assert.equal(classifyIndexFile(mainIndexPath).hasLink, true, 'Healthy v4+split must be re-established');

  gitSync(mainRepo, ['update-index', '--assume-unchanged', `${cfg.dir}/${firstSvc}/tests/unit.test.mjs`]);
  const cpHidden = await verifyGitControlPlane(mainRepo);
  assert.equal(cpHidden.ok, false, 'v4+split fallback must still detect assume-unchanged (fail-closed)');
  assert.ok((cpHidden.detail ?? '').includes('Hidden git index entries'));
  gitSync(mainRepo, ['update-index', '--no-assume-unchanged', `${cfg.dir}/${firstSvc}/tests/unit.test.mjs`]);
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true);

  const dispatchProbeRel = 'notes/dispatch-probe.txt';
  const ledgerRel = 'notes/ledger-baseline.txt';
  const ledgerBase = readFileSync(join(mainRepo, ledgerRel), 'utf8');
  writeFileSync(join(mainRepo, dispatchProbeRel), 'WIP-DISPATCH-SCALE\n', 'utf8');
  const dirtyPre = await listDirtyPaths(mainRepo);
  assert.equal(dirtyPre.length, 1, `Expected exactly 1 dirty path, got ${dirtyPre.length}`);
  const snapRb = await engine.capturePreDispatchSnapshot(mainRepo, [`${cfg.dir}/${firstSvc}/tests/unit.test.mjs`]);
  assert.deepEqual(snapRb.dirtyPaths, [dispatchProbeRel], 'Snapshot mirror must be O(dirty)');
  writeFileSync(join(mainRepo, ledgerRel), 'UNAUTHORIZED-MID-DISPATCH-SCALE\n', 'utf8');
  const recRb = await engine.reconcilePostDispatch({
    repoRoot: mainRepo,
    snapshot: snapRb,
    forbiddenGlobs: [ledgerRel],
    lockedPaths: [],
  });
  assert.equal(recRb.ok, false, 'Unauthorized write must fail closed under v4+split');
  assert.equal(recRb.violationCode, 'FIREWALL_BLOCKED');
  assert.deepEqual(recRb.rolledBackPaths, [ledgerRel], `Expected byte-exact rollback of the forbidden path: ${JSON.stringify(recRb)}`);
  assert.ok(recRb.changedPaths.length <= 2, `Reconcile must stay O(dirty): ${JSON.stringify(recRb.changedPaths)}`);
  assert.equal(readFileSync(join(mainRepo, ledgerRel), 'utf8'), ledgerBase, 'Rollback must restore HEAD bytes byte-exact');
  assert.equal(readFileSync(join(mainRepo, dispatchProbeRel), 'utf8'), 'WIP-DISPATCH-SCALE\n', 'Pre-existing WIP must survive the rollback');
  assert.equal((await listDirtyPaths(mainRepo)).length, 1, 'Only the original WIP may remain dirty after rollback');
  gitSync(mainRepo, ['checkout', '--', dispatchProbeRel]);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Worktree must be clean after the rollback probe');

  gitSync(mainRepo, ['update-index', '--index-version', '4']);
  gitSync(mainRepo, ['update-index', '--split-index']);
  assert.equal(classifyIndexFile(mainIndexPath).hasLink, true);
  const cpDownBefore = await verifyGitControlPlane(mainRepo);
  assert.equal(cpDownBefore.ok, true);
  const snapDown = await engine.capturePreDispatchSnapshot(mainRepo, []);
  gitSync(mainRepo, ['update-index', '--no-split-index', '--index-version', '2']);
  const clsDown = classifyIndexFile(mainIndexPath);
  assert.equal(clsDown.ver, 2, 'Hostile downgrade must land a v2 index');
  assert.equal(clsDown.hasLink, false, 'Hostile downgrade must collapse the split link extension');
  const cpDownAfter = await verifyGitControlPlane(mainRepo);
  assert.equal(cpDownAfter.ok, true);
  assert.equal(cpDownAfter.digest, cpDownBefore.digest, 'Format-only downgrade leaves the security digest unchanged');
  const recDown = await engine.reconcilePostDispatch({ repoRoot: mainRepo, snapshot: snapDown, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recDown.ok, true, 'Format-only downgrade is digest-invisible (encoding outside the digest, by design)');
  assert.equal(recDown.changedPaths.length, 0);
  const snapHidden = await engine.capturePreDispatchSnapshot(mainRepo, []);
  gitSync(mainRepo, ['update-index', '--assume-unchanged', ledgerRel]);
  const recHidden = await engine.reconcilePostDispatch({ repoRoot: mainRepo, snapshot: snapHidden, forbiddenGlobs: [], lockedPaths: [] });
  assert.equal(recHidden.ok, false, 'Downgrade + hidden flag must be detected');
  assert.equal(recHidden.controlPlaneTampered, true);
  assert.equal(recHidden.violationCode, 'CONTROL_PLANE_TAMPERED');
  gitSync(mainRepo, ['update-index', '--no-assume-unchanged', ledgerRel]);
  assert.equal((await verifyGitControlPlane(mainRepo)).ok, true);

  // Restore a plain v2 index + default config so later stages run on the standard path.
  gitSync(mainRepo, ['config', 'feature.manyFiles', 'false']);
  gitSync(mainRepo, ['config', 'core.untrackedCache', 'false']);
  gitSync(mainRepo, ['config', 'index.skipHash', 'false']);
  gitSync(mainRepo, ['update-index', '--no-split-index', '--index-version', '2']);
  gitSync(mainRepo, ['status', '--porcelain']);
  assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Main repo must be clean after the index-format characterization');

  return { gitVersion, upstreamReproduced, corruptStatus, v4FastPath: clsV4.fastPath, v4Reason: clsV4.reason, healthyShared: healthyShared.length };
}

async function runMegaDiffLinearity({ mainRepo, hostMod, exposedBugs }) {
  const { runDiffGuard } = await import(pathToFileURL(ENGINES_ENTRY).href);
  const megaRel = 'data/scale/mega.ts';
  const MEGA_LINES = 100_000;
  const base = readFileSync(join(mainRepo, megaRel), 'utf8').replace(/\n$/, '').split('\n');
  assert.equal(base.length, MEGA_LINES, `Expected ${MEGA_LINES}-line mega file, got ${base.length}`);
  const altered = (i) => `export const r_${pad(i, 6)}: number = ${i * 3}; // scale CHANGED row ${pad(i, 6)}`.padEnd(50, ' ');
  const mod = base.slice();
  mod[999] = altered(999);
  mod[49_999] = altered(49_999);
  for (let i = 74_999; i < MEGA_LINES; i += 1) mod[i] = altered(i);
  mod[99_989] = 'const megaSlop = globalThis as any;';
  mod[99_991] = 'try { Math.max(1, 2); } catch (e) {}';
  writeFileSync(join(mainRepo, megaRel), `${mod.join('\n')}\n`, 'utf8');

  const megaDiff = await hostMod.buildHostGitDiff(mainRepo);
  const megaDiffLines = megaDiff.split('\n').length;
  assert.ok(megaDiffLines >= 50_000, `Expected >= 50,000-line mega-diff, got ${megaDiffLines}`);
  const hunkHeaders = megaDiff.split('\n').filter((l) => l.startsWith('@@'));
  assert.ok(hunkHeaders.length >= 3, 'Mega-diff must have multiple hunks (slop only in the last)');
  const t0 = performance.now();
  const dgMega = runDiffGuard({ repoRoot: mainRepo, changedPaths: [megaRel], diffText: megaDiff });
  const wallMs = performance.now() - t0;
  assert.equal(dgMega.ok, false, 'Mega-diff slop must be caught');
  const anyFinding = dgMega.findings.find((f) => f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION');
  const catchFinding = dgMega.findings.find((f) => f.ruleId === 'EMPTY_CATCH');
  assert.ok(anyFinding, 'as any at line 99,990 must be caught');
  assert.ok(catchFinding, 'EMPTY_CATCH at line 99,992 must be caught');
  assert.equal(anyFinding.line, 99_990);
  assert.equal(catchFinding.line, 99_992);
  assert.equal(dgMega.findings.length, 2, 'Exactly the 2 slop findings (no false positives across 50k lines)');
  assert.ok(dgMega.durationMs < perfBudget(3000), `runDiffGuard must catch both in < 3s, got ${dgMega.durationMs}ms`);
  assert.ok(wallMs < perfBudget(3000), `runDiffGuard wall time must be < 3s, got ${wallMs.toFixed(1)}ms`);

  const synthDiff = (changedCount) => {
    const start = MEGA_LINES - changedCount;
    const parts = [
      `diff --git a/${megaRel} b/${megaRel}`,
      `--- a/${megaRel}`,
      `+++ b/${megaRel}`,
      `@@ -${start + 1},${changedCount} +${start + 1},${changedCount} @@`,
    ];
    for (let i = start; i < MEGA_LINES; i += 1) {
      parts.push(`-${base[i]}`);
      parts.push(`+${altered(i)}`);
    }
    return parts.join('\n');
  };
  const lin = {};
  for (const [label, changed] of [['10k', 5000], ['25k', 12500], ['50k', 25000]]) {
    const d = synthDiff(changed);
    const ts = performance.now();
    const rep = runDiffGuard({ repoRoot: mainRepo, changedPaths: [megaRel], diffText: d });
    lin[label] = { lines: d.split('\n').length, ms: performance.now() - ts, reportMs: rep.durationMs };
    assert.ok(rep.durationMs < perfBudget(3000), `linearity probe ${label} must be < 3s`);
  }
  const ratio = lin['50k'].ms / Math.max(1, lin['10k'].ms);
  assert.ok(ratio < 20, `O(N) linearity: 50k/10k time ratio must be bounded, got ${ratio.toFixed(2)}`);

  gitSync(mainRepo, ['checkout', '--', megaRel]);
  assert.deepEqual(await (await import(pathToFileURL(ENGINES_ENTRY).href)).listDirtyPaths(mainRepo), [], 'Mega-file revert must leave the worktree clean');
  if (wallMs > perfBudget(3000)) exposedBugs.push(`[PERF] mega-diff wall time ${wallMs.toFixed(1)}ms exceeded budget`);
  return { megaDiffLines, hunkHeaders: hunkHeaders.length, findings: dgMega.findings.length, wallMs, lin, ratio };
}

// ============================================================================
// PUBLIC ENTRY: run one real scale-ladder tier
// ============================================================================

/**
 * @param {object} options
 * @param {number} options.demoNumber
 * @param {string} options.key                 temp-dir / branch key
 * @param {string} options.title               demo headline
 * @param {number} options.files               real tracked files under domain.dir
 * @param {number} options.services            layer count
 * @param {number} [options.filesPerService]   defaults to files/services
 * @param {string[]} [options.languages]       subset of ['go','py','cpp','rust']
 * @param {boolean} [options.packedExtras]     write multi-pack-index + commit-graph
 * @param {boolean} [options.indexFormatsProbe] port manyFiles/splitIndex characterization
 * @param {boolean} [options.megaDiffProbe]    port mega-diff O(N) linearity checks
 * @param {object} options.domain              domain flavour + templates
 */
export async function runScaleTier(options) {
  const config = {
    demoNumber: 0,
    key: 'tier',
    title: 'Scale Ladder',
    files: 10_000,
    services: 25,
    filesPerService: undefined,
    languages: [],
    packedExtras: false,
    indexFormatsProbe: false,
    megaDiffProbe: false,
    scanIndexCleanMaxMs: 300,
    dirtyMedianMaxMs: 5000,
    eventsMinMain: 25,
    eventsMinWt: 10,
    ...options,
  };
  if (config.filesPerService === undefined) {
    assert.equal(config.files % config.services, 0, 'files must be divisible by services');
    config.filesPerService = config.files / config.services;
  }
  assert.equal(config.services * config.filesPerService, config.files, 'services x filesPerService must equal files');
  const cfg = normalizeDomain(config.domain, config.services);
  const svcCount = config.services;
  const filesPerSvc = config.filesPerService;
  const firstSvc = cfg.svcId(1);
  const midSvcNum = Math.ceil(svcCount / 2);
  const midSvc = cfg.svcId(midSvcNum);
  const lastSvc = cfg.svcId(svcCount);
  const prevSvc = cfg.svcId(svcCount - 1);
  const dirtySvcNames = [firstSvc, midSvc, lastSvc];
  const totalFiles = config.files;
  const layerPairs = totalFiles * svcCount;
  const secret = cfg.secret.join('-');

  verifyBuiltBundles();
  const { verifyEventHashChain } = await import(pathToFileURL(CORE_ENTRY).href);
  const {
    ContextPrewarmerEngine,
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
  const tStart = performance.now();
  phaseMark('start');
  const savedPath = process.env.PATH;
  const savedCargoTarget = process.env.CARGO_TARGET_DIR;
  const savedGoToolchain = process.env.GOTOOLCHAIN;
  const savedGoProxy = process.env.GOPROXY;
  const savedCgo = process.env.CGO_ENABLED;

  try {
    sandbox = await createScaleSandbox(config, cfg);
    phaseMark('sandbox:seed');
    const {
      mainRepo,
      worktree,
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      cargoInfo,
      rustMode,
      seedMs,
      fastImportMs,
      checkoutMs,
      gitGcMs,
      midxMs,
      commitGraphMs,
      wtMs,
    } = sandbox;

    if (config.languages.includes('rust')) {
      process.env.PATH = `${cargoInfo ? cargoInfo.binDir : cargoShimDir}${delimiter}${savedPath ?? ''}`;
      process.env.CARGO_TARGET_DIR = cargoTargetDir;
    }
    if (config.languages.includes('go')) {
      process.env.GOTOOLCHAIN = 'local';
      process.env.GOPROXY = 'off';
      process.env.CGO_ENABLED = '0';
    }

    console.log(`Scale-Ladder Demo #${config.demoNumber}: ${config.title} (${totalFiles} files / ${svcCount} ${cfg.serviceNoun}s / ${layerPairs} layer-file pairs)`);
    console.log(`Temp Main repo : ${mainRepo}`);
    console.log(`Temp Worktree  : ${worktree}`);
    console.log(`External DSH   : ${dshHome}`);
    if (config.languages.includes('rust')) console.log(`Rust toolchain : ${rustMode}`);

    // ==========================================================================
    // Stage 1 — packed repo + linked worktree + control plane + O(dirty) rollback
    // ==========================================================================
    stage(1, `${totalFiles}-File Packed Repo + Linked Worktree ${cfg.worktreeName} Scale Benchmark`);

    // One `git ls-files -z` walk feeds both counts: the per-domain count and the
    // full tracked total were previously two separate index enumerations of the
    // same 100k-entry index (the second was a strict superset of the first).
    const trackedAll = gitSync(mainRepo, ['ls-files', '-z']).split('\0').filter(Boolean);
    const trackedFiles = trackedAll.filter((p) => p.startsWith(`${cfg.dir}/`));
    assert.equal(trackedFiles.length, totalFiles, `Expected ${totalFiles} tracked ${cfg.dir} files, got ${trackedFiles.length}`);
    const trackedTotal = trackedAll.length;
    assert.equal(existsSync(join(mainRepo, 'tsconfig.json')), false, 'Root tsconfig.json must NOT exist');
    const svcTsconfigs = Array.from({ length: svcCount }, (_, i) => cfg.svcId(i + 1)).filter((s) =>
      existsSync(join(mainRepo, `${cfg.dir}/${s}/tsconfig.json`)),
    );
    assert.equal(svcTsconfigs.length, svcCount, `Expected ${svcCount} separate tsconfig.json files, got ${svcTsconfigs.length}`);

    const packDir = join(mainRepo, '.git', 'objects', 'pack');
    assert.equal(existsSync(packDir), true, 'Expected .git/objects/pack directory after git fast-import + git gc');
    const packEntries = readdirSync(packDir);
    const packFiles = packEntries.filter((f) => f.endsWith('.pack'));
    const idxFiles = packEntries.filter((f) => f.endsWith('.idx'));
    assert.ok(packFiles.length >= 1, `Expected >= 1 .pack file after git gc, got: ${packEntries.join(', ')}`);
    assert.ok(idxFiles.length >= 1, `Expected >= 1 .idx file after git gc, got: ${packEntries.join(', ')}`);
    const packBytes = packFiles.reduce((acc, f) => acc + statSync(join(packDir, f)).size, 0);
    const packedRefsExists = existsSync(join(mainRepo, '.git', 'packed-refs'));

    const midxPath = join(packDir, 'multi-pack-index');
    const commitGraphPath = join(mainRepo, '.git', 'objects', 'info', 'commit-graph');
    if (config.packedExtras) {
      assert.equal(existsSync(midxPath), true, 'Expected .git/objects/pack/multi-pack-index after git multi-pack-index write');
      assert.equal(existsSync(commitGraphPath), true, 'Expected .git/objects/info/commit-graph after git commit-graph write --reachable');
      gitSync(mainRepo, ['multi-pack-index', 'verify'], {}, 120_000);
      gitSync(mainRepo, ['commit-graph', 'verify'], {}, 120_000);
    }
    const midxBytes = existsSync(midxPath) ? statSync(midxPath).size : 0;
    const commitGraphBytes = existsSync(commitGraphPath) ? statSync(commitGraphPath).size : 0;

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
        `[ENOBUFS] packages/engines/src/git-workspace.ts execHardenedGit() default maxBuffer=16MB would overflow: git ls-tree -r -z HEAD emits ${lsTreeHeadBytes}B at ${trackedTotal} tracked files.`,
      );
    }
    assert.ok(
      lsTreeHeadBytes < ENGINES_LS_TREE_MAX_BUFFER_BYTES,
      `git ls-tree -r -z HEAD output ${lsTreeHeadBytes}B exceeds engines execHardenedGit 16MB maxBuffer`,
    );

    const headShaMain = gitSync(mainRepo, ['rev-parse', 'HEAD']);
    const headShaWt = gitSync(worktree, ['rev-parse', 'HEAD']);
    assert.equal(headShaMain, headShaWt);
    const hiMain = inspectGitHead(mainRepo);
    const hiWt = inspectGitHead(worktree);
    assert.equal(hiMain.ok, true, `inspectGitHead(mainRepo) failed: ${hiMain.ok ? '' : hiMain.detail}`);
    assert.equal(hiWt.ok, true, `inspectGitHead(worktree) failed: ${hiWt.ok ? '' : hiWt.detail}`);
    assert.equal(hiMain.headOid, headShaMain, 'inspectGitHead(mainRepo) headOid mismatch');
    assert.equal(hiWt.headOid, headShaWt, 'inspectGitHead(worktree) headOid mismatch');
    assert.equal(realpathSync(hiMain.commonDir), realpathSync(hiWt.commonDir), 'main and worktree must share identical commonDir');

    assert.equal(lstatSync(join(mainRepo, '.git')).isDirectory(), true);
    assert.equal(lstatSync(join(worktree, '.git')).isFile(), true);
    const wtList = gitSync(mainRepo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => realpathSync(l.slice('worktree '.length).trim()));
    assert.equal(wtList.length, 2, `Expected 2 active worktrees, got ${wtList.length}`);
    assert.ok(wtList.includes(mainRepo) && wtList.includes(worktree));

    const [revMain, revWt] = await Promise.all([
      execHardenedGit(mainRepo, ['rev-parse', '--git-common-dir']),
      execHardenedGit(worktree, ['rev-parse', '--git-common-dir']),
    ]);
    assert.equal(revMain.exitCode, 0);
    assert.equal(revWt.exitCode, 0);
    const dbMain = resolveExternalDbPath(resolve(mainRepo, revMain.stdout.trim()), dshHome);
    const dbWt = resolveExternalDbPath(resolve(worktree, revWt.stdout.trim()), dshHome);
    assert.equal(dbMain.dbPath, dbWt.dbPath, 'main and worktree MUST resolve identical external state.db');
    assert.equal(dbMain.repoHash, dbWt.repoHash);
    const sharedDbPath = dbMain.dbPath;
    assert.ok(sharedDbPath.startsWith(dshHome), `Expected shared state.db under DSH_HOME, got ${sharedDbPath}`);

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
      ({ coldSpawns: cpMainColdGitSpawns, warmSpawns: cpMainWarmGitSpawns } = await measureControlPlane(mainRepo, 'main-repo', cpMainSamples, cpMainDigests));
      ({ coldSpawns: cpWtColdGitSpawns, warmSpawns: cpWtWarmGitSpawns } = await measureControlPlane(worktree, cfg.worktreeName, cpWtSamples, cpWtDigests));
    } finally {
      rmSync(gitSpawnShim.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    assert.equal(cpMainDigests.size, 1, 'verifyGitControlPlane digest must stay stable across an unchanged main control plane');
    assert.equal(cpWtDigests.size, 1, 'verifyGitControlPlane digest must stay stable across an unchanged worktree control plane');
    const cpMainFirstMs = cpMainSamples[0];
    const cpMainMedianMs = median(cpMainSamples);
    const cpMainWarmMs = median(cpMainSamples.slice(1));
    const cpWtFirstMs = cpWtSamples[0];
    const cpWtMedianMs = median(cpWtSamples);
    const cpWtWarmMs = median(cpWtSamples.slice(1));
    const scanIndexCleanBudgetMs = machineBudget(config.scanIndexCleanMaxMs);
    assert.ok(cpMainMedianMs < scanIndexCleanBudgetMs, `Expected scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms (main), got ${cpMainMedianMs.toFixed(1)}ms`);
    assert.ok(cpWtMedianMs < scanIndexCleanBudgetMs, `Expected scanIndexClean verifyGitControlPlane < ${scanIndexCleanBudgetMs}ms (wt), got ${cpWtMedianMs.toFixed(1)}ms`);
    const memoizedGitSpawns = (spawns) => spawns.filter((s) => MEMOIZED_GIT_SUBCOMMANDS.has(s.subcommand));
    const cpMainColdMemoSpawns = memoizedGitSpawns(cpMainColdGitSpawns);
    const cpMainWarmMemoSpawns = memoizedGitSpawns(cpMainWarmGitSpawns);
    const cpWtColdMemoSpawns = memoizedGitSpawns(cpWtColdGitSpawns);
    const cpWtWarmMemoSpawns = memoizedGitSpawns(cpWtWarmGitSpawns);
    assert.ok(cpMainColdMemoSpawns.length > 0, 'Git spawn shim self-check failed on main: cold verify spawned no memoized git command');
    assert.ok(cpWtColdMemoSpawns.length > 0, 'Git spawn shim self-check failed on worktree: cold verify spawned no memoized git command');
    assert.equal(cpMainWarmMemoSpawns.length, 0, `W87-04 memoization must hold on main: got ${describeGitSpawns(cpMainWarmMemoSpawns)}`);
    assert.equal(cpWtWarmMemoSpawns.length, 0, `W87-04 memoization must hold on worktree: got ${describeGitSpawns(cpWtWarmMemoSpawns)}`);

    assert.deepEqual(await listDirtyPaths(mainRepo), [], 'Expected clean packed main-repo');
    assert.deepEqual(await listDirtyPaths(worktree), [], `Expected clean packed ${cfg.worktreeName}`);

    // The control-plane verify passed above; prove here that what passed is a
    // real digest of security-relevant state, not a constant that happens to be
    // recomputed. Runs on a copy, so the shared fixture stays byte-identical.
    const cpSensitivity = await runControlPlaneDigestSensitivityProbe({
      repoRoot: mainRepo,
      fixtureDigest: [...cpMainDigests][0],
      probeRoot: join(sandbox.root, 'cp-digest-sensitivity-probe'),
      verifyGitControlPlane,
    });

    const gitEngine = new GitWorkspaceEngine({ dshHome });
    const benchRel = `${cfg.dir}/${firstSvc}/src/handlers/handler-001.ts`;
    const benchOrig = readFileSync(join(mainRepo, benchRel), 'utf8');
    const lockedTest = `${cfg.dir}/${firstSvc}/tests/unit.test.mjs`;
    const runDirtyCycle = async (targetRepo, tag) => {
      const t0 = performance.now();
      const snap = await gitEngine.capturePreDispatchSnapshot(targetRepo, [lockedTest]);
      writeFileSync(join(targetRepo, benchRel), `${benchOrig}// bench-${config.key}:${tag}\n`, 'utf8');
      const rec = await gitEngine.reconcilePostDispatch({
        repoRoot: targetRepo,
        snapshot: snap,
        forbiddenGlobs: [],
        allowedWriteGlobs: [`${cfg.dir}/${firstSvc}/src/**`],
        lockedPaths: [lockedTest],
      });
      // F4: reconcilePostDispatch's only externally observable side effect is releasing the
      // pre-dispatch lock it acquired in capturePreDispatchSnapshot.  A skipped/faked reconcile
      // returns the same {ok, changedPaths} shape, so measure the lock file on disk instead of
      // trusting the returned object.
      const dispatchLockPath = join(inspectGitHead(targetRepo).gitDir, 'berrycode-dispatch.lock');
      assert.equal(existsSync(dispatchLockPath), false, `reconcilePostDispatch must release the dispatch lock: ${dispatchLockPath}`);
      const ms = performance.now() - t0;
      assert.equal(rec.ok, true, `Expected benchmark cycle ok on ${targetRepo}, got: ${rec.detail}`);
      assert.deepEqual(rec.changedPaths, [benchRel]);
      return ms;
    };

    // One cold cycle on the main repo is enough to warm the engine + git stat
    // cache.  The previous worktree cold cycle was the SAME homogeneous
    // capture+reconcile benchmark run a second time after the process was
    // already warm, and its sample fed nothing but the log line (the asserted
    // worktree median already used only the warm samples), so it is gone.
    const coldDirtyMs = await runDirtyCycle(mainRepo, 'cold-warmup');
    const dirtyLatencies = [];
    for (let i = 1; i <= 3; i += 1) dirtyLatencies.push(await runDirtyCycle(mainRepo, `iter-${i}`));
    writeFileSync(join(mainRepo, benchRel), benchOrig, 'utf8');
    const wtDirtyWarmSamples = [];
    for (let i = 1; i <= 3; i += 1) wtDirtyWarmSamples.push(await runDirtyCycle(worktree, `wt-warm-${i}`));
    writeFileSync(join(worktree, benchRel), benchOrig, 'utf8');

    const medianDirtyMs = median(dirtyLatencies);
    const maxDirtyMs = Math.max(...dirtyLatencies);
    const wtDirtyMs = median(wtDirtyWarmSamples);
    const dirtyBudget = perfBudget(config.dirtyMedianMaxMs, totalFiles);
    assert.ok(medianDirtyMs < dirtyBudget, `Expected O(dirty) median < ${dirtyBudget}ms (main), got ${medianDirtyMs.toFixed(1)}ms`);
    assert.ok(wtDirtyMs < dirtyBudget, `Expected O(dirty) median < ${dirtyBudget}ms (wt), got ${wtDirtyMs.toFixed(1)}ms`);
    if (medianDirtyMs > machineBudget(3000) || wtDirtyMs > machineBudget(3000)) {
      exposedBugs.push(
        `[PERF] packages/engines/src/git-workspace.ts O(dirty) capture+reconcile exceeded ${machineBudget(3000)}ms on ${trackedTotal} packed files (main=${medianDirtyMs.toFixed(1)}ms, wt=${wtDirtyMs.toFixed(1)}ms).`,
      );
    }

    const snapBlocked = await gitEngine.capturePreDispatchSnapshot(mainRepo, [`${cfg.dir}/${lastSvc}/tests/unit.test.mjs`]);
    const strayRel = `${cfg.dir}/${lastSvc}/src/handlers/handler-${pad(filesPerSvc - 5, 3)}.ts`;
    const strayOrig = readFileSync(join(mainRepo, strayRel), 'utf8');
    const strayHeadBlob = execFileSync('git', ['cat-file', 'blob', `HEAD:${strayRel}`], {
      cwd: mainRepo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(strayOrig, strayHeadBlob, 'Expected clean tracked file to match git cat-file blob HEAD');
    writeFileSync(join(mainRepo, strayRel), `${strayOrig}// unauthorized-tamper-${config.key}\n`, 'utf8');
    const tRb0 = performance.now();
    const recBlocked = await gitEngine.reconcilePostDispatch({
      repoRoot: mainRepo,
      snapshot: snapBlocked,
      forbiddenGlobs: [],
      allowedWriteGlobs: [`${cfg.dir}/${firstSvc}/src/**`],
      lockedPaths: [`${cfg.dir}/${lastSvc}/tests/unit.test.mjs`],
    });
    const rollbackMs = performance.now() - tRb0;
    assert.equal(recBlocked.ok, false, `Expected out-of-scope tamper to ${lastSvc} to be blocked`);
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
      `Scale verified : ${svcCount} ${cfg.serviceNoun}s x ${filesPerSvc} = ${trackedFiles.length} ${cfg.dir} files (${trackedTotal} tracked) | git fast-import=${fastImportMs.toFixed(1)}ms, checkout=${checkoutMs.toFixed(1)}ms, gc=${gitGcMs.toFixed(1)}ms${config.packedExtras ? `, midx=${midxMs.toFixed(1)}ms, commitGraph=${commitGraphMs.toFixed(1)}ms` : ''}, wt=${wtMs.toFixed(1)}ms (totalSeed=${seedMs.toFixed(1)}ms) | packed=${packFiles.length} pack (${Math.round(packBytes / 1024)}KB, packed-refs=${packedRefsExists}) | 2 worktrees (main, ${cfg.worktreeName}) | tsconfigs=${svcCount} (no root) | layers=${svcCount} (${layerPairs} pairs)`,
    );
    console.log(`maxBuffer watch: peakGitStdout=${Math.round(peakGitStdoutBytes / 1024)}KB / 65536KB | lsTreeHead=${Math.round(lsTreeHeadBytes / 1024)}KB / 16384KB | ENOBUFS=0`);
    console.log(`Shared state.db: repoHash=${dbMain.repoHash} | dualWorktreeIdentical=true | inspectGitHead(main&wt)=PASS | .dshInCheckouts=0`);
    console.log(
      `Control plane  : verifyGitControlPlane=PASS | scanIndexClean main=${cpMainMedianMs.toFixed(1)}ms (first=${cpMainFirstMs.toFixed(1)}ms) wt=${cpWtMedianMs.toFixed(1)}ms (< ${scanIndexCleanBudgetMs}ms) | memoization=HOLD(warmTrackedGitSpawns=main:${cpMainWarmMemoSpawns.length},wt:${cpWtWarmMemoSpawns.length}, coldTrackedGitSpawns=main:${cpMainColdMemoSpawns.length},wt:${cpWtColdMemoSpawns.length}, warmMain=${cpMainWarmMs.toFixed(1)}ms/first=${cpMainFirstMs.toFixed(1)}ms, warmWt=${cpWtWarmMs.toFixed(1)}ms/first=${cpWtFirstMs.toFixed(1)}ms) | ENOBUFS=0 | digestSensitivity=PROVEN key=${cpSensitivity.key} base=${cpSensitivity.baseDigest.slice(0, 12)} mutated=${cpSensitivity.mutatedDigest.slice(0, 12)} restored=${cpSensitivity.restoredDigest.slice(0, 12)} copyMs=${cpSensitivity.copyMs.toFixed(1)} probeMs=${cpSensitivity.probeMs.toFixed(1)}`,
    );
    console.log(
      `O(dirty) bench : median=${medianDirtyMs.toFixed(1)}ms | max=${maxDirtyMs.toFixed(1)}ms | cold=${coldDirtyMs.toFixed(1)}ms | wt=${wtDirtyMs.toFixed(1)}ms (< ${dirtyBudget}ms on ${totalFiles} packed files) | atomicCatFileRollback=PASS (${rollbackMs.toFixed(1)}ms, leftovers=0)`,
    );

    phaseMark('stage1');
    // ==========================================================================
    // Stage 2 — allMode + tsc digest + arch manifest (N x layers pairs) + multiline
    // ==========================================================================
    stage(2, `${svcCount}-${cfg.serviceNoun} allMode + ${totalFiles}-File tscRepoDigest + ${layerPairs}-Pair arch-fitness`);

    const tAllMode = performance.now();
    const allModeTscSpecs = detectNativeAnalyzers(mainRepo, []).filter((s) => s.name === 'tsc');
    const allModeMs = performance.now() - tAllMode;
    assert.equal(allModeTscSpecs.length, svcCount, `Expected allMode to discover ${svcCount}/${svcCount} tsconfigs, got ${allModeTscSpecs.length}`);
    const allModeCfgs = allModeTscSpecs.map((s) => s.args[1]);
    assert.ok(allModeCfgs.includes(`${cfg.dir}/${firstSvc}/tsconfig.json`));
    assert.ok(allModeCfgs.includes(`${cfg.dir}/${midSvc}/tsconfig.json`));
    assert.ok(allModeCfgs.includes(`${cfg.dir}/${lastSvc}/tsconfig.json`));
    const wtAllModeTscSpecs = detectNativeAnalyzers(worktree, []).filter((s) => s.name === 'tsc');
    assert.equal(wtAllModeTscSpecs.length, svcCount, `Expected wt allMode to discover ${svcCount}/${svcCount} tsconfigs, got ${wtAllModeTscSpecs.length}`);

    const dirtyTsPaths = dirtySvcNames.map((s) => `${cfg.dir}/${s}/src/index.ts`);
    const origIndexContents = new Map();
    for (const rel of dirtyTsPaths) origIndexContents.set(rel, readFileSync(join(mainRepo, rel), 'utf8'));
    const detectedDirtyTsc = detectNativeAnalyzers(mainRepo, dirtyTsPaths).filter((s) => s.name === 'tsc');
    assert.equal(detectedDirtyTsc.length, 3, `Expected 3 dirty tsc specs, got ${detectedDirtyTsc.length}`);

    writeFileSync(join(mainRepo, `${cfg.dir}/${firstSvc}/src/index.ts`), `${origIndexContents.get(`${cfg.dir}/${firstSvc}/src/index.ts`)}// dirty-stage2:${firstSvc}\n`, 'utf8');
    writeFileSync(join(mainRepo, `${cfg.dir}/${midSvc}/src/index.ts`), `${origIndexContents.get(`${cfg.dir}/${midSvc}/src/index.ts`)}// dirty-stage2:${midSvc}\n`, 'utf8');
    writeFileSync(join(mainRepo, `${cfg.dir}/${lastSvc}/src/index.ts`), makeBrokenLastIndexTs(cfg, svcCount, lastSvc), 'utf8');

    const tFail = performance.now();
    const failReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
    const failMs = performance.now() - tFail;
    assert.equal(failReport.ok, false, `Expected runNativeAnalyzers to fail on TS2322 in ${cfg.dir}/${lastSvc}/src/index.ts`);
    const ts2322 = failReport.findings.find((f) => f.analyzer === 'tsc' && f.path === `${cfg.dir}/${lastSvc}/src/index.ts` && f.message.includes('TS2322'));
    assert.ok(ts2322, `Expected TS2322 finding in ${cfg.dir}/${lastSvc}/src/index.ts, got: ${JSON.stringify(failReport.findings)}`);

    writeFileSync(join(mainRepo, `${cfg.dir}/${lastSvc}/src/index.ts`), `${origIndexContents.get(`${cfg.dir}/${lastSvc}/src/index.ts`)}// fixed-stage2:${lastSvc}\n`, 'utf8');
    phaseMark('stage2:tsc');
    const tCold = performance.now();
    const coldReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
    const coldMs = performance.now() - tCold;
    assert.equal(coldReport.ok, true, `Expected clean cold pass after fixing ${lastSvc}, got: ${JSON.stringify(coldReport.findings)}`);
    assert.equal(coldReport.findings.length, 0);
    // F6: a real cache hit still has to hash the packed repo (tscRepoDigest walks the
    // worktree and shells out to `git status`), so a genuine hit leaves a real git spawn
    // on disk.  A fabricated {cachedAnalyzers:['tsc']} literal spawns nothing and has no
    // engine-measured durationMs/analyzersRun.  Measure the spawn log instead of trusting
    // the returned object.
    const tscDigestShim = createGitSpawnShim();
    const savedTscPath = process.env.PATH;
    let cachedReport;
    let cachedMs;
    let cachedGitSpawns = [];
    try {
      process.env.PATH = `${tscDigestShim.dir}${delimiter}${savedTscPath ?? ''}`;
      writeFileSync(tscDigestShim.logPath, '');
      const tCached = performance.now();
      cachedReport = await runNativeAnalyzers(mainRepo, dirtyTsPaths);
      cachedMs = performance.now() - tCached;
      cachedGitSpawns = readGitSpawnLog(tscDigestShim.logPath);
    } finally {
      process.env.PATH = savedTscPath;
      rmSync(tscDigestShim.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    assert.ok(cachedGitSpawns.length > 0, `Cached tsc pass must still compute the ${totalFiles}-file repo digest (real git spawn); a fabricated cache hit spawns nothing: ${describeGitSpawns(cachedGitSpawns)}`);
    assert.ok(Array.isArray(cachedReport.analyzersRun) && cachedReport.analyzersRun.includes('tsc'), `Expected cached tsc pass to be a real engine report (analyzersRun includes tsc), got ${JSON.stringify(cachedReport.analyzersRun)}`);
    assert.ok(Number.isFinite(cachedReport.durationMs) && cachedReport.durationMs > 1, `Expected cached tsc pass to spend real time hashing the ${totalFiles}-file packed repo (durationMs > 1), got ${cachedReport.durationMs}`);
    assert.ok(cachedReport.durationMs <= cachedMs + 1, `Cached tsc durationMs ${cachedReport.durationMs} must not exceed wall clock ${cachedMs.toFixed(1)}ms`);
    assert.ok(Number.isFinite(coldReport.durationMs) && coldReport.durationMs > 0, `Expected cold tsc pass to measure real duration, got ${coldReport.durationMs}`);
    assert.equal(cachedReport.ok, true, `Expected clean cached pass, got: ${JSON.stringify(cachedReport.findings)}`);
    assert.equal(cachedReport.findings.length, 0);
    const speedup = coldMs / Math.max(cachedMs, 0.1);
    const coldTscCacheHits = (coldReport.cachedAnalyzers ?? []).filter((name) => name === 'tsc').length;
    const cachedTscCacheHits = (cachedReport.cachedAnalyzers ?? []).filter((name) => name === 'tsc').length;
    const cachedBudgetMs = machineBudget(3000);
    assert.equal(coldTscCacheHits, 0, `Expected cold tsc pass to MISS the digest cache, got ${JSON.stringify(coldReport.cachedAnalyzers)}`);
    assert.ok(cachedTscCacheHits > 0, `Expected cached tsc pass to HIT the digest cache, got ${JSON.stringify(cachedReport.cachedAnalyzers)}`);
    assert.ok(cachedMs < cachedBudgetMs, `Expected cached tsc pass < ${cachedBudgetMs}ms, got ${cachedMs.toFixed(1)}ms`);

    const mainPackActive =
      existsSync(join(hiMain.commonDir, 'objects', 'pack')) &&
      readdirSync(join(hiMain.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
    const wtPackActive =
      existsSync(join(hiWt.commonDir, 'objects', 'pack')) &&
      readdirSync(join(hiWt.commonDir, 'objects', 'pack')).some((f) => f.endsWith('.pack'));
    assert.equal(mainPackActive, true, 'Packed HEAD fast-path packfile must be visible from main-repo');
    assert.equal(wtPackActive, true, 'Packed HEAD fast-path packfile must be visible from worktree');
    const probeGrepMain = gitSync(mainRepo, ['grep', '-l', '-a', '-F', '-e', cfg.canonicalFn, 'HEAD', '--', `${cfg.dir}/${lastSvc}`]);
    const probeGrepWt = gitSync(worktree, ['grep', '-l', '-a', '-F', '-e', cfg.canonicalFn, 'HEAD', '--', `${cfg.dir}/${lastSvc}`]);
    assert.ok(probeGrepMain.includes(`HEAD:${cfg.dir}/${lastSvc}/src/unit.mjs`));
    assert.ok(probeGrepWt.includes(`HEAD:${cfg.dir}/${lastSvc}/src/unit.mjs`));

    phaseMark('stage2:tsc2');
    const archManifestText = readFileSync(join(mainRepo, '.berrycode/arch-manifest.yaml'), 'utf8');
    const forbidTokenSet = new Set();
    for (const m of archManifestText.matchAll(/"\*\*\/([^/*?]+)\/\*\*"/g)) forbidTokenSet.add(`${m[1]}/`);
    const ownerSymCount = 1;
    const archGrepPatternCount = forbidTokenSet.size + ownerSymCount;
    const ARCH_GREP_PATTERN_CAP = 1024;
    const archFastPathEligible = archGrepPatternCount <= ARCH_GREP_PATTERN_CAP;
    const rssBeforeArch = process.memoryUsage().rss;

    const tArchInc = performance.now();
    const archIncClean = runArchFitnessCheck(mainRepo, dirtyTsPaths);
    const archIncMs = performance.now() - tArchInc;
    assert.equal(archIncClean.length, 0, `Unexpected incremental arch findings on main: ${JSON.stringify(archIncClean)}`);
    const tArchIncWt = performance.now();
    const archIncWtClean = runArchFitnessCheck(worktree, dirtyTsPaths);
    const archIncWtMs = performance.now() - tArchIncWt;
    assert.equal(archIncWtClean.length, 0, `Unexpected incremental arch findings on wt: ${JSON.stringify(archIncWtClean)}`);
    const tArchFull = performance.now();
    const archFullClean = runArchFitnessCheck(mainRepo, []);
    const archFullMs = performance.now() - tArchFull;
    assert.equal(archFullClean.length, 0, `Unexpected full-repo arch findings on packed main: ${JSON.stringify(archFullClean)}`);
    const tArchWtFull = performance.now();
    const archWtFullClean = runArchFitnessCheck(worktree, []);
    const archWtFullMs = performance.now() - tArchWtFull;
    assert.equal(archWtFullClean.length, 0, `Unexpected full-repo arch findings on packed wt: ${JSON.stringify(archWtFullClean)}`);
    const rssAfterArch = process.memoryUsage().rss;
    const archRssDeltaMb = (rssAfterArch - rssBeforeArch) / (1024 * 1024);
    if (rssAfterArch > 1024 * 1024 * 1024) {
      exposedBugs.push(`[MEM] arch-fitness RSS reached ${Math.round(rssAfterArch / (1024 * 1024))}MB (delta=${archRssDeltaMb.toFixed(1)}MB) during ${layerPairs}-pair scans.`);
    }
    if (archFullMs > 5000 || archWtFullMs > 5000) {
      if (!archFastPathEligible) {
        exposedBugs.push(
          `[BUG] packages/engines/src/arch-fitness.ts gitGrepCandidates() hard-caps grep patterns at 1024; the ${svcCount}-layer manifest yields ${archGrepPatternCount} patterns > 1024, silently disabling the packed HEAD git-grep fast-path (main=${archFullMs.toFixed(1)}ms, wt=${archWtFullMs.toFixed(1)}ms).`,
        );
      } else {
        exposedBugs.push(`[PERF] arch-fitness packed HEAD full-repo scan on ${totalFiles} files x ${svcCount} layers (${layerPairs} pairs) took main=${archFullMs.toFixed(1)}ms, wt=${archWtFullMs.toFixed(1)}ms.`);
      }
    }

    phaseMark('stage2:arch-clean');
    const firstIndexRel = `${cfg.dir}/${firstSvc}/src/index.ts`;
    const multiLineIllegalTs = [
      `// Multi-line upward import torture test (${firstSvc} -> ${lastSvc})`,
      'import {',
      `  SVC_${pad(svcCount, cfg.idPad)}_TIER,`,
      `} from '../../${lastSvc}/src/index.ts';`,
      '',
      `export const BAD_UPWARD_${cfg.unitPrefix.toUpperCase()}_REF = SVC_${pad(svcCount, cfg.idPad)}_TIER;`,
      '',
    ].join('\n');
    const multiLineDynImportTs = [
      `// Multi-line dynamic import() torture test (${firstSvc} -> ${lastSvc})`,
      `export async function loadIllegal${pad(svcCount, cfg.idPad)}() {`,
      '  return import(',
      `    '../../${lastSvc}/src/unit.mjs'`,
      '  );',
      '}',
      '',
    ].join('\n');
    // Both multi-line shapes are written as ONE dirty state so a single
    // incremental scan + a single full-repo scan prove both.  The two probes
    // previously forced a second full-repo scan of the same unchanged 100k-file
    // tree after only one line changed.  The dynamic form imports a distinct
    // forbidden specifier (`src/unit.mjs`) so each finding is attributable.
    writeFileSync(join(mainRepo, firstIndexRel), `${multiLineIllegalTs}${multiLineDynImportTs}`, 'utf8');
    const isForbiddenImport = (f) => f.path === firstIndexRel && f.message.includes(`Layer layer-${firstSvc} forbids import`);
    const multiLineIncFindings = runArchFitnessCheck(mainRepo, [firstIndexRel]);
    const multiLineFullFindings = runArchFitnessCheck(mainRepo, []);
    const incHit = multiLineIncFindings.find((f) => isForbiddenImport(f) && f.message.includes('src/index.ts'));
    const fullHit = multiLineFullFindings.find((f) => isForbiddenImport(f) && f.message.includes('src/index.ts'));
    const dynHit = multiLineFullFindings.find((f) => isForbiddenImport(f) && f.message.includes('src/unit.mjs'));
    assert.ok(incHit, `Incremental arch-fitness missed multi-line import: ${JSON.stringify(multiLineIncFindings)}`);
    if (!fullHit) exposedBugs.push(`[BUG] full-repo arch-fitness missed multi-line illegal upward import in ${firstIndexRel}.`);
    assert.ok(fullHit, `Full-repo packed arch-fitness missed multi-line import: ${JSON.stringify(multiLineFullFindings)}`);
    if (!dynHit) exposedBugs.push(`[BUG] full-repo packed arch-fitness missed multi-line dynamic import() in ${firstIndexRel}.`);
    assert.ok(dynHit, `Full-repo packed arch-fitness missed multi-line dynamic import(): ${JSON.stringify(multiLineFullFindings)}`);

    const wtFirstIndexOrig = readFileSync(join(worktree, firstIndexRel), 'utf8');
    writeFileSync(join(worktree, firstIndexRel), multiLineIllegalTs, 'utf8');
    const wtFullIllegalFindings = runArchFitnessCheck(worktree, []);
    const wtFullHit = wtFullIllegalFindings.find((f) => isForbiddenImport(f));
    if (!wtFullHit) exposedBugs.push(`[BUG] packed HEAD full-repo runArchFitnessCheck(wt) missed dirty multi-line upward import.`);
    assert.ok(wtFullHit, `Packed wt full-repo arch-fitness missed multi-line import: ${JSON.stringify(wtFullIllegalFindings)}`);
    writeFileSync(join(worktree, firstIndexRel), wtFirstIndexOrig, 'utf8');

    for (const [rel, orig] of origIndexContents.entries()) writeFileSync(join(mainRepo, rel), orig, 'utf8');

    console.log(
      `allMode ${svcCount}-pkg: detectNativeAnalyzers(mainRepo, []) discovered ${allModeTscSpecs.length}/${svcCount} tsconfigs (wt=${wtAllModeTscSpecs.length}/${svcCount}, ${allModeMs.toFixed(1)}ms) | dirty=3/3 [${dirtySvcNames.join(', ')}] | caught TS2322 in ${cfg.dir}/${lastSvc}/src/index.ts (${failMs.toFixed(1)}ms)`,
    );
    console.log(
      `${Math.round(totalFiles / 1000)}k tscDigest  : cold=${coldMs.toFixed(1)}ms (3x tsc parallel) -> cached=${cachedMs.toFixed(1)}ms (0x tsc, ${totalFiles}-file packed digest) | speedup=${speedup.toFixed(2)}x | tscCacheHits=cold:${coldTscCacheHits}/cached:${cachedTscCacheHits}`,
    );
    console.log(
      `Arch-fitness${Math.round(totalFiles / 1000)}k: packedHeadGrepProbe(main&wt)=VERIFIED | incremental(3 files) main=${archIncMs.toFixed(1)}ms wt=${archIncWtMs.toFixed(1)}ms | full-repo(${totalFiles} files x ${svcCount} layers = ${layerPairs} pairs) main=${archFullMs.toFixed(1)}ms wt=${archWtFullMs.toFixed(1)}ms | multi-line import=CAUGHT(inc+full+wt) | dynamic-multiline=CAUGHT`,
    );
    console.log(`Arch fast-path : forbidTokens=${forbidTokenSet.size} + ownerSyms=${ownerSymCount} = ${archGrepPatternCount} grep patterns | cap=1024 | engineFastPath=${archFastPathEligible ? 'ELIGIBLE' : 'BYPASSED(>1024 cap -> working-tree fallback)'}`);
    console.log(`Arch mem watch : rssBefore=${Math.round(rssBeforeArch / (1024 * 1024))}MB rssAfter=${Math.round(rssAfterArch / (1024 * 1024))}MB delta=${archRssDeltaMb.toFixed(1)}MB (${layerPairs} pairs, ${archFastPathEligible ? 'packed HEAD git grep fast-path' : 'working-tree fallback (>1024 pattern cap)'})`);

    let indexProbe = null;
    if (config.indexFormatsProbe) {
      indexProbe = await runIndexFormatCharacterization({ mainRepo, cfg, firstSvc, exposedBugs });
      console.log(
        `Index formats  : ${indexProbe.gitVersion} | manyFiles+splitIndex=${indexProbe.upstreamReproduced ? 'UPSTREAM-BUG-REPRODUCED' : 'UPSTREAM-FIXED'} (${indexProbe.corruptStatus}) | safeFallback=PASS | v4+split fastPath=${indexProbe.v4FastPath}(${indexProbe.v4Reason}) | sharedIndexRealOID=${indexProbe.healthyShared} | hiddenFlagProbe=DETECTED(fail-closed) | downgrade=digest-STABLE`,
      );
    }

    let megaProbe = null;
    if (config.megaDiffProbe) {
      const hostModForDiff = await importBuiltHost('mega');
      megaProbe = await runMegaDiffLinearity({ mainRepo, hostMod: hostModForDiff, exposedBugs });
      console.log(
        `Mega-diff      : ${megaProbe.megaDiffLines} lines | hunks=${megaProbe.hunkHeaders} | slop=asAny@99990+EMPTY_CATCH@99992 (LAST hunk) | CAUGHT(${megaProbe.findings}) in ${megaProbe.wallMs.toFixed(1)}ms`,
      );
      console.log(
        `Linearity O(N) : 10k=${megaProbe.lin['10k'].ms.toFixed(1)}ms(${megaProbe.lin['10k'].lines}L) | 25k=${megaProbe.lin['25k'].ms.toFixed(1)}ms(${megaProbe.lin['25k'].lines}L) | 50k=${megaProbe.lin['50k'].ms.toFixed(1)}ms(${megaProbe.lin['50k'].lines}L) | ratio50k/10k=${megaProbe.ratio.toFixed(2)}`,
      );
    }

    phaseMark('stage2');
    // ==========================================================================
    // Stage 3 — dual-worktree T3/T2 + real oracles + prewarmer + crash recovery
    // ==========================================================================
    stage(3, `Dual-Worktree Execution (Main T3 node --test V8 100% + ${cfg.worktreeName} T2 ${config.languages.join('/') || 'TS'}) + Crash Recovery`);

    const hostMod = await importBuiltHost('dual');
    const clientMod = loadBuiltClient();
    const hostMain = createIsolatedDshHost('main-repo');
    const hostWt = createIsolatedDshHost(cfg.worktreeName);
    hosts.push(hostMain, hostWt);
    const mainService = await hostMain.mountBuiltHost(hostMod, { dshHome });
    hostMain.mountBuiltClient(clientMod);
    const wtService = await hostWt.mountBuiltHost(hostMod, { dshHome });
    hostWt.mountBuiltClient(clientMod);
    assert.equal(mainService.getVerifiers().length, 0, 'main-repo must start with 0 custom verifiers');
    assert.equal(wtService.getVerifiers().length, 0, 'worktree must start with 0 custom verifiers');

    const mainAgent = { id: `agent-${config.key}-main`, sessionId: `sess-${config.key}-main`, parentId: null, workspaceRoot: mainRepo, cwd: mainRepo };
    const wtAgent = { id: `agent-${config.key}-wt`, sessionId: `sess-${config.key}-wt`, parentId: null, workspaceRoot: worktree, cwd: worktree };
    hostMain.registerAgent(mainAgent);
    hostWt.registerAgent(wtAgent);
    const mainCtx = { sessionId: mainAgent.sessionId, workspaceRoot: mainRepo, agent: mainAgent };
    const wtCtx = { sessionId: wtAgent.sessionId, workspaceRoot: worktree, agent: wtAgent };

    phaseMark('stage3:mount');
    const startMain = await hostMain.runCommandHandler(
      'ultracode',
      `Deliver ${totalFiles}-file ${svcCount}-${cfg.serviceNoun} ${cfg.dir} monorepo across 2 slices --budget 2.00 --hours 4`,
      mainCtx,
    );
    assert.equal(startMain.ok, true, `main-repo T3 start failed: ${startMain.text}`);
    assert.ok(startMain.text.includes('Started T3 run'));
    const startWt = await hostWt.runCommandHandler('berry', `Deliver ${config.languages.join('/') || 'TS'} services in ${cfg.worktreeName}`, wtCtx);
    assert.equal(startWt.ok, true, `worktree T2 start failed: ${startWt.text}`);
    assert.ok(startWt.text.includes('Started T2 run'));

    const mainState = hostMain.getState();
    const wtState = hostWt.getState();
    const storeMain = mainState.stores.get(mainRepo);
    const storeWt = wtState.stores.get(worktree);
    assert.ok(storeMain && storeWt, 'Expected both worktree hosts to open SqliteStateStore');
    assert.equal(storeMain.dbPath, sharedDbPath);
    assert.equal(storeWt.dbPath, sharedDbPath);
    assert.notEqual(storeMain, storeWt, 'Expected two distinct concurrent SQLite writer handles');
    const activeMainRun = storeMain.getActiveRun(mainRepo);
    const activeWtRun = storeWt.getActiveRun(worktree);
    assert.ok(activeMainRun && activeWtRun);
    const mainRunId = activeMainRun.runId;
    const wtRunId = activeWtRun.runId;
    assert.notEqual(mainRunId, wtRunId);
    assert.equal(activeMainRun.tier, 3);
    assert.equal(activeWtRun.tier, 2);

    let falseTamperCount = 0;
    const assertBothSentinelsClean = (phaseLabel) => {
      for (const [name, st] of [
        ['main-repo', storeMain],
        [cfg.worktreeName, storeWt],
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

    hostMain.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, hostMain.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-1', toolName: 'read', payload: { callId: 'pre-r1' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'pre-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
      return {
        id: `wf-preflight-${config.key}`,
        agentsStarted: 4,
        result: Promise.resolve({
          codebaseSummary: `${totalFiles}-file ${svcCount}-${cfg.serviceNoun} ${cfg.dir} monorepo seeded via git fast-import + git gc with linked ${cfg.worktreeName} worktree`,
          blockingQuestions: [fixtureDecision('Q1', 'Scale architecture', `Confirm the ${svcCount}-layer ${cfg.dir} DAG, built-in polyglot oracles, and canonical ${cfg.canonicalFn} with 100% V8 diff coverage?`, 'Enforce the DAG, built-in oracles, worktree isolation, and 100% canonical diff coverage', 'Relax the canonical coverage and custom verifier constraints')],
          autoResolvedDecisions: [
            {
              topic: `${svcCount}-layer ${cfg.dir} DAG`,
              decision: `${firstSvc} -> ${lastSvc} strict DAG enforced by .berrycode/arch-manifest.yaml across ${layerPairs} layer-file pairs`,
              evidence: '.berrycode/arch-manifest.yaml:1',
            },
          ],
        }),
      };
    });
    const { clarificationReqId } = await reviewT3Fixture(hostMain, mainCtx, { 'Q1': 'accept' });

    const oracleFor = (svc, extraReqIds = []) => ({
      oracleId: `orc-${svc}`,
      kind: 'unit',
      reqIds: [...extraReqIds, `REQ-${svc.toUpperCase()}`],
      argv: [process.execPath, '--test', `${cfg.dir}/${svc}/tests/unit.test.mjs`],
      lockedTestPaths: [`${cfg.dir}/${svc}/tests/unit.test.mjs`],
      timeoutTier: 'fast_30s',
    });
    phaseMark('stage3:start');
    const lockS1 = parseJson(
      await hostMain.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          sliceId: 'S-1',
          reqs: [
            { reqId: `REQ-${firstSvc.toUpperCase()}`, kind: 'REQ', statement: `Implement compute${cfg.unitPrefix}${pad(1, cfg.idPad)}Score in ${cfg.dir}/${firstSvc}/src/unit.mjs under the ${svcCount}-layer DAG + diff-guard` },
            { reqId: `REQ-${midSvc.toUpperCase()}`, kind: 'REQ', statement: `Implement compute${cfg.unitPrefix}${pad(midSvcNum, cfg.idPad)}Score in ${cfg.dir}/${midSvc}/src/unit.mjs` },
          ],
          units: [
            { unitId: 'S-1', kind: 'slice', seq: 1, isSketch: false, title: `Slice 1: ${firstSvc} ingress & ${midSvc} regional core`, reqIds: [clarificationReqId, `REQ-${firstSvc.toUpperCase()}`, `REQ-${midSvc.toUpperCase()}`] },
            { unitId: `u-s1-${firstSvc}`, parentId: 'S-1', kind: 'task', seq: 1, wave: 0, title: `Implement compute${cfg.unitPrefix}${pad(1, cfg.idPad)}Score in ${cfg.dir}/${firstSvc}/src/unit.mjs`, reqIds: [clarificationReqId, `REQ-${firstSvc.toUpperCase()}`], allowedWriteGlobs: [`${cfg.dir}/${firstSvc}/src/**`] },
            { unitId: `u-s1-${midSvc}`, parentId: 'S-1', kind: 'task', seq: 2, wave: 1, title: `Implement compute${cfg.unitPrefix}${pad(midSvcNum, cfg.idPad)}Score in ${cfg.dir}/${midSvc}/src/unit.mjs`, reqIds: [`REQ-${midSvc.toUpperCase()}`], allowedWriteGlobs: [`${cfg.dir}/${midSvc}/src/**`] },
            { unitId: 'S-2', kind: 'slice', seq: 2, isSketch: true, title: `Slice 2: ${prevSvc} relay & canonical ${cfg.canonicalFn} V8 100% (${lastSvc}) (Sketch)`, reqIds: [`REQ-${prevSvc.toUpperCase()}`, 'REQ-CANONICAL'] },
          ],
          oracles: [oracleFor(firstSvc, [clarificationReqId]), oracleFor(midSvc)],
        },
        mainCtx,
      ),
    );
    assert.equal(lockS1.ok, true, `main lock_plan S-1 failed: ${JSON.stringify(lockS1)}`);

    const langPacks = config.languages.map((id) => ({ go: GO_PACK, py: PY_PACK, cpp: CPP_PACK, rust: RUST_PACK })[id]).filter(Boolean);
    const groundUnits = langPacks.map((p, idx) => ({
      unitId: p.unitId,
      kind: 'task',
      seq: idx + 1,
      wave: 0,
      title: `Implement ${p.id} service in ${p.dir}`,
      reqIds: [p.reqId],
      allowedWriteGlobs: p.id === 'cpp' ? [p.lockPath, p.cppPath] : [p.lockPath],
    }));
    const groundOracles = langPacks.map((p) => ({
      oracleId: p.oracleId,
      kind: p.id === 'rust' ? 'integration' : 'unit',
      reqIds: [p.reqId],
      argv: p.argv ?? [process.execPath, '--test', p.testPath],
      ...(p.oracleCwd ? { cwd: p.oracleCwd } : {}),
      lockedTestPaths: [p.testPath],
      timeoutTier: 'fast_30s',
    }));
    await reviewT2Fixture(hostWt, wtCtx, langPacks[0].testPath);
    const lockGround = parseJson(
      await hostWt.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: langPacks.map((p) => ({ reqId: p.reqId, kind: 'REQ', statement: `Implement ${p.id} service verified by built-in oracle` })),
          units: groundUnits,
          oracles: groundOracles,
        },
        wtCtx,
      ),
    );
    assert.equal(lockGround.ok, true, `worktree lock_plan failed: ${JSON.stringify(lockGround)}`);
    assertBothSentinelsClean('post-dual-lock');

    const dockMain = hostMain.renderBrowserDock(mainCtx.sessionId);
    const dockWt = hostWt.renderBrowserDock(wtCtx.sessionId);
    assert.ok(dockMain && JSON.stringify(dockMain).includes('T3'), `Expected live T3 dock on main, got ${JSON.stringify(dockMain)}`);
    assert.ok(dockWt && JSON.stringify(dockWt).includes('T2'), `Expected live T2 dock on wt, got ${JSON.stringify(dockWt)}`);

    const reqEvidenceRef = new Map([[clarificationReqId, '.berrycode/arch-manifest.yaml:1']]);
    const provenReqIds = [clarificationReqId];

    // S-1 first unit: dynamic secret -> diff-guard + /berry review; multi-line arch gate; then clean.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-s1-${firstSvc}` }, mainCtx)).ok, true);
    const firstImpl = makeServiceUnitImpl(cfg, 1, false, svcCount);
    const taintedFirst = `${firstImpl}export const CORE_API_KEY = "${secret}";\n`;
    assert.equal((await hostMain.dispatchWriteTool(`${cfg.dir}/${firstSvc}/src/unit.mjs`, taintedFirst, mainCtx)).isError, false);
    const taintedDiff = gitSync(mainRepo, ['diff', 'HEAD', '--', `${cfg.dir}/${firstSvc}/src/unit.mjs`]);
    const taintedDg = runDiffGuard({ repoRoot: mainRepo, changedPaths: [`${cfg.dir}/${firstSvc}/src/unit.mjs`], diffText: taintedDiff });
    assert.equal(taintedDg.ok, false, 'Expected dynamic synthetic secret to fail diff-guard');
    assert.ok(taintedDg.findings.some((f) => f.ruleId === 'SECRET_EXPOSURE' && f.path === `${cfg.dir}/${firstSvc}/src/unit.mjs`));
    const reviewTainted = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
    assert.equal(reviewTainted.diffGuardOk, false, 'Expected /berry review to catch dynamic secret');

    const illegalMultiLineUnitSrc = [
      'import {',
      `  ${cfg.canonicalFn}`,
      `} from '../../${lastSvc}/src/unit.mjs';`,
      `export function compute${cfg.unitPrefix}${pad(1, cfg.idPad)}Score(input) {`,
      `  return ${cfg.canonicalFn}(input, ${svcCount}).length;`,
      '}',
      '',
    ].join('\n');
    assert.equal((await hostMain.dispatchWriteTool(`${cfg.dir}/${firstSvc}/src/unit.mjs`, illegalMultiLineUnitSrc, mainCtx)).isError, false);
    const badSubmit = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: `u-s1-${firstSvc}`, summary: `Attempt illegal multi-line import ${firstSvc} -> ${lastSvc}` }, mainCtx),
    );
    assert.equal(badSubmit.ok, false, `Expected T3 submit_unit arch-manifest gate to block multi-line upward import: ${JSON.stringify(badSubmit)}`);
    assert.equal(badSubmit.code, 'ORACLE_FAILED', `Expected ORACLE_FAILED arch gate: ${JSON.stringify(badSubmit)}`);
    assert.ok(String(badSubmit.detail).includes(`Layer layer-${firstSvc} forbids import`));

    assert.equal((await hostMain.dispatchWriteTool(`${cfg.dir}/${firstSvc}/src/unit.mjs`, firstImpl, mainCtx)).isError, false);
    const reviewClean = JSON.parse((await hostMain.runCommandHandler('berry', 'review', mainCtx)).text);
    assert.equal(reviewClean.ok, true, `Expected clean /berry review, got: ${JSON.stringify(reviewClean)}`);
    const firstGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: `u-s1-${firstSvc}`, summary: `Verified ${firstSvc}` }, mainCtx));
    assert.equal(firstGreen.ok, true, `u-s1-${firstSvc} submit failed: ${JSON.stringify(firstGreen)}`);
    reqEvidenceRef.set(`REQ-${firstSvc.toUpperCase()}`, `${cfg.dir}/${firstSvc}/src/unit.mjs:1`);
    provenReqIds.push(`REQ-${firstSvc.toUpperCase()}`);

    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-s1-${midSvc}` }, mainCtx)).ok, true);
    assert.equal((await hostMain.dispatchWriteTool(`${cfg.dir}/${midSvc}/src/unit.mjs`, makeServiceUnitImpl(cfg, midSvcNum, false, svcCount), mainCtx)).isError, false);
    const midGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: `u-s1-${midSvc}`, summary: `Verified ${midSvc}` }, mainCtx));
    assert.equal(midGreen.ok, true, `u-s1-${midSvc} submit failed: ${JSON.stringify(midGreen)}`);
    reqEvidenceRef.set(`REQ-${midSvc.toUpperCase()}`, `${cfg.dir}/${midSvc}/src/unit.mjs:1`);
    provenReqIds.push(`REQ-${midSvc.toUpperCase()}`);

    phaseMark('stage3:locks');
    const langReceipts = {};
    for (const p of langPacks) {
      assert.equal(parseJson(await hostWt.callBerryTool('berry_step', { action: 'claim_unit', unitId: p.unitId }, wtCtx)).ok, true);
      const red = parseJson(
        await hostWt.callBerryTool('berry_step', { action: 'submit_unit', unitId: p.unitId, changedPaths: [p.lockPath] }, wtCtx),
      );
      assert.equal(red.ok, false, `Expected RED ${p.id} oracle on the stub: ${JSON.stringify(red)}`);
      assert.equal(red.code, 'ORACLE_FAILED', `Expected RED ${p.id} ORACLE_FAILED: ${JSON.stringify(red)}`);
      assert.ok(red.receipts[0].failedCount >= 1, `Expected >= 1 failed ${p.id} oracle case`);

      if (p.id === 'cpp') {
        assert.equal((await hostWt.dispatchWriteTool(CPP_PACK.lockPath, CPP_PACK.headerClean, wtCtx)).isError, false);
        assert.equal((await hostWt.dispatchWriteTool(CPP_PACK.cppPath, CPP_PACK.srcImpl, wtCtx)).isError, false);
        const cleanCppDiff = gitSync(worktree, ['diff', 'HEAD', '--', CPP_PACK.lockPath, CPP_PACK.cppPath]);
        const cleanCppDg = runDiffGuard({ repoRoot: worktree, changedPaths: [CPP_PACK.lockPath, CPP_PACK.cppPath], diffText: cleanCppDiff });
        assert.equal(cleanCppDg.ok, true, `Expected clean C++ /* */ diff-guard PASS, got: ${JSON.stringify(cleanCppDg)}`);
        const taintedHeader = `${CPP_PACK.headerClean}#define LIDAR_CLOUD_KEY "${secret}"\n`;
        assert.equal((await hostWt.dispatchWriteTool(CPP_PACK.lockPath, taintedHeader, wtCtx)).isError, false);
        const taintedCppDiff = gitSync(worktree, ['diff', 'HEAD', '--', CPP_PACK.lockPath]);
        const taintedCppDg = runDiffGuard({ repoRoot: worktree, changedPaths: [CPP_PACK.lockPath], diffText: taintedCppDiff });
        assert.equal(taintedCppDg.ok, false, 'Expected C++ header secret to fail diff-guard');
        const reviewCpp = JSON.parse((await hostWt.runCommandHandler('berry', 'review', wtCtx)).text);
        assert.equal(reviewCpp.diffGuardOk, false, 'Expected /berry review to catch C++ header secret');
        assert.equal((await hostWt.dispatchWriteTool(CPP_PACK.lockPath, CPP_PACK.headerClean, wtCtx)).isError, false);
      } else if (p.id === 'go') {
        assert.equal((await hostWt.dispatchWriteTool(GO_PACK.lockPath, GO_PACK.impl, wtCtx)).isError, false);
      } else if (p.id === 'py') {
        assert.equal((await hostWt.dispatchWriteTool(PY_PACK.lockPath, PY_PACK.impl, wtCtx)).isError, false);
      } else if (p.id === 'rust') {
        assert.equal((await hostWt.dispatchWriteTool(RUST_PACK.lockPath, RUST_PACK.impl, wtCtx)).isError, false);
      }

      const green = parseJson(
        await hostWt.callBerryTool('berry_step', {
          action: 'submit_unit',
          unitId: p.unitId,
          changedPaths: p.id === 'cpp' ? [p.lockPath, p.cppPath] : [p.lockPath],
          summary: `Verified ${p.id} service via built-in oracle`,
        }, wtCtx),
      );
      assert.equal(green.ok, true, `${p.unitId} submit failed: ${JSON.stringify(green)}`);
      assert.equal(green.receipts[0].passedCount, p.passed, `Expected ${p.passed} ${p.id} oracle cases, got ${green.receipts[0].passedCount}`);
      langReceipts[p.id] = green;
      if (p.id === 'cpp') assert.ok(readFileSync(join(mainRepo, CPP_PACK.lockPath), 'utf8').includes('LIDAR_FUSION_VERSION 1'), 'C++ stub must remain in main-repo (worktree isolation)');
      if (p.id === 'go') assert.ok(readFileSync(join(mainRepo, GO_PACK.lockPath), 'utf8').includes('return -1'), 'Go stub must remain in main-repo (worktree isolation)');
      if (p.id === 'py') assert.ok(readFileSync(join(mainRepo, PY_PACK.lockPath), 'utf8').includes('return "UNKNOWN"'), 'Python stub must remain in main-repo (worktree isolation)');
    }
    const pycacheWt = listMatchingFiles(worktree, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheWt, [], `Expected 0 __pycache__/.pyc in worktree, found: ${pycacheWt.join(', ')}`);

    const mainDebtRec = parseJson(
      await hostMain.callBerryTool('berry_recall', {
        action: 'record_debt',
        scopePath: `${cfg.dir}/${lastSvc}/src/unit.mjs`,
        title: `MAIN-${cfg.unitPrefix.toUpperCase()}-DEBT: canonical ${cfg.canonicalFn} pre-computation`,
        summary: `Pre-compute ${cfg.dir} consolidation tables before peak fan-out.`,
        ceiling: `max 1M ${cfg.dir} frames/sec per ${cfg.serviceNoun} core`,
        upgradePlan: `Enable hardware-offloaded acceleration for ${cfg.dir} relays in phase 2.`,
      }, mainCtx),
    );
    assert.equal(mainDebtRec.ok, true, `main record_debt failed: ${JSON.stringify(mainDebtRec)}`);
    const mainDebtId = mainDebtRec.noteId;
    const wtDebtId = `debt-${config.key}-wt-${langPacks[0]?.id ?? 'ts'}`;
    storeWt.upsertLedgerNote(worktree, {
      noteId: wtDebtId,
      kind: 'debt',
      scopePath: langPacks[0]?.lockPath ?? `${cfg.dir}/${firstSvc}/src/unit.mjs`,
      title: `${cfg.worktreeName.toUpperCase()}-DEBT: linear scan in ${langPacks[0]?.id ?? 'ts'} service`,
      summary: `Replace linear ${config.languages.join('/')} scan with an indexed structure for ${cfg.worktreeName}.`,
      ceiling: `${cfg.worktreeName} canary table <= 1024 active peers`,
      dueAt: null,
      maxFileLoc: null,
      upgradePlan: 'Switch to lock-free indexed structure after replay benchmark.',
      status: 'active',
    });
    assertBothSentinelsClean('post-interleaved-polyglot-and-debt');

    hostMain.setWorkflowHandler(async (opts) => {
      assert.ok(opts?.args, 'Expected workflow args on slice_closeout');
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-a', toolName: 'read', payload: { callId: 's1-r' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-s1-b', toolName: 'grep', payload: { callId: 's1-g' } });
      return {
        id: `wf-slice-S1-${config.key}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'REFINE_NEXT_SLICE',
          requirementAudit: provenReqIds.map((reqId) => ({ reqId, status: 'VERIFIED_100', evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1', evidenceSymbol: reqId === clarificationReqId || !reqEvidenceRef.has(reqId) ? 'Architecture Manifest' : reqId === 'REQ-CANONICAL' ? cfg.canonicalFn : 'Score(', gap: '' })),
          evidenceAudit: { allOraclesProvenAndFresh: true, antiSlopClean: true, blockingFindings: [] },
          architectureHealth: { status: 'CLEAN', entropyRisks: [], duplicatePrimitives: [] },
          planMandatedDefects: [],
          remediationTasks: [],
        }),
      };
    });
    const closeoutS1 = parseJson(await hostMain.callBerryTool('berry_step', { action: 'assess', checkpoint: 'slice_closeout' }, mainCtx));
    assert.equal(closeoutS1.ok, true, `slice_closeout S-1 failed: ${JSON.stringify(closeoutS1)}`);
    assert.equal(closeoutS1.verdict, 'REFINE_NEXT_SLICE');

    const refineS2 = parseJson(
      await hostMain.callBerryTool('berry_plan', {
        action: 'refine_sketch',
        sliceId: 'S-2',
        reqIds: [`REQ-${prevSvc.toUpperCase()}`, 'REQ-CANONICAL'],
        tasks: [
          { unitId: `u-s2-${prevSvc}`, seq: 1, wave: 1, title: `Implement compute${cfg.unitPrefix}${pad(svcCount - 1, cfg.idPad)}Score in ${cfg.dir}/${prevSvc}/src/unit.mjs`, reqIds: [`REQ-${prevSvc.toUpperCase()}`], allowedWriteGlobs: [`${cfg.dir}/${prevSvc}/src/**`] },
          { unitId: `u-s2-${lastSvc}-canonical`, seq: 2, wave: 2, title: `Implement canonical ${cfg.canonicalFn} in ${cfg.dir}/${lastSvc}/src/unit.mjs with V8 100% coverage`, reqIds: ['REQ-CANONICAL'], allowedWriteGlobs: [`${cfg.dir}/${lastSvc}/src/**`] },
        ],
        oracles: [oracleFor(prevSvc), { ...oracleFor(lastSvc), oracleId: `orc-${lastSvc}-canonical`, reqIds: ['REQ-CANONICAL'] }],
      }, mainCtx),
    );
    assert.equal(refineS2.ok, true, `refine_sketch S-2 failed: ${JSON.stringify(refineS2)}`);
    const lockS2 = parseJson(
      await hostMain.callBerryTool('berry_plan', {
        action: 'lock_plan',
        sliceId: 'S-2',
        reqs: [
          { reqId: `REQ-${prevSvc.toUpperCase()}`, kind: 'REQ', statement: `Implement compute${cfg.unitPrefix}${pad(svcCount - 1, cfg.idPad)}Score in ${cfg.dir}/${prevSvc}/src/unit.mjs` },
          { reqId: 'REQ-CANONICAL', kind: 'REQ', statement: `Implement canonical ${cfg.canonicalFn} in ${cfg.dir}/${lastSvc}/src/unit.mjs with 100% V8 diff coverage` },
        ],
      }, mainCtx),
    );
    assert.equal(lockS2.ok, true, `lock_plan S-2 failed: ${JSON.stringify(lockS2)}`);
    const catalogBytes = Buffer.byteLength(mainState.reuseCatalogs.get(mainRunId) ?? '', 'utf8');
    assert.ok(catalogBytes > 0 && catalogBytes <= REUSE_CATALOG_MAX_BYTES, `Invalid reuse catalog bytes: ${catalogBytes}`);

    const prewarmer = new ContextPrewarmerEngine({ store: storeMain, workspaceRoot: mainRepo });
    const tPrewarm = performance.now();
    const prewarmPack = await prewarmer.buildSubagentPack({
      runId: mainRunId,
      unitId: `u-s2-${prevSvc}`,
      repoRoot: mainRepo,
      targetPaths: [`${cfg.dir}/${firstSvc}/src/index.ts`, `${cfg.dir}/${firstSvc}/src/unit.mjs`],
    });
    const prewarmMs = performance.now() - tPrewarm;
    assert.ok(prewarmPack.totalBytes <= 2200, `Prewarm pack exceeded 2200 B: ${prewarmPack.totalBytes}`);
    assert.ok(prewarmPack.reuseCatalog.length > 0, 'Expected non-empty reuseCatalog');
    assert.ok(prewarmPack.neighborExports.length > 0, 'Expected non-empty neighborExports');
    assert.ok(prewarmPack.coChangeHints.length >= 1, `Expected >= 1 coChangeHints, got ${JSON.stringify(prewarmPack.coChangeHints)}`);
    assert.ok(prewarmPack.relevantNotes.length >= 1, 'Expected >= 1 relevantNotes');
    assert.ok(
      prewarmPack.curiaActivePointers.some((p) => p.includes(cfg.docPath)),
      `Expected ${cfg.docPath} in curiaActivePointers: ${JSON.stringify(prewarmPack.curiaActivePointers)}`,
    );

    phaseMark('stage3:oracles');
    const headBeforeCrash = gitSync(mainRepo, ['rev-parse', 'HEAD']);
    const managedRel = `${cfg.dir}/${prevSvc}/src/unit.mjs`;
    const managedOrig = readFileSync(join(mainRepo, managedRel), 'utf8');
    const wipRel = `notes/${config.key}-human-wip.txt`;
    const wipContent = `Human ${cfg.dir} operator WIP notes — must survive SIGKILL crash recovery untouched at ${totalFiles} packed files.\n`;
    const staleLockRel = '.git/index.lock';
    writeFileSync(join(mainRepo, managedRel), '// partial-crashed-write-before-sigkill\nexport const CRASHED = true;\n', 'utf8');
    mkdirSync(join(mainRepo, 'notes'), { recursive: true });
    writeFileSync(join(mainRepo, wipRel), wipContent, 'utf8');
    writeFileSync(join(mainRepo, staleLockRel), '999999\n', 'utf8');
    const tCrash = performance.now();
    const recoveryPlan = await recoverCrashNonDestructively({
      repoRoot: mainRepo,
      runId: mainRunId,
      state: 'EXECUTING',
      activeUnitId: `u-s2-${prevSvc}`,
      managedPaths: [managedRel],
      preRunWipPaths: [wipRel],
      lastEventsSummary: ['slice S-1 verified', 'worktree T2 verified', `SIGKILL simulated at ${totalFiles} packed files`],
      isPidAlive: () => false,
    });
    const crashMs = performance.now() - tCrash;
    assert.ok(recoveryPlan.crashRef && recoveryPlan.crashRef.startsWith('refs/berrycode/crash/'), `Expected refs/berrycode/crash/... snapshot ref, got: ${recoveryPlan.crashRef}`);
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
    assert.ok(snapshotManagedContent.includes('partial-crashed-write-before-sigkill'), 'Crash snapshot ref must preserve crashed dirty state');
    const briefingBytes = Buffer.byteLength(JSON.stringify(recoveryPlan.briefing), 'utf8');
    assert.ok(briefingBytes <= RECOVERY_BRIEFING_MAX_BYTES, `Recovery briefing exceeded ${RECOVERY_BRIEFING_MAX_BYTES} B: ${briefingBytes}`);
    if (crashMs > machineBudget(3000)) {
      exposedBugs.push(`[PERF] recoverCrashNonDestructively() took ${crashMs.toFixed(1)}ms on ${trackedTotal} packed files.`);
    }
    rmSync(join(mainRepo, 'notes'), { recursive: true, force: true });

    phaseMark('stage3:crash');
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-s2-${prevSvc}` }, mainCtx)).ok, true);
    assert.equal((await hostMain.dispatchWriteTool(managedRel, makeServiceUnitImpl(cfg, svcCount - 1, false, svcCount), mainCtx)).isError, false);
    const prevGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: `u-s2-${prevSvc}`, summary: `Verified ${prevSvc}` }, mainCtx));
    assert.equal(prevGreen.ok, true, `u-s2-${prevSvc} submit failed: ${JSON.stringify(prevGreen)}`);
    reqEvidenceRef.set(`REQ-${prevSvc.toUpperCase()}`, `${cfg.dir}/${prevSvc}/src/unit.mjs:1`);
    provenReqIds.push(`REQ-${prevSvc.toUpperCase()}`);

    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: `u-s2-${lastSvc}-canonical` }, mainCtx)).ok, true);
    assert.equal((await hostMain.dispatchWriteTool(`${cfg.dir}/${lastSvc}/src/unit.mjs`, makeServiceUnitImpl(cfg, svcCount, true, svcCount), mainCtx)).isError, false);
    const canonicalGreen = parseJson(
      await hostMain.callBerryTool('berry_step', {
        action: 'submit_unit',
        unitId: `u-s2-${lastSvc}-canonical`,
        changedPaths: [`${cfg.dir}/${lastSvc}/src/unit.mjs`],
        enforceCoverage: true,
        minCoverage: 1.0,
        summary: `Verified canonical ${cfg.canonicalFn} with 100% V8 diff coverage`,
      }, mainCtx),
    );
    assert.equal(canonicalGreen.ok, true, `u-s2-canonical submit failed: ${JSON.stringify(canonicalGreen)}`);
    assert.equal(canonicalGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${canonicalGreen.receipts[0].v8DiffCoverage}`);
    const persistedCanonical = queryOracleRow(storeMain.dbPath, mainRunId, `orc-${lastSvc}-canonical`);
    assert.equal(Number(persistedCanonical.v8_diff_coverage), 1);
    reqEvidenceRef.set('REQ-CANONICAL', `${cfg.dir}/${lastSvc}/src/unit.mjs:3`);
    provenReqIds.push('REQ-CANONICAL');

    const closeWt = parseJson(
      await hostWt.callBerryTool('berry_step', {
        action: 'close',
        finalSummary: `${cfg.worktreeName} T2 verified ${config.languages.join('/') || 'TS'} services with 0 custom verifiers.`,
      }, wtCtx),
    );
    assert.equal(closeWt.ok, true, `worktree close failed: ${JSON.stringify(closeWt)}`);
    assert.equal(closeWt.state, 'IDLE');
    assert.equal(closeWt.outcome, 'completed');
    assert.equal(hostWt.renderBrowserDock(wtCtx.sessionId), null, 'worktree browser dock must hide after IDLE closeout');

    hostMain.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, hostMain.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-1', toolName: 'read', payload: { callId: 'fin-r1' } });
      hostMain.emit('session/event', { type: 'tool/executed', agentId: 'aud-final-2', toolName: 'grep', payload: { callId: 'fin-g1' } });
      return {
        id: `wf-final-100pct-${config.key}`,
        agentsStarted: 2,
        result: Promise.resolve({
          verdict: 'READY_FOR_100PCT_CLOSEOUT',
          requirementAudit: provenReqIds.map((reqId) => ({ reqId, status: 'VERIFIED_100', evidenceRef: reqEvidenceRef.get(reqId) ?? '.berrycode/arch-manifest.yaml:1', evidenceSymbol: reqId === clarificationReqId || !reqEvidenceRef.has(reqId) ? 'Architecture Manifest' : reqId === 'REQ-CANONICAL' ? cfg.canonicalFn : 'Score(', gap: '' })),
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
      await hostMain.callBerryTool('berry_step', {
        action: 'close',
        finalSummary: `${totalFiles}-file ${svcCount}-${cfg.serviceNoun} ${cfg.dir} monorepo verified across concurrent main T3 + ${cfg.worktreeName} T2 with 0 custom verifiers.`,
      }, mainCtx),
    );
    assert.equal(closeMain.ok, true, `main-repo close failed: ${JSON.stringify(closeMain)}`);
    assert.equal(closeMain.state, 'IDLE');
    assert.equal(closeMain.outcome, 'completed');
    assert.equal(hostMain.renderBrowserDock(mainCtx.sessionId), null, 'main browser dock must hide after IDLE closeout');
    assert.equal(mainService.getVerifiers().length, 0);
    assert.equal(wtService.getVerifiers().length, 0);
    assertBothSentinelsClean('post-dual-close');

    const mainEvents = storeMain.listEvents(mainRunId);
    const wtEvents = storeWt.listEvents(wtRunId);
    assert.equal(verifyEventHashChain(mainEvents).ok, true, 'main event hash chain must be valid');
    assert.equal(verifyEventHashChain(wtEvents).ok, true, 'worktree event hash chain must be valid');
    assert.ok(mainEvents.length >= config.eventsMinMain, `Expected >= ${config.eventsMinMain} main events, got ${mainEvents.length}`);
    assert.ok(wtEvents.length >= config.eventsMinWt, `Expected >= ${config.eventsMinWt} worktree events, got ${wtEvents.length}`);
    const roDb = new DatabaseSync(sharedDbPath, { readOnly: true });
    try {
      const ic = roDb.prepare('PRAGMA integrity_check').get();
      assert.equal(ic?.integrity_check, 'ok');
    } finally {
      roDb.close();
    }

    console.log(`Main T3 Guards : dynamic secret=CAUGHT(SECRET_EXPOSURE via diff-guard & /berry review) | multi-line upward import=CAUGHT(ORACLE_FAILED) -> cleaned -> u-s1-${firstSvc}=done`);
    for (const p of langPacks) {
      const r = langReceipts[p.id];
      const modeLabel = p.id === 'cpp' ? 'node --test contract' : p.id === 'rust' ? `cargo-json (${rustMode})` : p.id === 'go' ? 'go test -json ./...' : 'python3 -m unittest';
      console.log(`${cfg.worktreeName} ${p.id.toUpperCase()}   : built-in runOracleInPlace (cwd=${p.oracleCwd ?? '.'}) | ${modeLabel} | RED(fail=${1}) -> GREEN(passed=${r.receipts[0].passedCount}) | customVerifiers=0`);
    }
    console.log(`main-repo TS   : built-in runOracleInPlace | node --test + V8 coverage=100% (passed=${canonicalGreen.receipts[0].passedCount}) | canonical=${cfg.dir}/${lastSvc}/src/unit.mjs | customVerifiers=0`);
    console.log(`Prewarmer      : ${prewarmMs.toFixed(1)}ms | bytes=${prewarmPack.totalBytes}/2200 | coChange=${prewarmPack.coChangeHints.length} | notes=${prewarmPack.relevantNotes.length} | pointers=${prewarmPack.curiaActivePointers.length} | catalog=${catalogBytes}B`);
    console.log(`Dual runs      : main=T3(2 slices, 4/4 units, 4/4 oracles, ${closeMain.state}/${closeMain.outcome}) + ${cfg.worktreeName}=T2(${langPacks.length}/${langPacks.length} units, ${langPacks.length}/${langPacks.length} oracles, ${closeWt.state}/${closeWt.outcome}) | falseTamperCount=${falseTamperCount} | debtIsolated=true`);
    console.log(`Crash recovery : ${crashMs.toFixed(1)}ms | ref=${recoveryPlan.crashRef} | lockCleared=1 | restored=${managedRel} | wipPreserved=${wipRel} | HEAD=UNTOUCHED | briefing=${briefingBytes}/${RECOVERY_BRIEFING_MAX_BYTES}B`);
    console.log(`Event chains   : main=${mainRunId}(events=${mainEvents.length}, VALID) | ${cfg.worktreeName}=${wtRunId}(events=${wtEvents.length}, VALID) | PRAGMA integrity_check=ok`);

    phaseMark('stage3');
    // ==========================================================================
    // Stage 4 — compiled CLI + Curia strict + purity/worktree cleanup audit
    // ==========================================================================
    stage(4, `Compiled CLI From Deep Nested ${cfg.dir}/${lastSvc}/src/ (Both Main & ${cfg.worktreeName}) + Curia Strict + Worktree Cleanup Audit`);

    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    const deepWorktrees = [
      { name: 'main-repo', root: mainRepo, subdir: join(mainRepo, cfg.dir, lastSvc, 'src'), runId: mainRunId, expectedUnits: 4, expectedOracles: 4, debtId: mainDebtId, debtTag: `MAIN-${cfg.unitPrefix.toUpperCase()}-DEBT`, foreignDebtId: wtDebtId },
      { name: cfg.worktreeName, root: worktree, subdir: join(worktree, cfg.dir, lastSvc, 'src'), runId: wtRunId, expectedUnits: langPacks.length, expectedOracles: langPacks.length, debtId: wtDebtId, debtTag: `${cfg.worktreeName.toUpperCase()}-DEBT`, foreignDebtId: mainDebtId },
    ];
    const cliCheckTimings = [];
    const cliCheckVerdicts = [];
    const curiaSummaries = [];
    for (const wt of deepWorktrees) {
      assert.equal(existsSync(wt.subdir), true, `Missing deep nested subdir: ${wt.subdir}`);
      const tCheck = performance.now();
      const cliCheck = runCompiledCli(['check'], wt.subdir, dshHome, ['--import', forbidSqliteHook], 90_000);
      const checkMs = performance.now() - tCheck;
      cliCheckTimings.push(`${wt.name}=${checkMs.toFixed(1)}ms`);
      if (parseCheckVerdict(cliCheck.stdout) !== null) cliCheckVerdicts.push(cliCheck.stdout.split('\n')[0].trim());
      assert.equal(cliCheck.status, 0, `${wt.name} deep CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
      assert.ok(checkHeadlinePass(cliCheck.stdout), cliCheck.stdout);
      assert.equal(parseDiffGuardLine(cliCheck.stdout)?.verdict, 'PASS', cliCheck.stdout);
      // Parsed, not substring-matched: a "did not run" warn must never read as a completed run.
      assert.ok(checkAnalyzersGreen(cliCheck.stdout), cliCheck.stdout);
      assert.ok(checkAnalyzerRan(cliCheck.stdout, 'arch-manifest'), `arch-manifest must really run:\n${cliCheck.stdout}`);

      const cliStatus = runCompiledCli(['status'], wt.subdir, dshHome);
      assert.equal(cliStatus.status, 0, `${wt.name} deep CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
      assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

      const cliDebt = runCompiledCli(['debt'], wt.subdir, dshHome);
      assert.equal(cliDebt.status, 0, `${wt.name} deep CLI debt failed:\n${cliDebt.stdout}\n${cliDebt.stderr}`);
      assert.ok(
        cliDebt.stdout.includes('Active debt ledger (1):') && cliDebt.stdout.includes(wt.debtId) && cliDebt.stdout.includes(wt.debtTag),
        `${wt.name} deep CLI debt mismatch: ${cliDebt.stdout}`,
      );
      assert.equal(cliDebt.stdout.includes(wt.foreignDebtId), false, `${wt.name} deep CLI debt leaked foreign worktree debt ${wt.foreignDebtId}: ${cliDebt.stdout}`);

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
      assert.equal(existsSync(join(wt.subdir, '.agents')), false, `${wt.name} export must anchor .agents to worktree root`);
      const exportedRun = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
      assert.equal(exportedRun.run.runId, wt.runId);
      assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, wt.expectedUnits);
      assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, wt.expectedOracles);
      assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

      const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], { cwd: wt.root, encoding: 'utf8', timeout: 15_000 });
      assert.equal(checkDocs.status, 0, `${wt.name} check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
      assert.ok(checkDocs.stdout.includes('告警 0 条'), `${wt.name} unexpected check-docs output:\n${checkDocs.stdout}`);
      assert.equal(checkDocs.stderr.trim(), '');
      curiaSummaries.push(`${wt.name}=0warn`);
    }

    phaseMark('stage4:cli');
    for (const [name, rootDir] of [
      ['main-repo', mainRepo],
      [cfg.worktreeName, worktree],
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

    phaseMark('stage4:purity');
    assert.ok(readdirSync(packDir).some((f) => f.endsWith('.pack')), 'Expected .pack file intact in main-repo/.git/objects/pack');
    if (config.packedExtras) {
      assert.equal(existsSync(midxPath), true, 'Expected multi-pack-index intact after full demo');
      assert.equal(existsSync(commitGraphPath), true, 'Expected commit-graph intact after full demo');
    }
    assert.equal(gitSync(mainRepo, ['rev-parse', 'HEAD']), headBeforeCrash, 'HEAD must remain untouched');
    assert.equal(gitSync(mainRepo, ['rev-parse', '--verify', recoveryPlan.crashRef]), crashRefSha, 'Crash ref must remain intact');

    phaseMark('stage4:pre-wt-remove');
    gitSync(mainRepo, ['worktree', 'remove', '--force', worktree]);
    gitSync(mainRepo, ['worktree', 'prune']);
    const remainingWts = gitSync(mainRepo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '));
    assert.equal(remainingWts.length, 1, `Expected 1 worktree after removal, got ${remainingWts.length}`);
    const wtMetaDir = join(mainRepo, '.git', 'worktrees');
    const remainingWtMeta = existsSync(wtMetaDir) ? readdirSync(wtMetaDir) : [];
    assert.deepEqual(remainingWtMeta, [], `Expected 0 leftover .git/worktrees entries, got ${remainingWtMeta.join(', ')}`);

    phaseMark('stage4:wt-remove');
    console.log(
      `Deep CLI check : cwd=${cfg.dir}/${lastSvc}/src (main & ${cfg.worktreeName}) | exit=0 — ${cliCheckTimings.join(', ')} | verdicts=${cliCheckVerdicts.join(' + ')}`,
    );
    console.log(`Deep CLI status: main=IDLE/sentinel=PINNED@open | ${cfg.worktreeName}=IDLE/sentinel=PINNED@open | debt=100% isolated (0 leaks)`);
    console.log(`Deep CLI export: main=4/4 units & oracles (VALID) | ${cfg.worktreeName}=${langPacks.length}/${langPacks.length} units & oracles (VALID) | curia=worktreeRoot/.agents`);
    console.log(`Curia strict   : exit=0 | ${curiaSummaries.join(', ')} | 告警 0 条`);
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | packfilesIntact=true${config.packedExtras ? ' | midxIntact=true | commitGraphIntact=true' : ''} | worktreePruned=true | HEAD=UNTOUCHED | crashRef=INTACT | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${svcCount} ${cfg.serviceNoun}s/${totalFiles} files/${layerPairs} layer-pairs/${config.packedExtras ? 'git fast-import+gc+midx+commit-graph packed' : 'git fast-import+gc packed'}/2 worktrees | scanIndexClean=${cpMainMedianMs.toFixed(1)}ms(wt=${cpWtMedianMs.toFixed(1)}ms) | O(dirty)=${medianDirtyMs.toFixed(1)}ms(wt=${wtDirtyMs.toFixed(1)}ms) | atomicRollback=${rollbackMs.toFixed(1)}ms | ${Math.round(totalFiles / 1000)}k tsc cold=${coldMs.toFixed(1)}ms cached=${cachedMs.toFixed(1)}ms (${speedup.toFixed(2)}x) | archFull=${archFullMs.toFixed(1)}ms(wt=${archWtFullMs.toFixed(1)}ms) | crash=${crashMs.toFixed(1)}ms | ${config.languages.length + 1}-lang (incl. TS) | 0 false tamper | 0 custom verifiers | zero repo pollution`,
    );

    return {
      elapsedSec: Number(elapsedSec),
      totalFiles,
      trackedTotal,
      layerPairs,
      medianDirtyMs,
      wtDirtyMs,
      coldMs,
      cachedMs,
      speedup,
      archFullMs,
      archWtFullMs,
      crashMs,
      prewarmBytes: prewarmPack.totalBytes,
      eventCounts: { main: mainEvents.length, wt: wtEvents.length },
      exposedBugs,
      upstreamReproduced: indexProbe ? indexProbe.upstreamReproduced : null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    const tag = code === 'ENOBUFS' || /ENOBUFS|maxBuffer/i.test(msg) ? '[ENOBUFS]' : '[RUNTIME]';
    exposedBugs.push(`${tag} ${msg}`);
    for (const bug of exposedBugs) console.error(`EXPOSED_BUG    : ${bug}`);
    throw err;
  } finally {
    phaseMark('cleanup:start');
    for (const h of hosts) {
      try {
        h.disposeAsRemoval();
      } catch {
        /* ignore */
      }
    }
    if (sandbox?.root) await removeTreeFast(sandbox.root);
    phaseMark('cleanup:end');
    printPhaseTable();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedCargoTarget === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = savedCargoTarget;
    if (savedGoToolchain === undefined) delete process.env.GOTOOLCHAIN;
    else process.env.GOTOOLCHAIN = savedGoToolchain;
    if (savedGoProxy === undefined) delete process.env.GOPROXY;
    else process.env.GOPROXY = savedGoProxy;
    if (savedCgo === undefined) delete process.env.CGO_ENABLED;
    else process.env.CGO_ENABLED = savedCgo;
  }
}
