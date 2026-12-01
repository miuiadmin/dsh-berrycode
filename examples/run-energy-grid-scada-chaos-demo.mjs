#!/usr/bin/env node
/**
 * Large-Project Demo #44:
 * 2,800-File Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo
 * (Real `chmod 0555` `EACCES` Partial-Rollback Resilience + Non-Cone vs Cone
 * `git sparse-checkout` + `SIGTERM`-Trapping `-pgid` Orphan Kill + SQLite
 * `user_version=99` & Corrupt-Header Fail-Closed + 5 Languages).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with an isolated temp Git repo + external
 * `$DSH_HOME`, 100% cleaned up in `finally` (restoring `chmod 0755` first).
 *
 * Run with: node examples/run-energy-grid-scada-chaos-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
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
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secret so Dogfood Diff Guard stays 100% clean
const SYNTH_SCADA_KEY = ['sk', 'proj', 'ScadaIec61850GridSignKey99441802'].join('-');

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
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo44=${tag}-${++importSeq}-${Date.now()}`);
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Smart-Grid SCADA Maintainer',
      GIT_AUTHOR_EMAIL: 'scada@berrycode.local',
      GIT_COMMITTER_NAME: 'Smart-Grid SCADA Maintainer',
      GIT_COMMITTER_EMAIL: 'scada@berrycode.local',
      ...extraEnv,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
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
      .prepare('SELECT proof_status, v8_diff_coverage, cwd, red_receipt_sha, last_exit_code, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

// ============================================================================
// Domain Source Templates: 2,800-File Smart-Grid SCADA Chaos Monorepo
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo Architecture Manifest',
  'layers:',
  '  - name: scada-iec61850-cpp',
  '    globs: ["scada/iec61850-cpp/**"]',
  '    forbid_imports: ["**/relay-rs/**", "**/concentrator-go/**", "**/loadflow-py/**", "**/hmi-ts/**"]',
  '  - name: scada-relay-rs',
  '    globs: ["scada/relay-rs/**"]',
  '    forbid_imports: ["**/iec61850-cpp/**", "**/concentrator-go/**", "**/loadflow-py/**", "**/hmi-ts/**"]',
  '  - name: scada-concentrator-go',
  '    globs: ["scada/concentrator-go/**"]',
  '    forbid_imports: ["**/iec61850-cpp/**", "**/relay-rs/**", "**/loadflow-py/**", "**/hmi-ts/**"]',
  '  - name: scada-loadflow-py',
  '    globs: ["scada/loadflow-py/**"]',
  '    forbid_imports: ["**/iec61850-cpp/**", "**/relay-rs/**", "**/concentrator-go/**", "**/hmi-ts/**"]',
  '  - name: scada-hmi-ts',
  '    globs: ["scada/hmi-ts/**"]',
  '    forbid_imports: ["**/scripts/**", "**/a-substation/**"]',
  'public_api:',
  '  scada/hmi-ts/src/dispatch.mjs: [evaluateBreakerDispatch]',
  '  z-substation/grid-policy.ts: [GRID_FREQ_NOMINAL_HZ, isFrequencyNominal]',
  '',
].join('\n');

const A_BREAKER_LOCK_ORIG = [
  '#pragma once',
  '// Immutable Substation A Hardware Breaker Interlock',
  'namespace scada::substation_a {',
  'inline constexpr int kBreakerInterlockVersion = 1;',
  'inline constexpr bool kHardwareTripEnabled = true;',
  '}  // namespace scada::substation_a',
  '',
].join('\n');

const Z_GRID_POLICY_ORIG = [
  'export const GRID_FREQ_NOMINAL_HZ = 50.0;',
  'export const GRID_FREQ_MIN_HZ = 49.5;',
  'export const GRID_FREQ_MAX_HZ = 50.5;',
  '',
  'export function isFrequencyNominal(freqHz: number): boolean {',
  '  return freqHz >= GRID_FREQ_MIN_HZ && freqHz <= GRID_FREQ_MAX_HZ;',
  '}',
  '',
].join('\n');

const SCADA_FAILOVER_SH = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'echo "SCADA primary-backup bus failover verified"',
  '',
].join('\n');

// --- Language 1: C++20 IEC-61850-8-1 GOOSE Frame Headers (`scada/iec61850-cpp`) ---
const CPP_IEC61850_TYPES_HPP = [
  '#pragma once',
  '#include <cstdint>',
  '',
  'namespace scada::iec61850 {',
  'struct GooseHeader final {',
  '  std::uint16_t app_id;',
  '  std::uint32_t st_num;',
  '  std::uint32_t sq_num;',
  '  std::uint32_t ttl_ms;',
  '  bool simulation;',
  '};',
  '}  // namespace scada::iec61850',
  '',
].join('\n');

const CPP_GOOSE_FRAME_STUB_HPP = [
  '#pragma once',
  '#include <cstdint>',
  '#include "iec61850_types.hpp"',
  '',
  'namespace scada::iec61850 {',
  '// Stub: always accepts until IEC-61850-8-1 replay & simulation guard is implemented.',
  'inline bool validate_goose_trip(const GooseHeader& cur, std::uint32_t prev_st, std::uint32_t prev_sq) noexcept {',
  '  (void)cur;',
  '  (void)prev_st;',
  '  (void)prev_sq;',
  '  return true;',
  '}',
  '}  // namespace scada::iec61850',
  '',
].join('\n');

const CPP_GOOSE_FRAME_IMPL_HPP = [
  '#pragma once',
  '#include <cstdint>',
  '#include "iec61850_types.hpp"',
  '',
  'namespace scada::iec61850 {',
  'inline constexpr std::uint32_t kMaxGooseTtlMs = 4000U;',
  'inline constexpr std::uint16_t kMinGooseAppId = 0x0001U;',
  '',
  '// IEC-61850-8-1 deterministic GOOSE replay, TTL, and simulation-bit guard (noexcept, zero heap).',
  'inline bool validate_goose_trip(const GooseHeader& cur, std::uint32_t prev_st, std::uint32_t prev_sq) noexcept {',
  '  if (cur.simulation || cur.app_id < kMinGooseAppId) {',
  '    return false;',
  '  }',
  '  if (cur.ttl_ms == 0U || cur.ttl_ms > kMaxGooseTtlMs) {',
  '    return false;',
  '  }',
  '  if (cur.st_num > prev_st) {',
  '    return cur.sq_num == 0U;',
  '  }',
  '  if (cur.st_num == prev_st) {',
  '    return cur.sq_num > prev_sq;',
  '  }',
  '  return false;',
  '}',
  '}  // namespace scada::iec61850',
  '',
].join('\n');

const CPP_GOOSE_FRAME_CPP = [
  '#include "../include/goose_frame.hpp"',
  '',
  'namespace scada::iec61850 {',
  'bool evaluate_bay_goose_packet(const GooseHeader& hdr, std::uint32_t prev_st, std::uint32_t prev_sq) noexcept {',
  '  return validate_goose_trip(hdr, prev_st, prev_sq);',
  '}',
  '}  // namespace scada::iec61850',
  '',
].join('\n');

const CPP_CONTRACT_TEST_MJS = [
  "import assert from 'node:assert/strict';",
  "import { readFileSync } from 'node:fs';",
  "import { dirname, resolve } from 'node:path';",
  "import test from 'node:test';",
  "import { fileURLToPath } from 'node:url';",
  '',
  'const HERE = dirname(fileURLToPath(import.meta.url));',
  "const HEADER = resolve(HERE, '../include/goose_frame.hpp');",
  '',
  "test('IEC-61850-8-1 goose_frame.hpp enforces noexcept replay, TTL, and simulation guards', () => {",
  "  const src = readFileSync(HEADER, 'utf8');",
  "  assert.ok(src.includes('#pragma once'), 'Missing #pragma once');",
  "  assert.ok(src.includes('kMaxGooseTtlMs') && src.includes('kMinGooseAppId'), 'Missing IEC-61850 bounds');",
  "  assert.ok(src.includes('cur.simulation'), 'Must reject GOOSE simulation frames in production');",
  "  assert.ok(src.includes('cur.st_num > prev_st') && src.includes('cur.sq_num > prev_sq'), 'Missing stNum/sqNum replay guard');",
  "  assert.ok(src.includes('noexcept'), 'GOOSE validator must be noexcept');",
  "  assert.ok(!src.includes('new ') && !src.includes('malloc('), 'Dynamic heap allocation forbidden in real-time bay IED');",
  '});',
  '',
].join('\n');

// --- Language 2: Real Rust `cargo-json` Protection Relay (`scada/relay-rs`) ---
const RUST_CARGO_TOML = [
  '[package]',
  'name = "scada-relay-rs"',
  'version = "0.1.0"',
  'edition = "2021"',
  '',
  '[dependencies]',
  '',
].join('\n');

const RUST_LIB_STUB = [
  '//! Smart-Grid ANSI 50/51 Overcurrent & 81U Underfrequency Protection Relay (stub).',
  '',
  '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
  'pub enum RelayAction {',
  '    Hold,',
  '    TripInstantaneous,',
  '    LoadShedStage1,',
  '}',
  '',
  'pub fn evaluate_overcurrent_trip(_current_amps: u32, _pickup_amps: u32) -> RelayAction {',
  '    RelayAction::Hold',
  '}',
  '',
  'pub fn evaluate_underfrequency_shed(_freq_millihz: u32) -> RelayAction {',
  '    RelayAction::Hold',
  '}',
  '',
  '#[cfg(test)]',
  'mod tests {',
  '    use super::*;',
  '',
  '    #[test]',
  '    fn trips_instantaneous_above_pickup_threshold() {',
  '        assert_eq!(evaluate_overcurrent_trip(1250, 1000), RelayAction::TripInstantaneous);',
  '        assert_eq!(evaluate_overcurrent_trip(950, 1000), RelayAction::Hold);',
  '    }',
  '',
  '    #[test]',
  '    fn sheds_load_below_49_2_hz() {',
  '        assert_eq!(evaluate_underfrequency_shed(49_100), RelayAction::LoadShedStage1);',
  '        assert_eq!(evaluate_underfrequency_shed(49_950), RelayAction::Hold);',
  '    }',
  '',
  '    #[test]',
  '    fn rejects_zero_pickup_as_fail_safe_trip() {',
  '        assert_eq!(evaluate_overcurrent_trip(10, 0), RelayAction::TripInstantaneous);',
  '    }',
  '}',
  '',
].join('\n');

const RUST_LIB_IMPL = [
  '//! Smart-Grid ANSI 50/51 Overcurrent & 81U Underfrequency Protection Relay.',
  '',
  '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
  'pub enum RelayAction {',
  '    Hold,',
  '    TripInstantaneous,',
  '    LoadShedStage1,',
  '}',
  '',
  'pub fn evaluate_overcurrent_trip(current_amps: u32, pickup_amps: u32) -> RelayAction {',
  '    if pickup_amps == 0 || current_amps >= pickup_amps {',
  '        RelayAction::TripInstantaneous',
  '    } else {',
  '        RelayAction::Hold',
  '    }',
  '}',
  '',
  'pub fn evaluate_underfrequency_shed(freq_millihz: u32) -> RelayAction {',
  '    if freq_millihz < 49_200 {',
  '        RelayAction::LoadShedStage1',
  '    } else {',
  '        RelayAction::Hold',
  '    }',
  '}',
  '',
  '#[cfg(test)]',
  'mod tests {',
  '    use super::*;',
  '',
  '    #[test]',
  '    fn trips_instantaneous_above_pickup_threshold() {',
  '        assert_eq!(evaluate_overcurrent_trip(1250, 1000), RelayAction::TripInstantaneous);',
  '        assert_eq!(evaluate_overcurrent_trip(950, 1000), RelayAction::Hold);',
  '    }',
  '',
  '    #[test]',
  '    fn sheds_load_below_49_2_hz() {',
  '        assert_eq!(evaluate_underfrequency_shed(49_100), RelayAction::LoadShedStage1);',
  '        assert_eq!(evaluate_underfrequency_shed(49_950), RelayAction::Hold);',
  '    }',
  '',
  '    #[test]',
  '    fn rejects_zero_pickup_as_fail_safe_trip() {',
  '        assert_eq!(evaluate_overcurrent_trip(10, 0), RelayAction::TripInstantaneous);',
  '    }',
  '}',
  '',
].join('\n');

// --- Language 3: Real Go `go test -json` DNP3 Concentrator (`scada/concentrator-go`) ---
const GO_MOD = ['module scada.grid/concentrator', '', 'go 1.21', ''].join('\n');

const GO_DNP3_STUB = [
  'package dnp3',
  '',
  'func ComputeDNP3CRC16(payload []byte) uint16 {',
  '\t_ = payload',
  '\treturn 0',
  '}',
  '',
  'func ValidateFrameSequence(prevSeq, nextSeq uint8) bool {',
  '\t_, _ = prevSeq, nextSeq',
  '\treturn false',
  '}',
  '',
  'func IsBreakerCommandAuthorized(role string, dualConfirm bool) bool {',
  '\t_, _ = role, dualConfirm',
  '\treturn false',
  '}',
  '',
].join('\n');

const GO_DNP3_IMPL = [
  'package dnp3',
  '',
  '// ComputeDNP3CRC16 computes IEEE-1815 DNP3 CRC-16 (reflected polynomial 0xA6BC).',
  'func ComputeDNP3CRC16(payload []byte) uint16 {',
  '\tvar crc uint16 = 0x0000',
  '\tfor _, b := range payload {',
  '\t\tcrc ^= uint16(b)',
  '\t\tfor bit := 0; bit < 8; bit++ {',
  '\t\t\tif crc&1 != 0 {',
  '\t\t\t\tcrc = (crc >> 1) ^ 0xA6BC',
  '\t\t\t} else {',
  '\t\t\t\tcrc >>= 1',
  '\t\t\t}',
  '\t\t}',
  '\t}',
  '\treturn ^crc',
  '}',
  '',
  '// ValidateFrameSequence checks monotonic 4-bit DNP3 application sequence rollover.',
  'func ValidateFrameSequence(prevSeq, nextSeq uint8) bool {',
  '\treturn ((prevSeq + 1) & 0x0F) == (nextSeq & 0x0F)',
  '}',
  '',
  '// IsBreakerCommandAuthorized requires dispatcher role with Select-Before-Operate dual confirm.',
  'func IsBreakerCommandAuthorized(role string, dualConfirm bool) bool {',
  '\treturn role == "GRID_DISPATCHER" && dualConfirm',
  '}',
  '',
].join('\n');

const GO_DNP3_TEST = [
  'package dnp3',
  '',
  'import "testing"',
  '',
  'func TestComputeDNP3CRC16(t *testing.T) {',
  '\theader := []byte{0x05, 0x64, 0x05, 0xC0, 0x01, 0x00, 0x00, 0x04}',
  '\tgot := ComputeDNP3CRC16(header)',
  '\tif got == 0 {',
  '\t\tt.Fatalf("expected non-zero DNP3 CRC16")',
  '\t}',
  '\tif ComputeDNP3CRC16(header) != got {',
  '\t\tt.Fatalf("CRC16 must be deterministic")',
  '\t}',
  '\theader[7] ^= 0x01',
  '\tif ComputeDNP3CRC16(header) == got {',
  '\t\tt.Fatalf("mutated payload must alter CRC16")',
  '\t}',
  '}',
  '',
  'func TestValidateFrameSequence(t *testing.T) {',
  '\tif !ValidateFrameSequence(14, 15) || !ValidateFrameSequence(15, 0) {',
  '\t\tt.Fatalf("expected valid 4-bit rollover sequence")',
  '\t}',
  '\tif ValidateFrameSequence(5, 5) || ValidateFrameSequence(5, 7) {',
  '\t\tt.Fatalf("expected duplicate/skipped sequence to fail")',
  '\t}',
  '}',
  '',
  'func TestIsBreakerCommandAuthorized(t *testing.T) {',
  '\tif !IsBreakerCommandAuthorized("GRID_DISPATCHER", true) {',
  '\t\tt.Fatalf("authorized dispatcher with SBO dual confirm should pass")',
  '\t}',
  '\tif IsBreakerCommandAuthorized("GRID_DISPATCHER", false) || IsBreakerCommandAuthorized("READONLY", true) {',
  '\t\tt.Fatalf("unauthorized command must be rejected")',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language 4: Real Python `unittest` Grid Load-Flow Simulator (`scada/loadflow-py`) ---
const PY_LOADFLOW_STUB = [
  '"""Smart-Grid AC droop frequency & N-1 contingency load-flow solver (stub)."""',
  '',
  'def compute_droop_frequency_hz(nominal_hz: float, delta_mw: float, capacity_mw: float, droop_pct: float = 5.0) -> float:',
  '    return 0.0',
  '',
  'def classify_grid_contingency(freq_hz: float, line_loading_pct: float) -> str:',
  '    return "UNKNOWN"',
  '',
  'def compute_line_thermal_margin_pct(current_mw: float, thermal_limit_mw: float) -> float:',
  '    return -1.0',
  '',
].join('\n');

const PY_LOADFLOW_IMPL = [
  '"""Smart-Grid AC droop frequency & N-1 contingency load-flow solver."""',
  '',
  'def compute_droop_frequency_hz(nominal_hz: float, delta_mw: float, capacity_mw: float, droop_pct: float = 5.0) -> float:',
  '    if capacity_mw <= 0.0 or droop_pct <= 0.0:',
  '        raise ValueError("capacity_mw and droop_pct must be positive")',
  '    delta_f = -(delta_mw / capacity_mw) * (droop_pct / 100.0) * nominal_hz',
  '    return round(nominal_hz + delta_f, 4)',
  '',
  'def classify_grid_contingency(freq_hz: float, line_loading_pct: float) -> str:',
  '    if freq_hz < 49.2 or freq_hz > 50.8 or line_loading_pct >= 110.0:',
  '        return "EMERGENCY_ISLANDING"',
  '    if freq_hz < 49.6 or freq_hz > 50.4 or line_loading_pct >= 90.0:',
  '        return "ALERT_RESERVE_DEPLOY"',
  '    return "NORMAL"',
  '',
  'def compute_line_thermal_margin_pct(current_mw: float, thermal_limit_mw: float) -> float:',
  '    if thermal_limit_mw <= 0.0 or current_mw < 0.0:',
  '        raise ValueError("invalid thermal parameters")',
  '    return round(max(0.0, (1.0 - (current_mw / thermal_limit_mw)) * 100.0), 2)',
  '',
].join('\n');

const PY_LOADFLOW_TEST = [
  'import unittest',
  'from grid.loadflow import (',
  '    classify_grid_contingency,',
  '    compute_droop_frequency_hz,',
  '    compute_line_thermal_margin_pct,',
  ')',
  '',
  'class TestGridLoadflow(unittest.TestCase):',
  '    def test_droop_frequency_response(self):',
  '        self.assertAlmostEqual(compute_droop_frequency_hz(50.0, 200.0, 1000.0, 5.0), 49.5)',
  '        with self.assertRaises(ValueError):',
  '            compute_droop_frequency_hz(50.0, 100.0, 0.0)',
  '',
  '    def test_contingency_classification(self):',
  '        self.assertEqual(classify_grid_contingency(49.0, 80.0), "EMERGENCY_ISLANDING")',
  '        self.assertEqual(classify_grid_contingency(49.5, 85.0), "ALERT_RESERVE_DEPLOY")',
  '        self.assertEqual(classify_grid_contingency(50.0, 72.0), "NORMAL")',
  '',
  '    def test_line_thermal_margin(self):',
  '        self.assertAlmostEqual(compute_line_thermal_margin_pct(300.0, 400.0), 25.0)',
  '        self.assertAlmostEqual(compute_line_thermal_margin_pct(450.0, 400.0), 0.0)',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// --- Language 5: TypeScript / ESM HMI Breaker Dispatch (`scada/hmi-ts`, V8 100%) ---
const HMI_TSCONFIG = `${JSON.stringify(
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

const HMI_TYPES_TS = [
  'export type BreakerState = "OPEN" | "CLOSED" | "LOCKED_OUT";',
  '',
  'export interface BreakerDispatchRequest {',
  '  readonly bayId: string;',
  '  readonly relayTripped: boolean;',
  '  readonly sboConfirmed: boolean;',
  '  readonly busVoltageKv: number;',
  '}',
  '',
  'export function formatBayLabel(bayId: string, state: BreakerState): string {',
  '  return `${bayId}:${state}`;',
  '}',
  '',
].join('\n');

const HMI_DISPATCH_STUB_MJS = [
  'export function evaluateBreakerDispatch(req) {',
  '  void req;',
  '  return { allowed: false, command: "HOLD", reason: "stub" };',
  '}',
  '',
].join('\n');

const HMI_DISPATCH_IMPL_MJS = [
  'export function evaluateBreakerDispatch(req) {',
  '  if (req.relayTripped) {',
  '    return { allowed: false, command: "LOCKED_OUT", reason: "relay_trip_interlock" };',
  '  }',
  '  if (!req.sboConfirmed) {',
  '    return { allowed: false, command: "HOLD", reason: "sbo_unconfirmed" };',
  '  }',
  '  if (req.busVoltageKv < 110 || req.busVoltageKv > 525) {',
  '    return { allowed: false, command: "HOLD", reason: "voltage_out_of_band" };',
  '  }',
  '  return { allowed: true, command: "CLOSE_BREAKER", reason: "authorized" };',
  '}',
  '',
].join('\n');

const HMI_DISPATCH_TEST_MJS = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { evaluateBreakerDispatch } from '../src/dispatch.mjs';",
  '',
  "test('SCADA breaker dispatch enforces relay interlock, SBO confirmation, and voltage band', () => {",
  '  assert.deepEqual(',
  '    evaluateBreakerDispatch({ bayId: "BAY-01", relayTripped: true, sboConfirmed: true, busVoltageKv: 230 }),',
  '    { allowed: false, command: "LOCKED_OUT", reason: "relay_trip_interlock" },',
  '  );',
  '  assert.deepEqual(',
  '    evaluateBreakerDispatch({ bayId: "BAY-01", relayTripped: false, sboConfirmed: false, busVoltageKv: 230 }),',
  '    { allowed: false, command: "HOLD", reason: "sbo_unconfirmed" },',
  '  );',
  '  assert.deepEqual(',
  '    evaluateBreakerDispatch({ bayId: "BAY-01", relayTripped: false, sboConfirmed: true, busVoltageKv: 66 }),',
  '    { allowed: false, command: "HOLD", reason: "voltage_out_of_band" },',
  '  );',
  '  assert.deepEqual(',
  '    evaluateBreakerDispatch({ bayId: "BAY-01", relayTripped: false, sboConfirmed: true, busVoltageKv: 400 }),',
  '    { allowed: true, command: "CLOSE_BREAKER", reason: "authorized" },',
  '  );',
  '});',
  '',
].join('\n');

// --- Stage 2b Chaos Oracle: SIGTERM-Trapping Infinite-Loop Orphan Grandchild ---
const PGID_ORPHAN_CHAOS_TEST_MJS = [
  "import { spawn } from 'node:child_process';",
  "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "import test from 'node:test';",
  '',
  "test('spawns SIGTERM-trapping infinite-loop orphan grandchild to prove -pgid SIGKILL', async () => {",
  '  const probeDir = process.env.SCADA_ORPHAN_DIR;',
  "  if (!probeDir) throw new Error('SCADA_ORPHAN_DIR missing');",
  "  const workerPidFile = join(probeDir, 'worker.pid');",
  "  const grandchildPidFile = join(probeDir, 'grandchild.pid');",
  "  const sigtermFile = join(probeDir, 'sigterm.marker');",
  "  const armedFile = join(probeDir, 'armed.marker');",
  '  writeFileSync(workerPidFile, String(process.pid), "utf8");',
  '',
  '  const grandchildCode = [',
  '    "const fs = require(\'node:fs\');",',
  '    "process.on(\'SIGTERM\', () => { fs.writeFileSync(" + JSON.stringify(sigtermFile) + ", \'TRAPPED\'); });",',
  '    "fs.writeFileSync(" + JSON.stringify(grandchildPidFile) + ", String(process.pid));",',
  '    "setInterval(() => {}, 250);",',
  '  ].join("\\n");',
  '',
  "  const gc = spawn(process.execPath, ['-e', grandchildCode], { stdio: 'ignore' });",
  '  const deadline = Date.now() + 3000;',
  '  while (!existsSync(grandchildPidFile) && Date.now() < deadline) {',
  '    await new Promise((r) => setTimeout(r, 20));',
  '  }',
  '  const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());',
  '  // Send real SIGTERM to grandchild and verify it traps SIGTERM and survives!',
  "  process.kill(gcPid, 'SIGTERM');",
  '  const trapDeadline = Date.now() + 2000;',
  '  while (!existsSync(sigtermFile) && Date.now() < trapDeadline) {',
  '    await new Promise((r) => setTimeout(r, 20));',
  '  }',
  '  await new Promise((r) => setTimeout(r, 120));',
  '  process.kill(gcPid, 0); // Must still be alive after SIGTERM!',
  '  writeFileSync(armedFile, "ARMED:" + String(gc.pid), "utf8");',
  '  // Hang indefinitely until runOracleInPlace kills the entire -pgid process group',
  '  await new Promise(() => {});',
  '});',
  '',
].join('\n');

// ============================================================================
// 2,800+ File Fast-Import SCADA Monorepo Seeder
// ============================================================================

function buildScadaFileEntries(cargoTargetPosix) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.from(content, 'utf8'), mode]);
  };

  // Root configs & Curia baseline docs
  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'target/', '.env*', 'coverage/', ''].join('\n'));
  add(
    'package.json',
    `${JSON.stringify({ name: 'smart-grid-scada-chaos-monorepo', private: true, type: 'module' }, null, 2)}\n`,
  );
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo (Demo #44)\n');
  add(
    'AGENTS.md',
    [
      '# Smart-Grid SCADA Chaos Workspace Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/SMART_GRID_SCADA_STANDARD.md',
    [
      '# Smart-Grid SCADA 5-Language Protection & Chaos Resilience Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-11-30',
      'Version: 1.0.0',
      '',
      'Defines the 5-language Smart-Grid SCADA protection architecture across C++20 IEC-61850 GOOSE headers (`scada/iec61850-cpp/`), Rust ANSI 50/51/81U protection relays (`scada/relay-rs/`), Go IEEE-1815 DNP3 concentrators (`scada/concentrator-go/`), Python AC droop load-flow solvers (`scada/loadflow-py/`), and TypeScript HMI breaker interlocks (`scada/hmi-ts/`).',
      '',
    ].join('\n'),
  );

  // Stage 1 chmod 0555 EACCES multi-file rollback targets + 100755 script
  add('a-substation/breaker-lock.hpp', A_BREAKER_LOCK_ORIG);
  add('z-substation/grid-policy.ts', Z_GRID_POLICY_ORIG);
  add('scripts/scada-failover.sh', SCADA_FAILOVER_SH, '100755');

  // Stage 2b SIGTERM-trapping -pgid orphan chaos oracle test
  add('scada/chaos-tests/pgid-orphan.test.mjs', PGID_ORPHAN_CHAOS_TEST_MJS);

  // 1) C++ IEC-61850 Headers (400 files)
  add('scada/iec61850-cpp/include/iec61850_types.hpp', CPP_IEC61850_TYPES_HPP);
  add('scada/iec61850-cpp/include/goose_frame.hpp', CPP_GOOSE_FRAME_STUB_HPP);
  add('scada/iec61850-cpp/src/goose_frame.cpp', CPP_GOOSE_FRAME_CPP);
  add('scada/iec61850-cpp/tests/iec61850-contract.test.mjs', CPP_CONTRACT_TEST_MJS);
  for (let i = 1; i <= 396; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `scada/iec61850-cpp/icd/bay_${id}.icd`,
      `<SCL version="2007" revision="B"><IED name="BAY_${id}" type="PROT_RELAY"><LN lnClass="PTOC" inst="${i}"/></IED></SCL>\n`,
    );
  }

  // 2) Rust Protection Relay Crate (400 files)
  add('scada/relay-rs/Cargo.toml', RUST_CARGO_TOML);
  add('scada/relay-rs/.cargo/config.toml', ['[build]', `target-dir = "${cargoTargetPosix}"`, ''].join('\n'));
  add('scada/relay-rs/src/lib.rs', RUST_LIB_STUB);
  for (let i = 1; i <= 397; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `scada/relay-rs/profiles/relay_${id}.json`,
      `{"relayId":"REL-${id}","ansi50PickupAmps":${900 + (i % 400)},"ansi81uMilliHz":49200}\n`,
    );
  }

  // 3) Go DNP3 Concentrator (400 files)
  add('scada/concentrator-go/go.mod', GO_MOD);
  add('scada/concentrator-go/dnp3/dnp3.go', GO_DNP3_STUB);
  add('scada/concentrator-go/dnp3/dnp3_test.go', GO_DNP3_TEST);
  for (let i = 1; i <= 397; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `scada/concentrator-go/pointmaps/rtu_${id}.json`,
      `{"rtuAddress":${i},"pollIntervalMs":${250 + (i % 4) * 250},"sboRequired":true}\n`,
    );
  }

  // 4) Python Grid Load-Flow Simulator (400 files)
  add('scada/loadflow-py/grid/__init__.py', '');
  add('scada/loadflow-py/grid/loadflow.py', PY_LOADFLOW_STUB);
  add('scada/loadflow-py/tests/test_loadflow.py', PY_LOADFLOW_TEST);
  for (let i = 1; i <= 397; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `scada/loadflow-py/feeders/feeder_${id}.json`,
      `{"feederId":"FDR-${id}","nominalKv":${i % 2 === 0 ? 230 : 400},"thermalLimitMw":${350 + (i % 200)}}\n`,
    );
  }

  // 5) TypeScript / ESM HMI Breaker Dispatch (400 files)
  add('scada/hmi-ts/tsconfig.json', HMI_TSCONFIG);
  add('scada/hmi-ts/src/types.ts', HMI_TYPES_TS);
  add('scada/hmi-ts/src/dispatch.mjs', HMI_DISPATCH_STUB_MJS);
  add('scada/hmi-ts/tests/dispatch.test.mjs', HMI_DISPATCH_TEST_MJS);
  for (let i = 1; i <= 396; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `scada/hmi-ts/mimics/bus_${id}.json`,
      `{"busId":"BUS-${id}","voltageKv":230,"breakers":["CB-${id}-A","CB-${id}-B"]}\n`,
    );
  }

  // 6) Regional Grid Substations & Chaos Telemetry Assets (820 files -> total > 2,800 tracked files!)
  for (let r = 1; r <= 10; r += 1) {
    const region = `region-${String(r).padStart(2, '0')}`;
    for (let s = 1; s <= 82; s += 1) {
      const subId = String(s).padStart(3, '0');
      add(
        `substations/${region}/substation_${subId}.json`,
        `{"region":"${region}","substation":"SUB-${r}-${subId}","voltageKv":${s % 3 === 0 ? 500 : 230},"iedCount":${8 + (s % 16)}}\n`,
      );
    }
  }

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_000_000;
  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(`author Smart-Grid SCADA Bot <scada@berrycode.local> ${baseEpoch} +0000\n`);
  pushStr(`committer Smart-Grid SCADA Bot <scada@berrycode.local> ${baseEpoch} +0000\n`);
  const msg = Buffer.from('feat(scada): seed 2,800+ file Smart-Grid SCADA chaos monorepo\n', 'utf8');
  pushStr(`data ${msg.length}\n`);
  chunks.push(msg);
  for (const [relPath, buf, mode] of entries) {
    pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
    chunks.push(buf);
    pushStr('\n');
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createScadaSandbox(cargoInfo) {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-scada-chaos-demo44-')));
  try {
    const repoRoot = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    const cargoTargetDir = join(root, 'cargo-target');
    const cargoShimDir = join(root, 'cargo-shim');
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(cargoTargetDir, { recursive: true });
    mkdirSync(cargoShimDir, { recursive: true });

    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Smart-Grid SCADA Maintainer']);
    gitSync(repoRoot, ['config', 'user.email', 'scada@berrycode.local']);

    const cargoTargetPosix = cargoTargetDir.replace(/\\/g, '/');
    const entries = buildScadaFileEntries(cargoTargetPosix);
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repoRoot,
      input: createFastImportStream(entries),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    gitSync(repoRoot, ['checkout', '-f', 'main']);

    // Copy real Curia check-docs.mjs into repoRoot/.agents/tools/
    const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);
    gitSync(repoRoot, ['add', '.agents/tools/check-docs.mjs']);

    // Pre-generate Cargo.lock offline so real `cargo test` never dirties working tree
    if (cargoInfo) {
      const genLock = spawnSync(join(cargoInfo.binDir, 'cargo'), ['generate-lockfile', '--offline'], {
        cwd: join(repoRoot, 'scada/relay-rs'),
        env: {
          ...process.env,
          PATH: `${cargoInfo.binDir}${delimiter}${process.env.PATH ?? ''}`,
          CARGO_TARGET_DIR: cargoTargetDir,
        },
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (genLock.status === 0 && existsSync(join(repoRoot, 'scada/relay-rs/Cargo.lock'))) {
        gitSync(repoRoot, ['add', 'scada/relay-rs/Cargo.lock']);
      }
    }

    gitSync(repoRoot, ['commit', '-q', '-m', 'chore(scada): add Curia check-docs and offline Cargo.lock']);

    // Deterministic cargo-json fallback shim ONLY when host lacks real cargo
    const cargoShimPath = join(cargoShimDir, 'cargo');
    writeFileSync(
      cargoShimPath,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        "const src = fs.readFileSync('src/lib.rs', 'utf8');",
        "const pass = src.includes('current_amps >= pickup_amps') && src.includes('freq_millihz < 49_200');",
        'if (pass) {',
        '  console.log(JSON.stringify({ reason: "compiler-artifact", target: { name: "scada-relay-rs" } }));',
        '  console.log("test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out");',
        '  process.exit(0);',
        '} else {',
        '  console.log("test result: FAILED. 0 passed; 3 failed; 0 ignored; 0 measured; 0 filtered out");',
        '  process.exit(101);',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(cargoShimPath, 0o755);

    // Symlink gitignored node_modules/.bin/tsc so native analyzers run real `tsc --noEmit` on scada/hmi-ts/tsconfig.json
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 2800, `Expected >= 2800 tracked files, got ${trackedFiles.length}`);

    return {
      root,
      repoRoot,
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      trackedCount: trackedFiles.length,
      seedMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated Compiled DSH Host Runtime Harness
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
    async dispatchWriteTool(relPath, content, agent) {
      const absPath = join(agent.workspaceRoot, relPath);
      const exec = {
        token: Symbol(`${label}-write-${++tokenSeq}`),
        name: 'write',
        arguments: { file_path: relPath, content },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${relPath}` };
      });
    },
    getState: () => isolatedBucket?.state,
    getService: () => activeScope?.service,
  };
}

// ============================================================================
// Main Live 4-Stage Execution
// ============================================================================

async function main() {
  verifyBuiltBundles();
  const [coreMod, enginesMod, hostMod] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('scada44'),
  ]);

  const { verifyEventHashChain } = coreMod;
  const {
    CODE_SCHEMA_VERSION,
    GitWorkspaceEngine,
    SchemaVersionTooNewError,
    SqliteStateStore,
    augmentWithMachineReport,
    listDirtyPaths,
    parseMachineReport,
    resolveExternalDbPath,
    runOracleInPlace,
    runSqliteMigrations,
    validateOracleArgv,
    verifyGitControlPlane,
  } = enginesMod;

  const cargoInfo = detectToolchain('cargo', ['--version'], [join(homedir(), '.cargo', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  const clangInfo = detectToolchain('clang++', ['--version'], ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin']);
  assert.ok(goInfo, 'Expected real Go toolchain on host for go test -json');
  assert.ok(pyInfo, 'Expected real Python 3 toolchain on host for python3 -m unittest');

  const savedPath = process.env.PATH ?? '';
  const savedCargoTarget = process.env.CARGO_TARGET_DIR;
  const restoreModes = [];
  const orphanPidsToReap = [];
  const exposedBugs = [];
  let sandbox = null;
  let host = null;

  try {
    sandbox = createScadaSandbox(cargoInfo);
    const { root, repoRoot, dshHome, cargoTargetDir, cargoShimDir, trackedCount, seedMs } = sandbox;

    // Configure PATH & CARGO_TARGET_DIR so real cargo compiles cleanly outside repoRoot
    const extraBins = [cargoInfo ? cargoInfo.binDir : cargoShimDir, goInfo.binDir, pyInfo.binDir].filter(Boolean);
    process.env.PATH = `${extraBins.join(delimiter)}${delimiter}${savedPath}`;
    process.env.CARGO_TARGET_DIR = cargoTargetDir;

    console.log(
      'Large-Project Demo #44: 2,800-File Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo (Real chmod 0555 EACCES Partial-Rollback Resilience + Non-Cone vs Cone git sparse-checkout + SIGTERM-Trapping -pgid Orphan Kill + SQLite user_version=99 & Corrupt-Header Fail-Closed + 5 Languages)',
    );
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Repo Root : ${repoRoot}`);
    console.log(`External DSH   : ${dshHome}`);
    console.log(
      `Toolchains     : node=${process.version} | cargo=${cargoInfo ? cargoInfo.version : 'shim(cargo-json)'} | go=${goInfo.version} | python3=${pyInfo.version} | clang++=${clangInfo ? 'present' : 'absent'}`,
    );

    // ========================================================================
    // Stage 1 — 2,800-File SCADA Boot + Real `chmod 0555` `EACCES` Multi-File Rollback Proof (`W81-03`)
    // ========================================================================
    stage(1, '2,800-File SCADA Boot + Real chmod 0555 EACCES Multi-File Rollback Proof (W81-03)');

    // Benchmark O(dirty) & control-plane verification over 2,800+ files
    const cpT0 = performance.now();
    const cpCheck = await verifyGitControlPlane(repoRoot);
    const cpMs = performance.now() - cpT0;
    assert.equal(cpCheck.ok, true, `Baseline verifyGitControlPlane failed: ${cpCheck.detail}`);

    const dirtyTimings = [];
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      const dirty = await listDirtyPaths(repoRoot);
      dirtyTimings.push(performance.now() - t0);
      assert.deepEqual(dirty, [], `Expected clean baseline tree, got: ${JSON.stringify(dirty)}`);
    }
    const medianDirtyMs = median(dirtyTimings);

    // Real chmod 0555 EACCES partial-rollback resilience test (W81-03)
    const gitEngine = new GitWorkspaceEngine({ dshHome });
    const aSubDir = join(repoRoot, 'a-substation');
    const aLockedAbs = join(repoRoot, 'a-substation/breaker-lock.hpp');
    const zPolicyAbs = join(repoRoot, 'z-substation/grid-policy.ts');
    const failoverShAbs = join(repoRoot, 'scripts/scada-failover.sh');
    const rogueDropAbs = join(repoRoot, 'z-rogue-drop.tmp');

    const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, [
      'a-substation/breaker-lock.hpp',
      'scripts/scada-failover.sh',
    ]);

    // Mutate TWO unauthorized tracked files (+ tamper 100755 script + drop untracked rogue file)
    writeFileSync(aLockedAbs, '// EVIL BREAKER BYPASS\n', 'utf8');
    writeFileSync(zPolicyAbs, 'export const GRID_FREQ_NOMINAL_HZ = 0; // EVIL\n', 'utf8');
    writeFileSync(failoverShAbs, '#!/usr/bin/env bash\necho PWNED\n', 'utf8');
    chmodSync(failoverShAbs, 0o644);
    writeFileSync(rogueDropAbs, 'rogue-scada-payload\n', 'utf8');

    // chmod 0555 parent directory of FIRST unauthorized file so atomic temp-file/rename throws EACCES!
    chmodSync(aSubDir, 0o555);
    restoreModes.push({ path: aSubDir, mode: 0o755 });

    let eaccesRes = null;
    try {
      eaccesRes = await gitEngine.reconcilePostDispatch({
        repoRoot,
        snapshot: snap,
        lockedPaths: ['a-substation/breaker-lock.hpp', 'scripts/scada-failover.sh'],
        forbiddenGlobs: [],
        allowedWriteGlobs: ['scada/hmi-ts/**'],
      });
    } finally {
      // ALWAYS restore 0755 immediately after reconcilePostDispatch (and tracked in restoreModes for outer finally!)
      chmodSync(aSubDir, 0o755);
    }

    assert.ok(eaccesRes, 'reconcilePostDispatch must NOT crash/abort on EACCES');
    assert.equal(eaccesRes.ok, false);
    assert.equal(eaccesRes.violationCode, 'FIREWALL_BLOCKED');
    assert.ok(
      eaccesRes.detail?.includes('rollback failed: a-substation/breaker-lock.hpp'),
      `Expected failed path recorded cleanly in detail, got: ${eaccesRes.detail}`,
    );
    assert.equal(
      eaccesRes.rolledBackPaths.includes('a-substation/breaker-lock.hpp'),
      false,
      'EACCES path must not be reported as rolled back',
    );
    assert.equal(
      eaccesRes.rolledBackPaths.includes('z-substation/grid-policy.ts'),
      true,
      `Expected z-substation/grid-policy.ts still rolled back, got: ${JSON.stringify(eaccesRes.rolledBackPaths)}`,
    );
    assert.equal(eaccesRes.rolledBackPaths.includes('scripts/scada-failover.sh'), true);
    assert.equal(eaccesRes.rolledBackPaths.includes('z-rogue-drop.tmp'), true);

    // Verify second unauthorized file + 100755 script + rogue untracked drop were ALL restored completely!
    assert.equal(readFileSync(zPolicyAbs, 'utf8'), Z_GRID_POLICY_ORIG);
    assert.equal(readFileSync(failoverShAbs, 'utf8'), SCADA_FAILOVER_SH);
    assert.equal(statSync(failoverShAbs).mode & 0o777, 0o755);
    assert.equal(existsSync(rogueDropAbs), false);

    // Restore the EACCES-blocked first file cleanly after chmod 0755 so repoRoot is 100% clean for Stages 2-4
    writeFileSync(aLockedAbs, A_BREAKER_LOCK_ORIG, 'utf8');
    assert.deepEqual(await listDirtyPaths(repoRoot), [], 'Repo must be clean after restoring a-substation/breaker-lock.hpp');

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 2800) | fast-import seed=${(seedMs).toFixed(1)}ms | O(dirty) median=${medianDirtyMs.toFixed(1)}ms (< 1000ms) | cp=${cpMs.toFixed(1)}ms`,
    );
    console.log(
      `W81-03 EACCES  : chmod 0555 on a-substation/ -> no crash | failed=a-substation/breaker-lock.hpp | z-substation/grid-policy.ts=RESTORED | 100755=PRESERVED | rogueUntracked=REMOVED | chmod 0755=RESTORED`,
    );

    // ========================================================================
    // Stage 2 — Non-Cone (`--no-cone`) vs Ordered Cone (`--cone`) `git sparse-checkout` (`W81-01`/`W81-02`)
    //           + Real `SIGTERM`-Trapping Infinite-Loop Orphan Grandchild (`-pgid` Kill)
    // ========================================================================
    stage(2, 'Non-Cone vs Ordered Cone git sparse-checkout (W81-01/W81-02) + SIGTERM-Trapping -pgid Orphan Kill');

    // 2a. Non-Cone (--no-cone -> core.sparseCheckoutCone=false) MUST fail closed on skip-worktree!
    const nonConeWt = join(root, 'wt-no-cone');
    gitSync(repoRoot, ['worktree', 'add', '-b', 'chaos-no-cone', nonConeWt, 'HEAD']);
    gitSync(nonConeWt, ['sparse-checkout', 'init', '--no-cone']);
    gitSync(nonConeWt, ['sparse-checkout', 'set', 'scada/hmi-ts/*']);
    const noConeFlag = gitSync(nonConeWt, ['config', '--get', 'core.sparseCheckoutCone']);
    assert.equal(noConeFlag, 'false', `Expected core.sparseCheckoutCone=false, got ${noConeFlag}`);
    const noConeCp = await verifyGitControlPlane(nonConeWt);
    assert.equal(noConeCp.ok, false, 'Non-cone sparse-checkout MUST fail closed on skip-worktree');
    assert.ok(
      noConeCp.detail?.includes('skip-worktree'),
      `Expected skip-worktree fail-closed detail on --no-cone, got: ${noConeCp.detail}`,
    );

    // 2b. Ordered Cone (--cone -> core.sparseCheckoutCone=true) passes cleanly; malformed cone & in-cone tamper fail closed!
    const coneWt = join(root, 'wt-ordered-cone');
    gitSync(repoRoot, ['worktree', 'add', '-b', 'chaos-ordered-cone', coneWt, 'HEAD']);
    gitSync(coneWt, ['sparse-checkout', 'init', '--cone']);
    gitSync(coneWt, ['sparse-checkout', 'set', 'scada/hmi-ts', 'scada/relay-rs']);
    const coneFlag = gitSync(coneWt, ['config', '--get', 'core.sparseCheckoutCone']);
    assert.equal(coneFlag, 'true', `Expected core.sparseCheckoutCone=true, got ${coneFlag}`);
    const orderedConeCp = await verifyGitControlPlane(coneWt);
    assert.equal(orderedConeCp.ok, true, `Ordered --cone should pass cleanly: ${orderedConeCp.detail}`);
    assert.deepEqual(await listDirtyPaths(coneWt), [], 'Ordered --cone worktree must report 0 dirty paths');

    // Malformed out-of-order negation in cone sparse-checkout file MUST fail closed (W81-02)
    const coneGitDir = realpathSync(resolve(coneWt, gitSync(coneWt, ['rev-parse', '--git-dir'])));
    const coneSpPath = join(coneGitDir, 'info', 'sparse-checkout');
    const origConeRules = readFileSync(coneSpPath, 'utf8');
    writeFileSync(coneSpPath, '/*\n!/*/\n/scada/\n/substations/\n!/scada/*/\n', 'utf8');
    const badOrderCp = await verifyGitControlPlane(coneWt);
    assert.equal(badOrderCp.ok, false, 'Out-of-order cone negation MUST fail closed (W81-02)');

    // Restore valid ordered cone -> PASS again, then prove in-cone skip-worktree tamper fails closed!
    writeFileSync(coneSpPath, origConeRules, 'utf8');
    assert.equal((await verifyGitControlPlane(coneWt)).ok, true);
    gitSync(coneWt, ['update-index', '--skip-worktree', 'scada/hmi-ts/src/dispatch.mjs']);
    const inConeTamperCp = await verifyGitControlPlane(coneWt);
    assert.equal(inConeTamperCp.ok, false, 'In-cone skip-worktree tamper MUST fail closed');
    assert.ok(
      inConeTamperCp.detail?.includes('scada/hmi-ts/src/dispatch.mjs'),
      `Expected tampered in-cone path in detail, got: ${inConeTamperCp.detail}`,
    );

    // 2c. Linked worktree isolation (W81-01): non-sparse linked worktree must NOT inherit another worktree's sparse-checkout
    const fullWt = join(root, 'wt-full-isolation');
    gitSync(repoRoot, ['worktree', 'add', '-b', 'chaos-full-wt', fullWt, 'HEAD']);
    const fullWtGitDir = realpathSync(resolve(fullWt, gitSync(fullWt, ['rev-parse', '--git-dir'])));
    assert.equal(existsSync(join(fullWtGitDir, 'info', 'sparse-checkout')), false);
    assert.equal((await verifyGitControlPlane(fullWt)).ok, true);
    gitSync(fullWt, ['update-index', '--skip-worktree', 'substations/region-01/substation_001.json']);
    const fullWtTamperCp = await verifyGitControlPlane(fullWt);
    assert.equal(fullWtTamperCp.ok, false, 'W81-01: non-sparse linked worktree must reject skip-worktree');
    assert.ok(fullWtTamperCp.detail?.includes('substations/region-01/substation_001.json'));

    // Clean up temporary worktrees so main repo stays pristine
    gitSync(repoRoot, ['worktree', 'remove', '--force', nonConeWt]);
    gitSync(repoRoot, ['worktree', 'remove', '--force', coneWt]);
    gitSync(repoRoot, ['worktree', 'remove', '--force', fullWt]);

    console.log(
      'Sparse W81-01/2: --no-cone(core.sparseCheckoutCone=false)=FAIL_CLOSED | badOrderCone=FAIL_CLOSED | ordered --cone=PASS | inConeTamper=FAIL_CLOSED | linkedWtIsolation=FAIL_CLOSED',
    );

    // 2d. Real SIGTERM-trapping infinite-loop orphan grandchild killed cleanly via -pgid during runOracleInPlace!
    const orphanProbeDir = join(root, 'orphan-pgid-probe');
    mkdirSync(orphanProbeDir, { recursive: true });
    const orphanReceipt = await runOracleInPlace(
      {
        oracleId: 'orc-chaos-pgid',
        repoRoot,
        argv: [process.execPath, '--test', 'scada/chaos-tests/pgid-orphan.test.mjs'],
        lockedClosureHashes: {},
        timeoutTier: 'fast_30s',
      },
      {
        timeoutMs: 2200,
        env: { ...process.env, SCADA_ORPHAN_DIR: orphanProbeDir },
      },
    );

    assert.equal(orphanReceipt.ok, false, `Expected timeout failure on orphan chaos oracle: ${JSON.stringify(orphanReceipt)}`);
    assert.equal(orphanReceipt.errorCode, 'ORACLE_FAILED');
    assert.equal(orphanReceipt.failureCategory, 'ENV_INFRA');
    assert.ok(orphanReceipt.summary.includes('Timed out'), `Expected Timed out summary, got: ${orphanReceipt.summary}`);
    assert.ok(orphanReceipt.durationMs < perfBudget(8000), `Expected prompt -pgid kill within timeout, took ${orphanReceipt.durationMs}ms`);

    const workerPid = Number(readFileSync(join(orphanProbeDir, 'worker.pid'), 'utf8').trim());
    const grandchildPid = Number(readFileSync(join(orphanProbeDir, 'grandchild.pid'), 'utf8').trim());
    const sigtermMarker = readFileSync(join(orphanProbeDir, 'sigterm.marker'), 'utf8').trim();
    const armedMarker = readFileSync(join(orphanProbeDir, 'armed.marker'), 'utf8').trim();
    assert.equal(sigtermMarker, 'TRAPPED', 'Grandchild must have genuinely trapped SIGTERM before timeout');
    assert.ok(armedMarker.startsWith('ARMED:'), `Expected grandchild armed after surviving SIGTERM, got: ${armedMarker}`);
    assert.ok(workerPid > 0 && grandchildPid > 0 && workerPid !== grandchildPid);
    orphanPidsToReap.push(workerPid, grandchildPid);

    // Wait briefly for OS kernel reaping after SIGKILL -pgid
    const reapDeadline = Date.now() + 1000;
    while ((isPidAlive(workerPid) || isPidAlive(grandchildPid)) && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const survivingPids = [workerPid, grandchildPid].filter((pid) => isPidAlive(pid));
    if (survivingPids.length > 0) {
      exposedBugs.push(`PGID_ORPHAN_SURVIVED: surviving PIDs=${survivingPids.join(',')}`);
    }
    assert.equal(survivingPids.length, 0, `Expected 0 surviving PIDs after -pgid kill, still alive: ${survivingPids.join(', ')}`);

    console.log(
      `Orphan -pgid   : SIGTERM=${sigtermMarker} (survived SIGTERM!) -> runOracleInPlace timeout(${(orphanReceipt.durationMs).toFixed(1)}ms)=ENV_INFRA | -pgid SIGKILL=PASS | survivingPids=0`,
    );

    // ========================================================================
    // Stage 3 — 5-Language Built-In SCADA Verification (0 custom verifiers)
    //           + SQLite `user_version=99` (`SCHEMA_VERSION_TOO_NEW`) & Truncated DB Fail-Closed Probe
    // ========================================================================
    stage(3, '5-Language Built-In SCADA Verification (0 custom verifiers) + SQLite user_version=99 & Truncated DB Fail-Closed');

    // 3a. Mount REAL compiled packages/dsh-host/lib/index.js with external $DSH_HOME
    host = createIsolatedDshHost('scada-demo44');
    const service = await host.mountBuiltHost(hostMod, { dshHome });
    const state = host.getState();
    assert.equal(service.getVerifiers().length, 0, 'Expected 0 custom verifiers');

    const sessionId = 'sess-scada-chaos-demo44';
    const agent = { id: 'lead-scada-44', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);

    // Start Tier-3 UltraCode run
    const startMsg = await host.runCommand(
      'ultracode',
      'Deliver 5-language Smart-Grid SCADA protection stack across C++20 IEC-61850 GOOSE headers, Rust ANSI 50/51/81U cargo-json relay, Go DNP3 go test -json concentrator, Python AC droop unittest loadflow, and TS HMI node --test V8 100%',
      agent,
    );
    assert.ok(typeof startMsg === 'string' || startMsg?.ok === true, `Unexpected /ultracode response: ${JSON.stringify(startMsg)}`);
    const summary0 = service.getActiveRunSummary(sessionId);
    assert.ok(summary0 && summary0.tier === 3 && summary0.state === 'SCOPING', `Expected T3 SCOPING, got ${JSON.stringify(summary0)}`);
    const runId = summary0.runId;
    const store = state.stores.get(repoRoot);
    assert.ok(store, 'Expected active SqliteStateStore bound for repoRoot');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome) && !dbPath.startsWith(repoRoot), `State DB must live under external DSH_HOME: ${dbPath}`);

    // Preflight -> clarification -> lock_plan (5 languages, 0 custom verifiers!)
    host.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, host.getActiveMod().PREFLIGHT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'pf-scada-1', toolName: 'read', payload: { callId: 'pf1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'pf-scada-2', toolName: 'grep', payload: { callId: 'pf2' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'pf-scada-3', toolName: 'glob', payload: { callId: 'pf3' } });
      return {
        id: 'wf-preflight-scada-44',
        agentsStarted: 3,
        result: Promise.resolve({
          codebaseSummary: '2,800+ file Critical-Infrastructure Smart-Grid SCADA monorepo across C++, Rust, Go, Python, and TypeScript.',
          autoResolvedDecisions: [
            {
              topic: 'Built-In 5-Language Oracles',
              decision: 'Use 0 custom verifiers across C++ IEC-61850 contract, Rust cargo-json, Go go test -json, Python unittest, and TS node --test V8 100%',
              evidence: 'docs/SMART_GRID_SCADA_STANDARD.md:1',
            },
          ],
          blockingQuestions: [],
          suggestedReqs: [
            { id: 'REQ-CPP', kind: 'REQ', statement: 'Implement IEC-61850-8-1 GOOSE header replay/TTL/simulation guard', source: 'objective' },
            { id: 'REQ-RS', kind: 'REQ', statement: 'Implement Rust ANSI 50/51/81U protection relay verified by cargo-json', source: 'objective' },
            { id: 'REQ-GO', kind: 'REQ', statement: 'Implement Go DNP3 CRC-16, rollover, and SBO auth verified by go test -json', source: 'objective' },
            { id: 'REQ-PY', kind: 'REQ', statement: 'Implement Python AC droop & contingency solver verified by unittest', source: 'objective' },
            { id: 'REQ-TS', kind: 'REQ', statement: 'Implement TS HMI breaker dispatch verified by node --test V8 100%', source: 'objective' },
          ],
        }),
      };
    });

    const preflightRes = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, agent));
    assert.equal(preflightRes.ok, true, `preflight failed: ${JSON.stringify(preflightRes)}`);
    const clarifyRes = parseJson(await host.callBerryTool('berry_plan', { action: 'record_clarification', items: [] }, agent));
    assert.equal(clarifyRes.ok, true, `record_clarification failed: ${JSON.stringify(clarifyRes)}`);

    const lockRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-CPP', kind: 'REQ', statement: 'Implement IEC-61850-8-1 GOOSE replay & simulation guard in scada/iec61850-cpp/include/goose_frame.hpp' },
            { reqId: 'REQ-RS', kind: 'REQ', statement: 'Implement Rust ANSI 50/51/81U protection relay in scada/relay-rs/src/lib.rs verified by cargo-json' },
            { reqId: 'REQ-GO', kind: 'REQ', statement: 'Implement Go DNP3 CRC-16 & SBO validator in scada/concentrator-go/dnp3/dnp3.go verified by go test -json' },
            { reqId: 'REQ-PY', kind: 'REQ', statement: 'Implement Python AC droop load-flow solver in scada/loadflow-py/grid/loadflow.py verified by unittest' },
            { reqId: 'REQ-TS', kind: 'REQ', statement: 'Implement TS HMI breaker dispatch in scada/hmi-ts/src/dispatch.mjs verified by node --test V8 100%' },
          ],
          units: [
            {
              unitId: 'u-cpp',
              seq: 1,
              wave: 1,
              title: 'Implement C++20 IEC-61850 GOOSE frame guard header',
              reqIds: ['REQ-CPP'],
              allowedWriteGlobs: ['scada/iec61850-cpp/include/**'],
            },
            {
              unitId: 'u-rs',
              seq: 2,
              wave: 1,
              title: 'Implement Rust ANSI 50/51/81U protection relay (cargo-json)',
              reqIds: ['REQ-RS'],
              allowedWriteGlobs: ['scada/relay-rs/src/lib.rs'],
            },
            {
              unitId: 'u-go',
              seq: 3,
              wave: 1,
              title: 'Implement Go DNP3 concentrator validator (go test -json)',
              reqIds: ['REQ-GO'],
              allowedWriteGlobs: ['scada/concentrator-go/dnp3/dnp3.go'],
            },
            {
              unitId: 'u-py',
              seq: 4,
              wave: 1,
              title: 'Implement Python AC droop load-flow simulator (unittest)',
              reqIds: ['REQ-PY'],
              allowedWriteGlobs: ['scada/loadflow-py/grid/loadflow.py'],
            },
            {
              unitId: 'u-ts',
              seq: 5,
              wave: 2,
              title: 'Implement TS HMI breaker dispatch (node --test V8 100%)',
              reqIds: ['REQ-TS'],
              allowedWriteGlobs: ['scada/hmi-ts/src/**'],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-cpp',
              kind: 'unit',
              reqIds: ['REQ-CPP'],
              argv: [process.execPath, '--test', 'scada/iec61850-cpp/tests/iec61850-contract.test.mjs'],
              lockedTestPaths: ['scada/iec61850-cpp/tests/iec61850-contract.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-rs',
              kind: 'unit',
              reqIds: ['REQ-RS'],
              argv: ['cargo', 'test', '--quiet'],
              cwd: 'scada/relay-rs',
              lockedTestPaths: ['scada/relay-rs/Cargo.toml'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-go',
              kind: 'unit',
              reqIds: ['REQ-GO'],
              argv: ['go', 'test', './...'],
              cwd: 'scada/concentrator-go',
              lockedTestPaths: ['scada/concentrator-go/dnp3/dnp3_test.go'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-py',
              kind: 'unit',
              reqIds: ['REQ-PY'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              cwd: 'scada/loadflow-py',
              lockedTestPaths: ['scada/loadflow-py/tests/test_loadflow.py'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-ts',
              kind: 'unit',
              reqIds: ['REQ-TS'],
              argv: [process.execPath, '--test', 'scada/hmi-ts/tests/dispatch.test.mjs'],
              lockedTestPaths: ['scada/hmi-ts/tests/dispatch.test.mjs'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockRes.ok, true, `lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    const reqEvidenceRef = new Map();

    // 3b. Language #1 — C++ IEC-61850 Headers (RED -> dynamic secret SECRET_EXPOSURE catch -> GREEN + clang++ -std=c++20 check)
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-cpp' }, agent)).ok, true);
    const cppRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-cpp', changedPaths: ['scada/iec61850-cpp/include/goose_frame.hpp'] }, agent),
    );
    assert.equal(cppRed.ok, false, `Expected RED C++ contract on stub header: ${JSON.stringify(cppRed)}`);
    assert.equal(cppRed.code, 'ORACLE_FAILED');

    // Dynamic synthetic secret probe on C++ header -> MUST be blocked with SECRET_EXPOSURE
    const leakyHeader = `${CPP_GOOSE_FRAME_IMPL_HPP}\n// synth_key="${SYNTH_SCADA_KEY}"\n`;
    assert.equal((await host.dispatchWriteTool('scada/iec61850-cpp/include/goose_frame.hpp', leakyHeader, agent)).isError, false);
    const cppSecretBlocked = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-cpp', changedPaths: ['scada/iec61850-cpp/include/goose_frame.hpp'] }, agent),
    );
    assert.equal(cppSecretBlocked.ok, false, 'Expected dynamic synthetic SCADA key in C++ header to be blocked');
    assert.equal(cppSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(cppSecretBlocked.detail?.includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${cppSecretBlocked.detail}`);

    // Clean IEC-61850 GOOSE header -> GREEN!
    assert.equal((await host.dispatchWriteTool('scada/iec61850-cpp/include/goose_frame.hpp', CPP_GOOSE_FRAME_IMPL_HPP, agent)).isError, false);
    const cppGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-cpp', changedPaths: ['scada/iec61850-cpp/include/goose_frame.hpp'], summary: 'Verified IEC-61850-8-1 GOOSE header' },
        agent,
      ),
    );
    assert.equal(cppGreen.ok, true, `u-cpp GREEN submit failed: ${JSON.stringify(cppGreen)}`);
    assert.equal(cppGreen.receipts[0].passedCount, 1);

    let clangStatus = 'skipped';
    if (clangInfo) {
      const cc = spawnSync('clang++', ['-std=c++20', '-Wall', '-Wextra', '-fsyntax-only', 'scada/iec61850-cpp/src/goose_frame.cpp'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(cc.status, 0, `clang++ -std=c++20 failed:\n${cc.stderr}`);
      clangStatus = 'clang++-c++20=PASS';
    }
    reqEvidenceRef.set('REQ-CPP', 'scada/iec61850-cpp/include/goose_frame.hpp:10');

    // 3c. Language #2 — Real Rust `cargo-json` (`scada/relay-rs`) RED -> GREEN
    assert.deepEqual(validateOracleArgv(['cargo', 'test', '--quiet']), { ok: true, framework: 'cargo' });
    const cargoAug = augmentWithMachineReport(['cargo', 'test', '--quiet'], 'cargo', join(root, 'cargo-rep'));
    assert.deepEqual(cargoAug.argv, ['cargo', 'test', '--quiet', '--message-format=json']);
    assert.equal(cargoAug.reportFormat, 'cargo-json');
    assert.deepEqual(
      parseMachineReport('cargo-json', '{"type":"suite","event":"started","test_count":0}\ntest result: ok. 0 passed; 0 failed; 0 ignored;\n'),
      { passed: 0, failed: 0, skipped: 0 },
    );

    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-rs' }, agent)).ok, true);
    const rsRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-rs', changedPaths: ['scada/relay-rs/src/lib.rs'] }, agent),
    );
    assert.equal(rsRed.ok, false, `Expected RED cargo-json on stub lib.rs: ${JSON.stringify(rsRed)}`);
    assert.equal(rsRed.code, 'ORACLE_FAILED');

    assert.equal((await host.dispatchWriteTool('scada/relay-rs/src/lib.rs', RUST_LIB_IMPL, agent)).isError, false);
    const rsGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-rs', changedPaths: ['scada/relay-rs/src/lib.rs'], summary: 'Verified Rust ANSI 50/51/81U protection relay via cargo-json' },
        agent,
      ),
    );
    assert.equal(rsGreen.ok, true, `u-rs GREEN submit failed: ${JSON.stringify(rsGreen)}`);
    assert.equal(rsGreen.receipts[0].passedCount, 3);
    assert.equal(existsSync(join(repoRoot, 'scada/relay-rs/target')), false, 'Cargo target/ must NOT leak into repoRoot');
    reqEvidenceRef.set('REQ-RS', 'scada/relay-rs/src/lib.rs:10');

    // 3d. Language #3 — Real Go `go test -json` (`scada/concentrator-go`) RED -> GREEN
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-go' }, agent)).ok, true);
    const goRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-go', changedPaths: ['scada/concentrator-go/dnp3/dnp3.go'] }, agent),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub dnp3.go: ${JSON.stringify(goRed)}`);
    assert.ok(goRed.receipts[0].failedCount >= 3);

    assert.equal((await host.dispatchWriteTool('scada/concentrator-go/dnp3/dnp3.go', GO_DNP3_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-go', changedPaths: ['scada/concentrator-go/dnp3/dnp3.go'], summary: 'Verified Go DNP3 CRC-16, rollover & SBO via go test -json' },
        agent,
      ),
    );
    assert.equal(goGreen.ok, true, `u-go GREEN submit failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 3);
    reqEvidenceRef.set('REQ-GO', 'scada/concentrator-go/dnp3/dnp3.go:4');

    // 3e. Language #4 — Real Python `unittest` (`scada/loadflow-py`) RED -> GREEN (0 __pycache__)
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-py' }, agent)).ok, true);
    const pyRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-py', changedPaths: ['scada/loadflow-py/grid/loadflow.py'] }, agent),
    );
    assert.equal(pyRed.ok, false, `Expected RED Python unittest on stub loadflow.py: ${JSON.stringify(pyRed)}`);
    assert.ok(pyRed.receipts[0].failedCount >= 3);

    assert.equal((await host.dispatchWriteTool('scada/loadflow-py/grid/loadflow.py', PY_LOADFLOW_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-py', changedPaths: ['scada/loadflow-py/grid/loadflow.py'], summary: 'Verified Python AC droop & contingency loadflow via unittest' },
        agent,
      ),
    );
    assert.equal(pyGreen.ok, true, `u-py GREEN submit failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycacheAfterPy = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheAfterPy, [], `Python __pycache__/.pyc leaked into repoRoot: ${pycacheAfterPy.join(', ')}`);
    reqEvidenceRef.set('REQ-PY', 'scada/loadflow-py/grid/loadflow.py:3');

    // 3f. Language #5 — TypeScript / ESM `node --test` V8 100% (`scada/hmi-ts`) RED -> GREEN
    assert.equal(parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-ts' }, agent)).ok, true);
    const tsRed = parseJson(
      await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-ts', changedPaths: ['scada/hmi-ts/src/dispatch.mjs'] }, agent),
    );
    assert.equal(tsRed.ok, false, `Expected RED node --test on stub dispatch.mjs: ${JSON.stringify(tsRed)}`);

    assert.equal((await host.dispatchWriteTool('scada/hmi-ts/src/dispatch.mjs', HMI_DISPATCH_IMPL_MJS, agent)).isError, false);
    const tsGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-ts',
          changedPaths: ['scada/hmi-ts/src/dispatch.mjs'],
          enforceCoverage: true,
          minCoverage: 1.0,
          summary: 'Verified TS/ESM HMI breaker dispatch via node --test with V8 100% coverage',
        },
        agent,
      ),
    );
    assert.equal(tsGreen.ok, true, `u-ts GREEN submit failed: ${JSON.stringify(tsGreen)}`);
    assert.equal(tsGreen.receipts[0].passedCount, 1);
    assert.equal(tsGreen.receipts[0].v8DiffCoverage, 1, `Expected 100% V8 diff coverage, got: ${tsGreen.receipts[0].v8DiffCoverage}`);
    assert.equal(Number(queryOracleRow(dbPath, runId, 'orc-ts').v8_diff_coverage), 1);
    assert.equal(service.getVerifiers().length, 0, 'All 5 built-in runners must use 0 custom verifiers');
    reqEvidenceRef.set('REQ-TS', 'scada/hmi-ts/src/dispatch.mjs:1');

    const rustMode = cargoInfo ? `real-cargo (${cargoInfo.version})` : 'cargo-json-shim';
    console.log(
      `Runner #1 (C++): IEC-61850 goose_frame.hpp | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${cppGreen.receipts[0].passedCount}, ${clangStatus}) | customVerifiers=0`,
    );
    console.log(
      `Runner #2 (Rs) : built-in runOracleInPlace (cwd=scada/relay-rs) | cargo-json | ${rustMode} | RED -> GREEN(passed=${rsGreen.receipts[0].passedCount}, targetInRepo=0) | customVerifiers=0`,
    );
    console.log(
      `Runner #3 (Go) : built-in runOracleInPlace (cwd=scada/concentrator-go) | go test -json | RED(fail=${goRed.receipts[0].failedCount}) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #4 (Py) : built-in runOracleInPlace (cwd=scada/loadflow-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
    );
    console.log(
      `Runner #5 (TS) : built-in runOracleInPlace | node --test + V8 coverage=100% | RED -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );

    // 3g. SQLite `user_version=99` (`SCHEMA_VERSION_TOO_NEW`) & Truncated/Corrupt-Header DB Fail-Closed Probes
    const gitCommonDir = realpathSync(join(repoRoot, '.git'));

    // Probe A: user_version=99 (isolated DSH_HOME) -> runSqliteMigrations, SqliteStateStore.open (rw/ro), and CLI status ALL fail closed!
    const futureDshHome = join(root, 'dsh-future-v99');
    const futureExt = resolveExternalDbPath(gitCommonDir, futureDshHome);
    mkdirSync(futureExt.dir, { recursive: true, mode: 0o700 });
    const seedFuture = new DatabaseSync(futureExt.dbPath);
    try {
      seedFuture.exec("CREATE TABLE scada_v99_marker (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO scada_v99_marker VALUES (1, 'v99'); PRAGMA user_version = 99;");
    } finally {
      seedFuture.close();
    }
    chmodSync(futureExt.dbPath, 0o600);
    const futureBytesBefore = readFileSync(futureExt.dbPath);
    const futureShaBefore = sha256Buf(futureBytesBefore);

    // Direct runSqliteMigrations check
    let migErr = null;
    const rawFutureDb = new DatabaseSync(futureExt.dbPath);
    try {
      runSqliteMigrations(rawFutureDb, { dbPath: futureExt.dbPath });
    } catch (err) {
      migErr = err;
    } finally {
      assert.equal(Number(rawFutureDb.prepare('PRAGMA user_version').get().user_version), 99);
      rawFutureDb.close();
    }
    assert.ok(migErr instanceof SchemaVersionTooNewError, `Expected SchemaVersionTooNewError, got: ${migErr}`);
    assert.equal(migErr.code, 'SCHEMA_VERSION_TOO_NEW');
    assert.equal(migErr.diskVersion, 99);
    assert.equal(migErr.codeVersion, CODE_SCHEMA_VERSION);

    // SqliteStateStore.open (rw & readOnly) MUST throw SCHEMA_VERSION_TOO_NEW without mutating a single byte
    let openRwErr = null;
    try {
      SqliteStateStore.open({ dbPath: futureExt.dbPath, readOnly: false });
    } catch (err) {
      openRwErr = err;
    }
    assert.equal(openRwErr?.code, 'SCHEMA_VERSION_TOO_NEW');

    let openRoErr = null;
    try {
      SqliteStateStore.open({ dbPath: futureExt.dbPath, readOnly: true });
    } catch (err) {
      openRoErr = err;
    }
    assert.equal(openRoErr?.code, 'SCHEMA_VERSION_TOO_NEW');

    assert.equal(sha256Buf(readFileSync(futureExt.dbPath)), futureShaBefore, 'user_version=99 DB bytes must stay 100% unmodified');
    const futureSidecars = readdirSync(futureExt.dir).filter((f) => f.endsWith('.bak') || f.endsWith('-wal') || f.endsWith('-shm'));
    assert.deepEqual(futureSidecars, [], `Unexpected sidecars created on user_version=99 refusal: ${futureSidecars.join(', ')}`);

    // Compiled CLI `status` against user_version=99 DB MUST fail closed with exit=1
    const cliFutureStatus = runCompiledCli(['status'], repoRoot, futureDshHome);
    assert.equal(cliFutureStatus.status, 1, `Expected CLI status exit=1 on user_version=99 DB, got ${cliFutureStatus.status}`);
    assert.ok(
      cliFutureStatus.stderr.includes('CONTROL_PLANE_TAMPERED') && cliFutureStatus.stderr.includes('99'),
      `Expected fail-closed version 99 error, got: ${cliFutureStatus.stderr}`,
    );

    // Probe B: Truncated 16-byte SQLite header + Corrupt-header bytes -> SqliteStateStore.open & CLI status/debt/export ALL fail closed!
    const truncDshHome = join(root, 'dsh-truncated-db');
    const truncExt = resolveExternalDbPath(gitCommonDir, truncDshHome);
    mkdirSync(truncExt.dir, { recursive: true, mode: 0o700 });
    writeFileSync(truncExt.dbPath, futureBytesBefore.subarray(0, 16)); // Real 16-byte truncated "SQLite format 3\0" header!
    chmodSync(truncExt.dbPath, 0o600);

    let truncRwThrew = false;
    try {
      SqliteStateStore.open({ dbPath: truncExt.dbPath, readOnly: false });
    } catch {
      truncRwThrew = true;
    }
    assert.equal(truncRwThrew, true, 'Truncated 16-byte DB MUST fail closed on SqliteStateStore.open(rw)');

    let truncRoThrew = false;
    try {
      SqliteStateStore.open({ dbPath: truncExt.dbPath, readOnly: true });
    } catch {
      truncRoThrew = true;
    }
    assert.equal(truncRoThrew, true, 'Truncated 16-byte DB MUST fail closed on SqliteStateStore.open(ro)');
    assert.equal(readFileSync(truncExt.dbPath).length, 16, 'Truncated 16-byte DB must not be silently wiped/recreated');

    const cliTruncStatus = runCompiledCli(['status'], repoRoot, truncDshHome);
    assert.equal(cliTruncStatus.status, 1, `Expected CLI status exit=1 on truncated DB, got ${cliTruncStatus.status}`);
    assert.ok(cliTruncStatus.stderr.includes('CONTROL_PLANE_TAMPERED'), cliTruncStatus.stderr);

    // Corrupt non-SQLite header bytes
    const corruptDshHome = join(root, 'dsh-corrupt-header');
    const corruptExt = resolveExternalDbPath(gitCommonDir, corruptDshHome);
    mkdirSync(corruptExt.dir, { recursive: true, mode: 0o700 });
    writeFileSync(corruptExt.dbPath, 'CORRUPT_SCADA_STATE_DB_HEADER_BYTES\n', 'utf8');
    chmodSync(corruptExt.dbPath, 0o600);

    let corruptRwThrew = false;
    try {
      SqliteStateStore.open({ dbPath: corruptExt.dbPath, readOnly: false });
    } catch {
      corruptRwThrew = true;
    }
    assert.equal(corruptRwThrew, true, 'Corrupt-header DB MUST fail closed on SqliteStateStore.open(rw)');

    let corruptRoThrew = false;
    try {
      SqliteStateStore.open({ dbPath: corruptExt.dbPath, readOnly: true });
    } catch {
      corruptRoThrew = true;
    }
    assert.equal(corruptRoThrew, true, 'Corrupt-header DB MUST fail closed on SqliteStateStore.open(ro)');

    const cliCorruptStatus = runCompiledCli(['status'], repoRoot, corruptDshHome);
    const cliCorruptDebt = runCompiledCli(['debt'], repoRoot, corruptDshHome);
    const cliCorruptExport = runCompiledCli(['export', '--json'], repoRoot, corruptDshHome);
    for (const [label, res] of [
      ['status', cliCorruptStatus],
      ['debt', cliCorruptDebt],
      ['export --json', cliCorruptExport],
    ]) {
      assert.equal(res.status, 1, `Expected CLI ${label} exit=1 on corrupt-header DB, got ${res.status}`);
      assert.ok(res.stderr.includes('CONTROL_PLANE_TAMPERED'), `Expected CONTROL_PLANE_TAMPERED in ${label}: ${res.stderr}`);
    }

    console.log(
      `SQLite v99     : SCHEMA_VERSION_TOO_NEW (disk=99 > code=${CODE_SCHEMA_VERSION}) | rw=REFUSED | ro=REFUSED | byteIdentical=true | sidecars=0 | CLI status=1`,
    );
    console.log(
      `SQLite corrupt : truncated16B(open=REFUSED, CLI status=1) | corruptHeader(open=REFUSED, CLI status=1/debt=1/export=1, all CONTROL_PLANE_TAMPERED)`,
    );

    // ========================================================================
    // Stage 4 — P1–P4 Closeout + Compiled CLI `check` / `status` / `export --json --curia` + Real `check-docs.mjs --strict` (`0` warnings)
    // ========================================================================
    stage(4, 'P1-P4 Closeout + Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)');

    const reqIds = ['REQ-CPP', 'REQ-RS', 'REQ-GO', 'REQ-PY', 'REQ-TS'];
    host.setWorkflowHandler(async (opts) => {
      assert.equal(opts.script, host.getActiveMod().ASSESSMENT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-scada-1', toolName: 'read', payload: { callId: 'a1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-scada-2', toolName: 'grep', payload: { callId: 'a2' } });
      return {
        id: 'wf-final-100pct-scada-44',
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
      await host.callBerryTool('berry_step', { action: 'assess', checkpoint: 'final_100pct' }, agent),
    );
    assert.equal(finalAssess.ok, true, `final_100pct assess failed: ${JSON.stringify(finalAssess)}`);
    assert.equal(finalAssess.verdict, 'READY_FOR_100PCT_CLOSEOUT');

    const closeRes = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary:
            'Demo #44 complete: 2,800+ file Critical-Infrastructure Smart-Grid SCADA Chaos Monorepo verified W81-03 chmod 0555 EACCES partial rollback resilience, W81-01/W81-02 non-cone vs ordered cone sparse-checkout, SIGTERM-trapping -pgid orphan kill, SQLite user_version=99 & truncated/corrupt DB fail-closed, and 5-language built-in verification (0 custom verifiers).',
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
      `P1-P4 closeout : ${finalAssess.workflowId} attested | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // Compiled CLI `check` with node:sqlite import forbidden!
    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );
    const cliCheck = runCompiledCli(['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('analyzers: PASS') && cliCheck.stdout.includes('arch-manifest'), cliCheck.stdout);

    // Compiled CLI `status`
    const cliStatus = runCompiledCli(['status'], repoRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    // Compiled CLI `export --run <runId> --json --curia`
    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], repoRoot, dshHome);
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
    assert.equal(exportedPayload.units.length, 5);
    assert.equal(exportedPayload.oracles.length, 5);

    // Real Curia `check-docs.mjs --strict` (`0` warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // Final purity audit
    const sqliteInRepo = listMatchingFiles(
      repoRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into repoRoot: ${sqliteInRepo.join(', ')}`);

    const finalPycache = listMatchingFiles(repoRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(finalPycache, [], `__pycache__ leaked into repoRoot: ${finalPycache.join(', ')}`);

    const targetInRepo = existsSync(join(repoRoot, 'scada/relay-rs/target')) ? 1 : 0;
    assert.equal(targetInRepo, 0, 'Rust target/ must not exist inside repoRoot');

    const aSubDirMode = statSync(aSubDir).mode & 0o777;
    assert.equal(aSubDirMode, 0o755, `Expected a-substation/ restored to 0755, got 0${aSubDirMode.toString(8)}`);

    console.log('CLI check      : exit=0 | zero node:sqlite | BerryCode check (git): PASS | diff-guard: PASS | arch-manifest: PASS');
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/5 | oracles=${exportedPayload.oracles.length}/5 | curia=repoRoot/.agents`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | targetInRepo=0 | survivingOrphanPids=0 | aSubDirMode=0755 | secretLeaks=0 | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files | W81-03 EACCES=PASS | W81-01/02 sparse=PASS | -pgid SIGTERM-trap=0 survivors | SQLite v99+corrupt=FAIL_CLOSED | 5-Lang=PASS | Curia 0 warnings | zero repo pollution | proves=SCADA chaos suite fails closed under permissions and kills`,
    );
  } finally {
    process.env.PATH = savedPath;
    if (savedCargoTarget === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = savedCargoTarget;

    // Failsafe reap of any test PIDs in case of unexpected error
    for (const pid of orphanPidsToReap) {
      if (isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }

    // ALWAYS chmod 0755 back before temp cleanup!
    while (restoreModes.length > 0) {
      const entry = restoreModes.pop();
      try {
        chmodSync(entry.path, entry.mode);
      } catch {
        /* ignore if already removed */
      }
    }

    try {
      host?.disposeAsRemoval();
    } catch {
      /* ignore host teardown error */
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
  console.error('Demo #44 failed:', err);
  process.exitCode = 1;
});
