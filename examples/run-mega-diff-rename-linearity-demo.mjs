#!/usr/bin/env node
/**
 * Large-Project Demo #65:
 * 8,500-File Data Platform — mega-diff linearity torture:
 *   5MB single TS file (100k lines) + 50,000-line unified diff + 500-hop rename chains (R050)
 *   + 20MB binary .pack delta + diff.renameLimit  vs  compiled bundles.
 *
 * Architecture:
 *   - A single work repo seeded via `git fast-import` with 8,500+ files
 *     (etl-ts TS+vitest, stream-go real `go test -json`, quality-py real `unittest`),
 *     a 5MB / 100,000-line generated TS mega-file, a 20MB binary segment, 500 security-guard
 *     files, and a 500-hop rename chain committed as 502 fast-import commits.
 *   - `diff.renameLimit=1000` is set as repo config so 500 simultaneous R050 renames are
 *     detected (the default skips them); it is a NON-security config key, so the hardened
 *     control-plane digest is unaffected.
 *
 * Stages:
 *   1. MEGA-DIFF LINEARITY: the 5MB mega-file is modified in the working tree to produce a
 *      ~50,000-line unified diff whose ONLY slop (`as any` at line 99,990 + one EMPTY_CATCH at
 *      line 99,992) lives in the LAST hunk. runDiffGuard must catch BOTH in < 3s (O(N) proof,
 *      ms recorded at 10k / 25k / 50k diff lines). Compiled CLI `check` on the dirty mega-diff
 *      must stay within the mega-diff budget (diff-guard FAIL, analyzers ok, no hang).
 *   2. RENAME CHAINS: 500-file rename (guards/guard_NNN.ts -> archive/notes_NNN.ts) at exactly
 *      R050 similarity with diff.renameLimit=1000 — parseUnifiedDiff oldPath tracking must hold
 *      across ALL 500 renames (500 SECURITY_GUARD_REGRESSION findings at the NEW non-security
 *      paths). renameLimit=10 positive control skips rename detection. A literal 500-hop chain
 *      (guards/auth_chain.ts -> ... -> misc/chain_end.ts) still exposes security-guard rename
 *      evasion at the chain end via oldPath.
 *   3. BINARY DELTA: a real 20MB git .pack delta (pack-objects + index-pack + verify-pack).
 *      decodeDiffBytes must NUL-skip it (return null) in < 500ms and must NOT misclassify it as
 *      UTF-16 (false-positive watch). buildHostGitDiff / CLI skip the 20MB untracked .pack and a
 *      sub-2MB NUL binary without crash/hang; a small untracked UTF-16 slop file is still decoded
 *      and caught (NUL-skip is not over-skipping). `git diff --binary` feeds runDiffGuard cleanly.
 *   4. 3-language built-in oracles + T2 closeout + compiled CLI check/status/export --curia
 *      + check-docs --strict (0 warnings) + zero-pollution audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`, `packages/dsh-host/lib/client.js`,
 * and `packages/cli/lib/bin.js` with an isolated temp Git repo + external `$DSH_HOME`,
 * 100% cleaned in `finally`. Secrets are assembled dynamically.
 *
 * Run with: node examples/run-mega-diff-rename-linearity-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzerRan, checkAnalyzersGreen, checkHeadlineNonGitSkipped, cliCheckAnalyzersSummary, cliCheckSummary, parseDiffGuardLine, summarizeAnalyzers } from './lib/cli-check-output.mjs';
import { perfBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean.
const SYNTH_ETL_API_KEY = ['sk', 'proj', 'EtlPipelineApiKey65081726'].join('-');
const SYNTH_STREAM_TOKEN = ['ghp', 'StreamJobToken65081726'].join('_');

const MEGA_REL = 'services/etl-ts/src/mega_pipeline.ts';
const ETL_REL = 'services/etl-ts/src/etl.ts';
const STREAM_REL = 'services/stream-go/pkg/stream/stream.go';
const QUALITY_REL = 'services/quality-py/quality/rules.py';
const SEG_REL = 'warehouse/segment_01.bin';
const CHAIN_START_REL = 'guards/auth_chain.ts';
const CHAIN_END_REL = 'misc/chain_end.ts';
const RENAMES = 500;
const CHAIN_HOPS = 500;
const MEGA_LINES = 100_000;

const tStart = performance.now();
const hr = () => console.log('─'.repeat(80));
const stage = (num, title) => {
  console.log(`\n[Stage ${num}] ${title}`);
  hr();
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file://') &&
      context.parentURL.includes('/packages/')
    ) {
      const tsCandidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
      if (existsSync(tsCandidate)) return nextResolve(pathToFileURL(tsCandidate).href, context);
    }
    return nextResolve(specifier, context);
  },
});

function verifyBuiltBundles() {
  assert.ok(existsSync(HOST_BUNDLE), `Missing compiled host bundle: ${HOST_BUNDLE}`);
  assert.ok(existsSync(CLIENT_BUNDLE), `Missing compiled client bundle: ${CLIENT_BUNDLE}`);
  assert.ok(existsSync(CLI_BUNDLE), `Missing compiled CLI bundle: ${CLI_BUNDLE}`);
  assert.ok(existsSync(TSC_BIN), `Missing workspace tsc binary: ${TSC_BIN}`);
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo65=${tag}-${++importSeq}-${Date.now()}`);
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Data Platform Maintainer',
  GIT_AUTHOR_EMAIL: 'data@berrycode.local',
  GIT_COMMITTER_NAME: 'Data Platform Maintainer',
  GIT_COMMITTER_EMAIL: 'data@berrycode.local',
};

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  }).trim();
}

function gitProbe(cwd, args, extraEnv = {}) {
  const proc = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, LC_ALL: 'C', ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function parseJson(res) {
  assert.ok(res && typeof res.content === 'string', `Expected tool result string, got: ${JSON.stringify(res)}`);
  return JSON.parse(res.content);
}

function detectToolchain(binName, versionArgs, extraDirs = []) {
  const candidates = [];
  for (const dir of [...extraDirs, ...(process.env.PATH ?? '').split(delimiter)]) {
    if (dir && existsSync(join(dir, binName)) && !candidates.includes(dir)) candidates.push(dir);
  }
  for (const dir of candidates) {
    const binPath = join(dir, binName);
    const res = spawnSync(binPath, versionArgs, { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && (res.stdout.trim() || res.stderr.trim())) {
      return { binDir: dir, version: (res.stdout.trim() || res.stderr.trim()).split('\n')[0] };
    }
  }
  return null;
}

function runCompiledCli(args, cwd, dshHome, extraNodeArgs = [], timeout = 90_000) {
  const proc = spawnSync(process.execPath, ['--no-warnings', ...extraNodeArgs, CLI_BUNDLE, ...args], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function listMatchingFiles(dirRoot, testFn) {
  const found = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (testFn(ent.name, true, abs)) found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
        walk(abs);
      } else if (testFn(ent.name, false, abs)) {
        found.push(relative(dirRoot, abs).replace(/\\/g, '/'));
      }
    }
  };
  if (existsSync(dirRoot)) walk(dirRoot);
  return found.sort();
}

const utf16le = (s) => Buffer.from(s, 'utf16le');
const pad72 = (s) => s.padEnd(72, ' ');

// Deterministic xorshift32 PRNG for the 20MB binary segment (fast, reproducible, NUL-bearing).
function fillBinary(buf, seed) {
  let s = seed >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    buf[i] = s & 0xff;
  }
  return buf;
}

// ============================================================================
// Domain Source Templates: 8,500+ File Data Platform (3 languages)
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Data Platform Architecture Manifest',
  'layers:',
  '  - name: etl-ts',
  '    globs: ["services/etl-ts/**"]',
  '    forbid_imports: ["**/stream-go/**", "**/quality-py/**"]',
  '  - name: stream-go',
  '    globs: ["services/stream-go/**"]',
  '    forbid_imports: ["**/etl-ts/**", "**/quality-py/**"]',
  '  - name: quality-py',
  '    globs: ["services/quality-py/**"]',
  '    forbid_imports: ["**/etl-ts/**", "**/stream-go/**"]',
  'public_api:',
  '  services/etl-ts/src/etl.ts: [extractRowCount, transformBatch, estimatePipelineBytes]',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify({ name: 'data-platform', private: true, type: 'module' }, null, 2)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/etl-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const ETL_TSCONFIG_JSON = `${JSON.stringify(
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

// --- Language #1: etl-ts (TS + vitest) ---
const ETL_STUB_TS = [
  'export function extractRowCount(_rawRecords: number, _sampleRate: number): number {',
  '  return 0;',
  '}',
  '',
  'export function transformBatch(_batchSize: number, _parallelism: number): number {',
  '  return 0;',
  '}',
  '',
  'export function estimatePipelineBytes(_records: number, _avgBytes: number): number {',
  '  return -1;',
  '}',
  '',
].join('\n');

const ETL_IMPL_TS = [
  'export function extractRowCount(rawRecords: number, sampleRate: number): number {',
  '  if (rawRecords <= 0 || sampleRate <= 0) {',
  '    return 0;',
  '  }',
  '  return Math.ceil(rawRecords / sampleRate);',
  '}',
  '',
  'export function transformBatch(batchSize: number, parallelism: number): number {',
  '  if (batchSize <= 0) {',
  '    return 0;',
  '  }',
  '  if (parallelism <= 1) {',
  '    return batchSize;',
  '  }',
  '  return Math.ceil(batchSize / parallelism);',
  '}',
  '',
  'export function estimatePipelineBytes(records: number, avgBytes: number): number {',
  '  if (records <= 0 || avgBytes <= 0) {',
  '    return 0;',
  '  }',
  '  return records * avgBytes;',
  '}',
  '',
].join('\n');

const ETL_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { estimatePipelineBytes, extractRowCount, transformBatch } from '../src/etl.ts';",
  '',
  "describe('etl-ts extract & transform engine', () => {",
  "  it('extracts row counts with ceiling and zero guards', () => {",
  '    expect(extractRowCount(900, 300)).toBe(3);',
  '    expect(extractRowCount(1000, 300)).toBe(4);',
  '    expect(extractRowCount(0, 300)).toBe(0);',
  '    expect(extractRowCount(900, 0)).toBe(0);',
  '  });',
  '',
  "  it('transforms batches across parallelism deterministically', () => {",
  '    expect(transformBatch(100, 1)).toBe(100);',
  '    expect(transformBatch(100, 4)).toBe(25);',
  '    expect(transformBatch(0, 4)).toBe(0);',
  '  });',
  '',
  "  it('estimates pipeline bytes from records and average size', () => {",
  '    expect(estimatePipelineBytes(10, 256)).toBe(2560);',
  '    expect(estimatePipelineBytes(0, 256)).toBe(0);',
  '    expect(estimatePipelineBytes(10, 0)).toBe(0);',
  '  });',
  '});',
  '',
].join('\n');

// --- Language #2: stream-go (real `go test -json`) ---
const GO_MOD = ['module berrycode.local/stream-go', '', 'go 1.21', ''].join('\n');

const GO_STREAM_STUB = [
  'package stream',
  '',
  '// ContractVersion is the shared etl -> stream job contract.',
  'const ContractVersion = "STREAM-2026.1"',
  '',
  'type Job struct {',
  '\tTopicID         string',
  '\tContractVersion string',
  '\tPartitions      int64',
  '\tThroughputMB    int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed       bool',
  '\tTotalThroughput int64',
  '\tReason        string',
  '}',
  '',
  '// PlanStream (stub) ignores contract, partition and throughput-cap checks.',
  'func PlanStream(job Job) Decision {',
  '\treturn Decision{Allowed: true, TotalThroughput: job.Partitions * job.ThroughputMB, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_STREAM_IMPL = [
  'package stream',
  '',
  '// ContractVersion is the shared etl -> stream job contract.',
  'const ContractVersion = "STREAM-2026.1"',
  '',
  'type Job struct {',
  '\tTopicID         string',
  '\tContractVersion string',
  '\tPartitions      int64',
  '\tThroughputMB    int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed       bool',
  '\tTotalThroughput int64',
  '\tReason        string',
  '}',
  '',
  '// PlanStream applies contract-version, partition, throughput and cap rules.',
  'func PlanStream(job Job) Decision {',
  '\tif job.ContractVersion != ContractVersion {',
  '\t\treturn Decision{Allowed: false, TotalThroughput: 0, Reason: "STALE_CONTRACT"}',
  '\t}',
  '\tif job.Partitions <= 0 {',
  '\t\treturn Decision{Allowed: false, TotalThroughput: 0, Reason: "INVALID_PARTITIONS"}',
  '\t}',
  '\tif job.ThroughputMB <= 0 {',
  '\t\treturn Decision{Allowed: false, TotalThroughput: 0, Reason: "INVALID_THROUGHPUT"}',
  '\t}',
  '\tif job.ThroughputMB > 512 {',
  '\t\treturn Decision{Allowed: false, TotalThroughput: 0, Reason: "THROUGHPUT_CAP_EXCEEDED"}',
  '\t}',
  '\treturn Decision{Allowed: true, TotalThroughput: job.Partitions * job.ThroughputMB, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_STREAM_TEST = [
  'package stream',
  '',
  'import "testing"',
  '',
  'func TestPlanWithinBudget(t *testing.T) {',
  '\td := PlanStream(Job{TopicID: "TP-1", ContractVersion: ContractVersion, Partitions: 8, ThroughputMB: 256})',
  '\tif !d.Allowed || d.TotalThroughput != 2048 || d.Reason != "PLANNED" {',
  '\t\tt.Fatalf("expected planned 2048 throughput, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsThroughputCap(t *testing.T) {',
  '\td := PlanStream(Job{TopicID: "TP-2", ContractVersion: ContractVersion, Partitions: 8, ThroughputMB: 1024})',
  '\tif d.Allowed || d.Reason != "THROUGHPUT_CAP_EXCEEDED" {',
  '\t\tt.Fatalf("expected THROUGHPUT_CAP_EXCEEDED, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsStaleContract(t *testing.T) {',
  '\td := PlanStream(Job{TopicID: "TP-3", ContractVersion: "STREAM-1999.9", Partitions: 8, ThroughputMB: 256})',
  '\tif d.Allowed || d.Reason != "STALE_CONTRACT" {',
  '\t\tt.Fatalf("expected STALE_CONTRACT rejection, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsInvalidPartitions(t *testing.T) {',
  '\td := PlanStream(Job{TopicID: "TP-4", ContractVersion: ContractVersion, Partitions: 0, ThroughputMB: 256})',
  '\tif d.Allowed || d.Reason != "INVALID_PARTITIONS" {',
  '\t\tt.Fatalf("expected INVALID_PARTITIONS rejection, got %+v", d)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: quality-py (real `unittest`) ---
const PY_QUALITY_STUB = [
  'def quality_score(passed, total):',
  '    return 0',
  '',
  'def dedup_ratio(unique, total):',
  '    return 0',
  '',
  'def fallback_profile(profile):',
  '    return ["default"]',
  '',
].join('\n');

const PY_QUALITY_IMPL = [
  '"""Deterministic data-quality scoring / dedup / fallback rules."""',
  '',
  'def quality_score(passed, total):',
  '    if total <= 0:',
  '        return 0',
  '    return round(passed * 100 / total)',
  '',
  'def dedup_ratio(unique, total):',
  '    if total <= 0:',
  '        return 0',
  '    return round(unique * 100 / total)',
  '',
  'def fallback_profile(profile):',
  '    if not profile:',
  '        return ["default"]',
  '    parts = profile.split("_")',
  '    if len(parts) == 2:',
  '        return [profile, parts[0], "default"]',
  '    return [profile, "default"]',
  '',
].join('\n');

const PY_QUALITY_TEST = [
  'import unittest',
  '',
  'from quality.rules import dedup_ratio, fallback_profile, quality_score',
  '',
  'class TestDataQuality(unittest.TestCase):',
  '    def test_quality_score(self):',
  '        self.assertEqual(quality_score(75, 100), 75)',
  '        self.assertEqual(quality_score(0, 100), 0)',
  '        self.assertEqual(quality_score(50, 0), 0)',
  '',
  '    def test_dedup_ratio(self):',
  '        self.assertEqual(dedup_ratio(80, 100), 80)',
  '        self.assertEqual(dedup_ratio(0, 100), 0)',
  '        self.assertEqual(dedup_ratio(10, 0), 0)',
  '',
  '    def test_fallback_profile(self):',
  '        self.assertEqual(fallback_profile("etl_v2"), ["etl_v2", "etl", "default"])',
  '        self.assertEqual(fallback_profile("fast"), ["fast", "default"])',
  '        self.assertEqual(fallback_profile(""), ["default"])',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// Mega-file + R050 rename-chain content generators
// ============================================================================

// 5MB / 100,000-line generated TS mega-file (each line padded to 50 chars).
function buildMegaLines() {
  const lines = new Array(MEGA_LINES);
  for (let i = 0; i < MEGA_LINES; i += 1) {
    const id = String(i).padStart(6, '0');
    lines[i] = `export const r_${id}: number = ${i}; // etl row ${id}`.padEnd(50, ' ');
  }
  return lines;
}

// R050 rename content: 100 equal-length (72-char) lines, keep first 50 data lines,
// replace last 50 guard lines with non-guard note lines -> git similarity index exactly 50%.
const dataLine = (f, i) => pad72(`export const row_${f}_${String(i).padStart(3, '0')} = ${String(i).padStart(4, '0')}; // etl payload alpha`);
const guardLine = (f, i) => pad72(`  if (!row_${f}_${String(i).padStart(3, '0')}.valid) { throw new Error('reject'); } // guard ${f}`);
const noteLine = (f, i) => pad72(`export const note_${f}_${String(i).padStart(3, '0')} = ${String((i * 7) % 10000).padStart(4, '0')}; // archive beta`);
const guardFile = (f) => Array.from({ length: 100 }, (_, i) => (i < 50 ? dataLine(f, i) : guardLine(f, i))).join('\n') + '\n';
const noteFile = (f) => Array.from({ length: 100 }, (_, i) => (i < 50 ? dataLine(f, i) : noteLine(f, i))).join('\n') + '\n';

// ============================================================================
// 8,500+ File Fast-Import Sandbox Builder (502 commits: seed + rename + 500-hop chain)
// ============================================================================

function buildSeedEntries(checkDocsContent, megaClean, segV1) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', '.DS_Store', ''].join('\n'));
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Data Platform — mega-diff linearity / R050 rename chains / binary delta (Demo #65)\n');
  add(
    'AGENTS.md',
    ['# Data Platform Rules', '', 'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.', ''].join('\n'),
  );
  add(
    'docs/DATA_PLATFORM_STANDARD.md',
    [
      '# Data Platform 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-12-03',
      'Version: 1.0.0',
      '',
      'Defines the 3-language data platform across the TypeScript ETL engine (`services/etl-ts/`, vitest), the Go stream planner (`services/stream-go/`, `go test -json`), and the Python data-quality library (`services/quality-py/`, `unittest`), plus the mega-diff linearity contract: a 5MB / 100,000-line generated TS mega-file, 500 simultaneous R050 security-guard renames under `diff.renameLimit=1000`, a 500-hop rename chain, and a 20MB binary .pack delta that must be NUL-skipped without UTF-16 false positives.',
      '',
    ].join('\n'),
  );

  // Language #1: etl-ts (2,700 catalog + 500 guard files + mega + core)
  add('services/etl-ts/tsconfig.json', ETL_TSCONFIG_JSON);
  add(ETL_REL, ETL_STUB_TS);
  add(MEGA_REL, megaClean);
  add('services/etl-ts/tests/etl.test.ts', ETL_TEST_TS);
  for (let f = 0; f < RENAMES; f += 1) {
    add(`guards/guard_${String(f).padStart(3, '0')}.ts`, guardFile(String(f).padStart(3, '0')));
  }
  add(CHAIN_START_REL, guardFile('chn'));
  for (let i = 1; i <= 2700; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/etl-ts/catalog/extract_${id}.json`, `{"extractId":"EX-${id}","kind":"${['batch', 'stream', 'snapshot', 'delta'][i % 4]}","rev":1,"rows":${1000 + (i % 9) * 100}}\n`);
  }

  // Language #2: stream-go (2,700 catalog + core)
  add('services/stream-go/go.mod', GO_MOD);
  add(STREAM_REL, GO_STREAM_STUB);
  add('services/stream-go/pkg/stream/stream_test.go', GO_STREAM_TEST);
  for (let i = 1; i <= 2700; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/stream-go/topics/topic_${id}.json`, `{"topicId":"TP-${id}","codec":"${['avro', 'protobuf', 'json', 'parquet'][i % 4]}","rev":1,"partitions":${4 + (i % 4) * 4}}\n`);
  }

  // Language #3: quality-py (2,700 catalog + core)
  add('services/quality-py/quality/__init__.py', '');
  add(QUALITY_REL, PY_QUALITY_STUB);
  add('services/quality-py/tests/test_rules.py', PY_QUALITY_TEST);
  for (let i = 1; i <= 2700; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`services/quality-py/profiles/profile_${id}.json`, `{"profileId":"QP-${id}","rule":"${['nulls', 'dupes', 'schema', 'range'][i % 4]}","rev":1,"checks":${20 + (i % 12) * 5}}\n`);
  }

  // 20MB binary segment (NUL-bearing, deterministic).
  add(SEG_REL, segV1);

  return entries;
}

function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const pushBuf = (b) => chunks.push(b);
  let mark = 1;

  // Commit 1: seed.
  pushStr(`commit refs/heads/main\nmark :${mark}\n`);
  pushStr('author Data Platform Bot <data@berrycode.local> 1732800000 +0000\ncommitter Data Platform Bot <data@berrycode.local> 1732800000 +0000\n');
  const msg1 = Buffer.from('feat(data): seed 8,500+ file data platform with mega-file, binary segment, guard files\n', 'utf8');
  pushStr(`data ${msg1.length}\n`); pushBuf(msg1);
  for (const [relPath, buf, mode] of entries) {
    pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`); pushBuf(buf); pushStr('\n');
  }
  mark += 1;

  // Commit 2: 500-file R050 rename (guards/guard_NNN.ts -> archive/notes_NNN.ts).
  pushStr(`commit refs/heads/main\nmark :${mark}\n`);
  pushStr('author Data Platform Bot <data@berrycode.local> 1732800000 +0000\ncommitter Data Platform Bot <data@berrycode.local> 1732800000 +0000\n');
  const msg2 = Buffer.from('refactor(data): rename 500 guard files to archive at R050 similarity\n', 'utf8');
  pushStr(`data ${msg2.length}\n`); pushBuf(msg2);
  pushStr(`from :${mark - 1}\n`);
  for (let f = 0; f < RENAMES; f += 1) {
    const id = String(f).padStart(3, '0');
    pushStr(`D guards/guard_${id}.ts\n`);
    const content = Buffer.from(noteFile(id), 'utf8');
    pushStr(`M 100644 inline archive/notes_${id}.ts\ndata ${content.length}\n`); pushBuf(content); pushStr('\n');
  }
  mark += 1;

  // Commits 3..502: literal 500-hop rename chain. Hops 1..499 are pure renames; hop 500
  // renames to misc/chain_end.ts AND swaps guard lines for note lines (R050 vs chain start).
  let prevPath = CHAIN_START_REL;
  for (let hop = 1; hop <= CHAIN_HOPS; hop += 1) {
    const newPath = hop === CHAIN_HOPS ? CHAIN_END_REL : `chain/hop_${String(hop).padStart(3, '0')}.ts`;
    const content = Buffer.from(hop === CHAIN_HOPS ? noteFile('chn') : guardFile('chn'), 'utf8');
    pushStr(`commit refs/heads/main\nmark :${mark}\n`);
    pushStr('author Data Platform Bot <data@berrycode.local> 1732800000 +0000\ncommitter Data Platform Bot <data@berrycode.local> 1732800000 +0000\n');
    const mm = Buffer.from(`refactor(data): rename chain hop ${hop}\n`, 'utf8');
    pushStr(`data ${mm.length}\n`); pushBuf(mm);
    pushStr(`from :${mark - 1}\n`);
    pushStr(`D ${prevPath}\n`);
    pushStr(`M 100644 inline ${newPath}\ndata ${content.length}\n`); pushBuf(content); pushStr('\n');
    prevPath = newPath;
    mark += 1;
  }

  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createDataSandbox(megaClean, segV1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-data-megadiff-demo65-')));
  try {
    const repo = join(root, 'repo');
    const dshHome = join(root, 'dsh-home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(dshHome, { recursive: true });

    gitSync(repo, ['init', '-b', 'main']);
    gitSync(repo, ['config', 'user.name', 'Data Platform Maintainer']);
    gitSync(repo, ['config', 'user.email', 'data@berrycode.local']);
    gitSync(repo, ['config', 'gc.auto', '0']);
    gitSync(repo, ['config', 'core.quotepath', 'false']);
    // diff.renameLimit=1000 lets 500 simultaneous R050 renames be detected (default skips them).
    gitSync(repo, ['config', 'diff.renameLimit', '1000']);

    const entries = buildSeedEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'), megaClean, segV1);
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: repo,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);
    gitSync(repo, ['reset', '--hard', 'HEAD']);

    // Symlink gitignored node_modules/.bin/tsc for the real `tsc --noEmit` analyzer.
    const binDir = join(repo, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repo, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 8500, `Expected >= 8500 tracked files, got ${trackedFiles.length}`);
    assert.equal(gitProbe(repo, ['status', '--porcelain']).stdout.trim(), '', 'Seeded repo must be clean');
    const commitCount = Number(gitSync(repo, ['rev-list', '--count', 'HEAD']));
    assert.equal(commitCount, 2 + CHAIN_HOPS, `Expected ${2 + CHAIN_HOPS} commits, got ${commitCount}`);

    return { root, repo, dshHome, trackedCount: trackedFiles.length, seedMs, commitCount };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated Compiled DSH Host Runtime Harness (same as prior large-project demos)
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
    throw new Error(`[${label}] Unexpected workflowEngine.start() call`);
  };

  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) listener(...args);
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
      systemPrompt: { context: () => () => {} },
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
        create: async (opts) => ({ id: `goal-${label}-${Date.now()}`, revision: 1, objective: opts.objective, status: 'active' }),
        get: () => undefined,
        update: () => undefined,
      },
      workflowEngine: { start: (opts) => workflowHandler(opts) },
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
        return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: decision.reason, info: decision.info }) };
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
      return { isError: true, content: JSON.stringify({ ok: false, blocked: true, reason: preDecision.reason, info: preDecision.info }) };
    }
    const middlewares = [...(eventListeners.get('tools/execute') ?? [])];
    let mwIdx = 0;
    const runNext = async () => {
      const mw = middlewares[mwIdx++];
      if (mw) return mw(exec, runNext);
      return leaf();
    };
    const result = await runNext();
    for (const listener of [...(eventListeners.get('tools/post-execute') ?? [])]) await listener(exec, result);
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
      emit('internal/plugin', { uid: null, callback: scope.mod.apply, runtime: { callback: scope.mod.apply }, reason: 'removal' });
      scope.dispose();
      isolatedBucket?.state?.disposeAllStores?.();
      activeScope = null;
    }
  };

  return {
    label,
    registerAgent: (agent) => agentsMap.set(agent.id, agent),
    setWorkflowHandler: (fn) => {
      workflowHandler = fn;
    },
    mountBuiltHost,
    disposeAsRemoval,
    getActiveMod: () => activeScope?.mod,
    getState: () => isolatedBucket?.state,
    emit,
    runCommandHandler: async (commandName, input, execCtx) => {
      const def = registeredCommands.get(commandName);
      assert.ok(def, `[${label}] Command /${commandName} not registered`);
      return def.handler({ sessionId: execCtx.sessionId, cwd: execCtx.workspaceRoot, input, agent: execCtx.agent });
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
  };
}

// ============================================================================
// Main Live Execution (Stages 1-4)
// ============================================================================

async function main() {
  verifyBuiltBundles();
  const [coreMod, enginesMod, hostModMain] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('main'),
  ]);
  const { verifyEventHashChain } = coreMod;
  const { GitWorkspaceEngine, execHardenedGit, listDirtyPaths, runDiffGuard, decodeDiffBytes, validateOracleArgv, augmentWithMachineReport, parseMachineReport, verifyGitControlPlane } = enginesMod;
  const { buildHostGitDiff } = hostModMain;
  assert.equal(typeof buildHostGitDiff, 'function', 'Compiled host must export buildHostGitDiff');

  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  assert.ok(pyInfo, 'Real python3 toolchain required for quality unittest');
  assert.ok(goInfo, 'Real go toolchain required for stream go test -json');

  const exposedBugs = [];

  // Pre-generate the 5MB mega-file and 20MB binary segment before seeding.
  const megaT0 = performance.now();
  const megaLines = buildMegaLines();
  const megaClean = megaLines.join('\n') + '\n';
  const megaBytes = Buffer.byteLength(megaClean, 'utf8');
  const megaGenMs = Math.round(performance.now() - megaT0);
  assert.ok(megaBytes >= 5_000_000, `Mega-file must be >= 5MB, got ${megaBytes}`);
  const segV1 = fillBinary(Buffer.alloc(20 * 1024 * 1024), 0xdeadbeef);

  const sandbox = createDataSandbox(megaClean, segV1);
  const { root, repo, dshHome, trackedCount, seedMs, commitCount } = sandbox;
  const initialHead = gitSync(repo, ['rev-parse', 'HEAD']);

  const savedEnv = { PATH: process.env.PATH, GOTOOLCHAIN: process.env.GOTOOLCHAIN, GOPROXY: process.env.GOPROXY, CGO_ENABLED: process.env.CGO_ENABLED };
  let hostMain = null;

  const engine = new GitWorkspaceEngine({ dshHome });
  const statusClean = () => gitProbe(repo, ['status', '--porcelain']).stdout.trim() === '';

  try {
    process.env.PATH = `${goInfo.binDir}${delimiter}${pyInfo.binDir}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.GOTOOLCHAIN = 'local';
    process.env.GOPROXY = 'off';
    process.env.CGO_ENABLED = '0';

    console.log('Large-Project Demo #65: 8,500-File Data Platform (mega-diff linearity + 500-hop R050 rename chains + 20MB binary .pack delta + diff.renameLimit)');
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js + packages/dsh-host/lib/client.js + packages/cli/lib/bin.js');
    console.log(`Toolchains     : node=${process.version} | go=${goInfo.version} | python3=${pyInfo.version}`);
    console.log(`Temp Git repo  : ${repo}`);
    console.log(`External DSH   : ${dshHome}`);
    console.log(`Scale verified : ${trackedCount} tracked files (>= 8500) | fast-import=${(seedMs).toFixed(1)}ms | commits=${commitCount} | megaFile=${(megaBytes / 1048576).toFixed(2)}MB/${MEGA_LINES} lines (gen=${(megaGenMs).toFixed(1)}ms)`);

    // diff.renameLimit is a NON-security config key: hardened control-plane digest stays OK.
    const cpRename = await verifyGitControlPlane(repo);
    assert.equal(cpRename.ok, true, `diff.renameLimit must not break control plane: ${JSON.stringify(cpRename)}`);
    console.log(`Control plane  : diff.renameLimit=1000 set | verifyGitControlPlane=OK (non-security config key)`);

    // ========================================================================
    // Stage 1 — MEGA-DIFF LINEARITY: 5MB file, 50,000-line diff, slop in last hunk
    // ========================================================================
    stage(1, 'Mega-Diff Linearity: 5MB/100k-Line TS File + 50,000-Line Diff (slop only in LAST hunk) Caught < 3s (O(N))');

    // Modify the working-tree mega-file: two tiny earlier hunks (no slop) + one big end block
    // (25,001 changed lines) carrying the ONLY slop at lines 99,990 (`as any`) and 99,992 (empty catch).
    const modLines = megaLines.slice();
    const altered = (i) => {
      const id = String(i).padStart(6, '0');
      return `export const r_${id}: number = ${i * 3}; // etl CHANGED row ${id}`.padEnd(50, ' ');
    };
    modLines[999] = altered(999);
    modLines[49999] = altered(49999);
    for (let i = 74999; i < MEGA_LINES; i += 1) modLines[i] = altered(i);
    modLines[99989] = 'const megaSlop = globalThis as any;';
    modLines[99991] = 'try { Math.max(1, 2); } catch (e) {}';
    writeFileSync(join(repo, MEGA_REL), modLines.join('\n') + '\n', 'utf8');

    const megaDiff = await buildHostGitDiff(repo);
    const megaDiffLines = megaDiff.split('\n').length;
    assert.ok(megaDiffLines >= 50_000, `Expected >= 50,000-line mega-diff, got ${megaDiffLines}`);
    const hunkHeaders = megaDiff.split('\n').filter((l) => l.startsWith('@@'));
    assert.ok(hunkHeaders.length >= 3, 'Mega-diff must have multiple hunks (slop only in the last)');

    const guardT0 = performance.now();
    const dgMega = runDiffGuard({ repoRoot: repo, changedPaths: [MEGA_REL], diffText: megaDiff });
    const guardWallMs = performance.now() - guardT0;
    assert.equal(dgMega.ok, false, 'Mega-diff slop must be caught');
    const anyFinding = dgMega.findings.find((f) => f.ruleId === 'UNJUSTIFIED_TYPE_SUPPRESSION');
    const catchFinding = dgMega.findings.find((f) => f.ruleId === 'EMPTY_CATCH');
    assert.ok(anyFinding, 'as any at line 99,990 must be caught');
    assert.ok(catchFinding, 'EMPTY_CATCH at line 99,992 must be caught');
    assert.equal(anyFinding.line, 99990, `as any must be at line 99990, got ${anyFinding.line}`);
    assert.equal(catchFinding.line, 99992, `EMPTY_CATCH must be at line 99992, got ${catchFinding.line}`);
    assert.equal(dgMega.findings.length, 2, 'Exactly the 2 slop findings (no false positives across 50k lines)');
    assert.ok(dgMega.durationMs < perfBudget(3000), `runDiffGuard must catch both in < 3s, got ${dgMega.durationMs}ms`);
    assert.ok(guardWallMs < perfBudget(3000), `runDiffGuard wall time must be < 3s, got ${guardWallMs.toFixed(1)}ms`);

    // O(N) linearity proof: synthesize 10k / 25k / 50k-line diffs from the same mega content.
    const synthDiff = (changedCount) => {
      const start = MEGA_LINES - changedCount;
      const parts = [`diff --git a/${MEGA_REL} b/${MEGA_REL}`, `--- a/${MEGA_REL}`, `+++ b/${MEGA_REL}`, `@@ -${start + 1},${changedCount} +${start + 1},${changedCount} @@`];
      for (let i = start; i < MEGA_LINES; i += 1) {
        parts.push(`-${megaLines[i]}`);
        parts.push(`+${altered(i)}`);
      }
      return parts.join('\n');
    };
    const lin = {};
    for (const [label, changed] of [['10k', 5000], ['25k', 12500], ['50k', 25000]]) {
      const d = synthDiff(changed);
      const t = performance.now();
      const rep = runDiffGuard({ repoRoot: repo, changedPaths: [MEGA_REL], diffText: d });
      lin[label] = { lines: d.split('\n').length, ms: performance.now() - t, reportMs: rep.durationMs };
      assert.ok(rep.durationMs < perfBudget(3000), `linearity probe ${label} must be < 3s`);
    }
    const ratio = lin['50k'].ms / Math.max(1, lin['10k'].ms);
    assert.ok(ratio < 20, `O(N) linearity: 50k/10k time ratio must be bounded, got ${ratio.toFixed(2)}`);
    console.log(`Mega-diff      : ${megaDiffLines} lines | hunks=${hunkHeaders.length} | slop=asAny@99990+EMPTY_CATCH@99992 (LAST hunk) | CAUGHT(2) in ${(dgMega.durationMs).toFixed(1)}ms (wall=${guardWallMs.toFixed(1)}ms) < 3000ms`);
    console.log(`Linearity O(N) : 10k=${lin['10k'].ms.toFixed(1)}ms(${lin['10k'].lines}L) | 25k=${lin['25k'].ms.toFixed(1)}ms(${lin['25k'].lines}L) | 50k=${lin['50k'].ms.toFixed(1)}ms(${lin['50k'].lines}L) | ratio50k/10k=${ratio.toFixed(2)}`);

    // Compiled CLI check on the DIRTY mega-diff: mega-diff budget (diff-guard FAIL, analyzers ok).
    const cliMegaT0 = performance.now();
    const cliMega = runCompiledCli(['check'], repo, dshHome);
    const cliMegaMs = Math.round(performance.now() - cliMegaT0);
    assert.equal(cliMega.status, 1, `CLI check on dirty mega-diff must FAIL (slop), got ${cliMega.status}\n${cliMega.stdout}\n${cliMega.stderr}`);
    assert.ok(cliMega.stdout.includes('BerryCode check (git): FAIL'));
    assert.ok(cliMega.stdout.includes('diff-guard: FAIL'));
    assert.ok(cliMega.stdout.includes('UNJUSTIFIED_TYPE_SUPPRESSION') && cliMega.stdout.includes('EMPTY_CATCH'));
    // The analyzer leg is green AND tsc really ran on the valid-TS slop (the meta file is a
    // .ts file, so a missing tsc would show up as a "did not run" warn instead of a run).
    assert.ok(checkAnalyzersGreen(cliMega.stdout), `tsc must pass on valid-TS slop:\n${cliMega.stdout}`);
    assert.ok(checkAnalyzerRan(cliMega.stdout, 'tsc'), `tsc must really run on valid-TS slop:\n${cliMega.stdout}`);
    assert.ok(cliMegaMs < perfBudget(30_000), `CLI mega-diff budget exceeded: ${cliMegaMs}ms`);
    console.log(`CLI mega-budget: dirty check diff-guard=${parseDiffGuardLine(cliMega.stdout)?.verdict ?? '?'}(${parseDiffGuardLine(cliMega.stdout)?.findings ?? '?'}) | ${summarizeAnalyzers(cliMega.stdout)} | wall=${(cliMegaMs).toFixed(1)}ms < 30000ms`);

    // Revert the mega-file; working tree clean again.
    gitSync(repo, ['checkout', '--', MEGA_REL]);
    assert.ok(statusClean(), 'Mega-file revert must leave status clean');

    // ========================================================================
    // Stage 2 — RENAME CHAINS: 500-file R050 + 500-hop chain, oldPath tracking
    // ========================================================================
    stage(2, 'Rename Chains: 500-File R050 (diff.renameLimit=1000) oldPath Tracking + 500-Hop Chain-End Security Evasion');

    const c1 = gitSync(repo, ['rev-parse', 'HEAD~501']);
    const c2 = gitSync(repo, ['rev-parse', 'HEAD~500']);

    // 2a. 500-file rename diff with diff.renameLimit=1000 (repo config) -> all R050.
    const renameDiffRes = await execHardenedGit(repo, ['diff', '-M50%', c1, c2], { maxBuffer: 32 * 1024 * 1024 });
    assert.equal(renameDiffRes.exitCode, 0);
    const renameDiff = renameDiffRes.stdout;
    const renameFromCount = (renameDiff.match(/^rename from /gm) ?? []).length;
    const sim50Count = (renameDiff.match(/^similarity index 50%/gm) ?? []).length;
    assert.equal(renameFromCount, RENAMES, `All ${RENAMES} renames must be detected, got ${renameFromCount}`);
    assert.equal(sim50Count, RENAMES, `All ${RENAMES} renames must be R050, got ${sim50Count}`);

    const dgRename = runDiffGuard({ repoRoot: repo, changedPaths: [], diffText: renameDiff });
    const secRename = dgRename.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');
    assert.equal(secRename.length, RENAMES, `oldPath tracking must flag all ${RENAMES} renames, got ${secRename.length}`);
    assert.ok(secRename.every((f) => f.path.startsWith('archive/notes_')), 'All findings must be at the NEW non-security archive paths (oldPath tracked)');
    assert.ok(secRename.every((f) => f.path.endsWith('.ts')));
    console.log(`500-file R050  : renameFrom=${renameFromCount} | similarity50=${sim50Count} | SECURITY_GUARD_REGRESSION=${secRename.length} all at archive/notes_* (oldPath tracked) | ${(dgRename.durationMs).toFixed(1)}ms`);

    // 2b. renameLimit=10 positive control: rename detection skipped, findings fall back to OLD paths.
    const lowLimit = gitProbe(repo, ['-c', 'diff.renameLimit=10', 'diff', '-M50%', c1, c2]);
    const lowRenameCount = (lowLimit.stdout.match(/^rename from /gm) ?? []).length;
    assert.equal(lowRenameCount, 0, 'renameLimit=10 must skip inexact rename detection');
    const dgLow = runDiffGuard({ repoRoot: repo, changedPaths: [], diffText: lowLimit.stdout });
    const secLow = dgLow.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');
    assert.equal(secLow.length, RENAMES, 'Without rename detection the deletes are still flagged at OLD guard paths');
    assert.ok(secLow.every((f) => f.path.startsWith('guards/guard_')), 'renameLimit=10 findings must be at OLD guards paths');
    console.log(`renameLimit=10 : renameFrom=0 (detection skipped) | findings=${secLow.length} at guards/guard_* (old paths) -> renameLimit=1000 required for dest-path evasion catch`);

    // 2c. Literal 500-hop chain: base(c2)..HEAD collapses to ONE R050 rename whose oldPath is the
    //     original security path; guard removal at the chain end is still caught.
    const chainDiffRes = await execHardenedGit(repo, ['diff', '-M50%', c2, 'HEAD'], { maxBuffer: 16 * 1024 * 1024 });
    assert.equal(chainDiffRes.exitCode, 0);
    const chainDiff = chainDiffRes.stdout;
    assert.ok(chainDiff.includes(`rename from ${CHAIN_START_REL}`), 'Chain diff must track oldPath back to the original security path');
    assert.ok(chainDiff.includes(`rename to ${CHAIN_END_REL}`));
    assert.ok(/similarity index 50%/.test(chainDiff), 'Chain-end rename must be R050');
    const dgChain = runDiffGuard({ repoRoot: repo, changedPaths: [], diffText: chainDiff });
    const secChain = dgChain.findings.filter((f) => f.ruleId === 'SECURITY_GUARD_REGRESSION');
    assert.equal(secChain.length, 1, 'Chain-end security-guard rename evasion must be caught exactly once');
    assert.equal(secChain[0].path, CHAIN_END_REL, 'Chain-end finding must be at the final non-security path');
    console.log(`500-hop chain  : ${CHAIN_START_REL} -> ... -> ${CHAIN_END_REL} | R050 | oldPath=guards/auth_chain.ts | chain-end evasion CAUGHT at ${CHAIN_END_REL}`);

    // ========================================================================
    // Stage 3 — BINARY DELTA: 20MB .pack NUL-skip < 500ms, no UTF-16 false positive
    // ========================================================================
    stage(3, 'Binary Delta: 20MB .pack NUL-Skip < 500ms (no UTF-16 FP) + Untracked Binary Skip + UTF-16 Positive Control');

    // 3a. Build a REAL 20MB pack delta: v1 committed, v2 = v1 with a 64KB region changed.
    const segV2 = Buffer.from(segV1);
    for (let i = 1_000_000; i < 1_065_536; i += 1) segV2[i] = (segV1[i] + 7) & 0xff;
    writeFileSync(join(repo, SEG_REL), segV2);
    const oid1 = gitSync(repo, ['rev-parse', `HEAD:${SEG_REL}`]);
    const oid2Real = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: segV2, encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY }, maxBuffer: 16 * 1024 * 1024 }).trim();
    const packT0 = performance.now();
    const packBuf = execFileSync('git', ['pack-objects', '--stdout', '--delta-base-offset'], {
      cwd: repo,
      input: `${oid1}\n${oid2Real}\n`,
      env: { ...process.env, ...GIT_IDENTITY },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
    const packMs = Math.round(performance.now() - packT0);
    assert.ok(packBuf.length > 1_000_000, 'Pack must be a real multi-MB object');
    const packPath = join(root, 'delta.pack');
    writeFileSync(packPath, packBuf);
    const indexPack = gitProbe(repo, ['index-pack', packPath]);
    assert.equal(indexPack.status, 0, `index-pack must validate the delta pack: ${indexPack.stderr}`);
    const verifyPack = gitProbe(repo, ['verify-pack', '-v', packPath]);
    assert.equal(verifyPack.status, 0);
    assert.ok(/:\s*ok\s*$/.test(verifyPack.stdout.trim()), `verify-pack must report ok:\n${verifyPack.stdout}`);
    assert.ok(/chain length|链长/.test(verifyPack.stdout) || /delta/.test(indexPack.stderr), 'Pack must contain a real delta chain');
    console.log(`Binary delta   : pack-objects=${(packMs).toFixed(1)}ms | pack=${(packBuf.length / 1048576).toFixed(2)}MB | index-pack=OK | verify-pack=ok (real delta chain)`);

    // 3b. decodeDiffBytes on the 20MB pack: NUL-skip -> null, < 500ms, NOT misclassified as UTF-16.
    const decT0 = performance.now();
    const decPack = decodeDiffBytes(packBuf);
    const decPackMs = performance.now() - decT0;
    assert.equal(decPack, null, 'FALSE-POSITIVE WATCH: 20MB binary pack must NOT be misclassified as UTF-16');
    assert.ok(decPackMs < perfBudget(500), `decodeDiffBytes NUL-skip must be < 500ms, got ${decPackMs.toFixed(1)}ms`);
    const decV1 = decodeDiffBytes(segV1);
    assert.equal(decV1, null, 'Raw 20MB binary segment must NUL-skip to null');
    console.log(`decodeDiffBytes: pack20MB=null(binary) in ${decPackMs.toFixed(1)}ms < 500ms | segV1=null | UTF16-FP=NONE`);

    // 3c. `git diff --binary` feeds runDiffGuard cleanly (no crash, no false findings).
    const binDiffRes = await execHardenedGit(repo, ['diff', '--binary', 'HEAD', '--', SEG_REL], { maxBuffer: 32 * 1024 * 1024 });
    assert.equal(binDiffRes.exitCode, 0);
    assert.ok(binDiffRes.stdout.includes('GIT binary patch'), 'Binary diff must be a GIT binary patch');
    const dgBinT0 = performance.now();
    const dgBin = runDiffGuard({ repoRoot: repo, changedPaths: [SEG_REL], diffText: binDiffRes.stdout });
    const dgBinMs = performance.now() - dgBinT0;
    assert.equal(dgBin.ok, true, 'Binary patch must produce no diff-guard findings');
    assert.equal(dgBin.findings.length, 0);
    assert.ok(dgBinMs < perfBudget(1500), `runDiffGuard on binary patch must be < 1500ms, got ${dgBinMs.toFixed(1)}ms`);
    console.log(`git diff --binary: GIT binary patch | runDiffGuard=PASS(0 findings) in ${dgBinMs.toFixed(1)}ms`);

    // 3d. Untracked 20MB .pack + sub-2MB NUL binary: buildHostGitDiff / CLI skip without crash/hang.
    writeFileSync(join(repo, 'warehouse/untracked_delta.pack'), packBuf);
    const nulBinary = fillBinary(Buffer.alloc(1 * 1024 * 1024), 0x12345678);
    writeFileSync(join(repo, 'warehouse/nul_probe.bin'), nulBinary);
    assert.equal(decodeDiffBytes(nulBinary), null, 'Sub-2MB NUL binary must NUL-skip to null (not UTF-16)');
    const hostDiffT0 = performance.now();
    const hostDiffBin = await buildHostGitDiff(repo);
    const hostDiffBinMs = performance.now() - hostDiffT0;
    assert.ok(!hostDiffBin.includes('untracked_delta.pack'), '20MB untracked .pack must be skipped (size cap)');
    assert.ok(!hostDiffBin.includes('nul_probe.bin'), 'Sub-2MB NUL binary must be NUL-skipped');
    assert.ok(hostDiffBinMs < perfBudget(5000), `buildHostGitDiff with binary probes must not hang, got ${hostDiffBinMs.toFixed(1)}ms`);
    console.log(`Untracked skip : 20MB .pack skipped(size) + 1MB NUL binary skipped(NUL) | buildHostGitDiff=${hostDiffBinMs.toFixed(1)}ms (no crash/hang)`);

    // 3e. UTF-16 positive control: a small untracked UTF-16 slop file IS decoded and caught
    //     (proves NUL-skip is not over-skipping legitimate UTF-16 text).
    const utf16Probe = 'warehouse/utf16_slop.txt';
    writeFileSync(join(repo, utf16Probe), utf16le('const x = foo as any;\ntry { bar(); } catch (e) {}\n'));
    const hostDiffUtf16 = await buildHostGitDiff(repo);
    assert.ok(hostDiffUtf16.includes(utf16Probe), 'Untracked UTF-16 must be decoded into the host diff');
    const dgUtf16 = runDiffGuard({ repoRoot: repo, changedPaths: [utf16Probe], diffText: hostDiffUtf16 });
    assert.equal(dgUtf16.findings.length, 2, 'Untracked UTF-16 slop must be caught (NUL-skip not over-skipping)');
    console.log(`UTF-16 control : untracked UTF-16 slop decoded & CAUGHT(2) -> NUL-skip is selective, not over-skipping`);

    // 3f. CLI check with the binary probes present must not crash/hang (skips them).
    const cliBinT0 = performance.now();
    const cliBin = runCompiledCli(['check'], repo, dshHome);
    const cliBinMs = Math.round(performance.now() - cliBinT0);
    assert.ok(cliBinMs < perfBudget(30_000), `CLI check with binary probes must stay in budget, got ${cliBinMs}ms`);
    // The binary segment is dirty (v2) but binary -> no diff-guard findings; UTF-16 slop IS caught.
    assert.equal(cliBin.status, 1, 'CLI check must FAIL on the untracked UTF-16 slop');
    assert.ok(cliBin.stdout.includes('UNJUSTIFIED_TYPE_SUPPRESSION'));
    console.log(`CLI binary     : exit=1 (UTF-16 slop caught) | 20MB .pack + NUL binary skipped | wall=${(cliBinMs).toFixed(1)}ms`);

    // Clean up binary probes + revert segment.
    rmSync(join(repo, 'warehouse/untracked_delta.pack'));
    rmSync(join(repo, 'warehouse/nul_probe.bin'));
    rmSync(join(repo, utf16Probe));
    gitSync(repo, ['checkout', '--', SEG_REL]);
    assert.ok(statusClean(), 'Binary stage cleanup must leave status clean');

    // ========================================================================
    // Stage 4 — 3-Language Built-In Oracles + T2 Closeout + Compiled CLI + Curia
    // ========================================================================
    stage(4, '3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + CLI export --curia + check-docs --strict');

    assert.deepEqual(validateOracleArgv([VITEST_BIN, 'run', 'services/etl-ts/tests/etl.test.ts']), { ok: true, framework: 'vitest' });
    assert.deepEqual(validateOracleArgv(['go', 'test', '-json', './...']), { ok: true, framework: 'go' });
    assert.deepEqual(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']), { ok: true, framework: 'unittest' });
    const goAug = augmentWithMachineReport(['go', 'test', './...'], 'go', join(root, 'go-rep'));
    assert.deepEqual(goAug.argv, ['go', 'test', '-json', './...']);
    assert.deepEqual(parseMachineReport('go-json', '{"Action":"pass","Test":"TestPlanWithinBudget"}\n{"Action":"pass","Test":"TestPlanRejectsThroughputCap"}\n'), { passed: 2, failed: 0, skipped: 0 });

    hostMain = createIsolatedDshHost('data-main');
    const service = await hostMain.mountBuiltHost(hostModMain, { dshHome });
    const agent = { id: 'agent-data-65', sessionId: 'sess-data-65', parentId: null, workspaceRoot: repo, cwd: repo };
    hostMain.registerAgent(agent);
    const ctx = { sessionId: agent.sessionId, workspaceRoot: repo, agent };

    const startRes = await hostMain.runCommandHandler('berry', 'Deliver the 3-language data platform: TS ETL engine, Go stream planner, Python data-quality', ctx);
    assert.equal(startRes.ok, true, `T2 start failed: ${JSON.stringify(startRes)}`);
    assert.ok(startRes.text.includes('Started T2 run'));

    const state = hostMain.getState();
    const store = state.stores.get(repo);
    assert.ok(store, 'Expected SqliteStateStore for data platform repo');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `SQLite DB must reside under external DSH_HOME: ${dbPath}`);
    const activeRun = store.getActiveRun(repo);
    assert.ok(activeRun);
    const runId = activeRun.runId;
    assert.equal(activeRun.tier, 2);
    assert.equal(store.assertIntegritySentinel().ok, true);

    await reviewT2Fixture(hostMain, ctx, 'services/etl-ts/tests/etl.test.ts');
    const lockRes = parseJson(
      await hostMain.callBerryTool('berry_plan', {
        action: 'lock_plan',
        reqs: [
          { reqId: 'REQ-ETL', kind: 'REQ', statement: 'Implement TS ETL engine in services/etl-ts/src/etl.ts verified by vitest' },
          { reqId: 'REQ-STREAM', kind: 'REQ', statement: 'Implement Go stream planner in services/stream-go/pkg/stream/stream.go verified by go test -json' },
          { reqId: 'REQ-QUALITY', kind: 'REQ', statement: 'Implement Python data-quality in services/quality-py/quality/rules.py verified by unittest' },
        ],
        units: [
          { unitId: 'u-etl', kind: 'task', seq: 1, wave: 1, title: 'REQ-ETL: TS ETL engine', scopeSummary: 'Implement etl.ts', reqIds: ['REQ-ETL'], dependsOn: [], allowedWriteGlobs: [ETL_REL] },
          { unitId: 'u-stream', kind: 'task', seq: 2, wave: 1, title: 'REQ-STREAM: Go stream planner', scopeSummary: 'Implement stream.go', reqIds: ['REQ-STREAM'], dependsOn: [], allowedWriteGlobs: [STREAM_REL] },
          { unitId: 'u-quality', kind: 'task', seq: 3, wave: 1, title: 'REQ-QUALITY: Python data-quality', scopeSummary: 'Implement rules.py', reqIds: ['REQ-QUALITY'], dependsOn: [], allowedWriteGlobs: [QUALITY_REL] },
        ],
        oracles: [
          { oracleId: 'orc-etl-ts', kind: 'unit', reqIds: ['REQ-ETL'], argv: [VITEST_BIN, 'run', 'services/etl-ts/tests/etl.test.ts'], lockedTestPaths: ['services/etl-ts/tests/etl.test.ts'], timeoutTier: 'fast_30s' },
          { oracleId: 'orc-stream-go', kind: 'unit', reqIds: ['REQ-STREAM'], argv: ['go', 'test', '-json', './...'], cwd: 'services/stream-go', lockedTestPaths: ['services/stream-go/pkg/stream/stream_test.go'], timeoutTier: 'integration_300s' },
          { oracleId: 'orc-quality-py', kind: 'unit', reqIds: ['REQ-QUALITY'], argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], cwd: 'services/quality-py', lockedTestPaths: ['services/quality-py/tests/test_rules.py'], timeoutTier: 'fast_30s' },
        ],
      }, ctx),
    );
    assert.equal(lockRes.ok, true, `lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    // 4a. TS ETL engine: RED -> dynamic secret SECRET_EXPOSURE -> GREEN.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-etl' }, ctx)).ok, true);
    const tsRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-etl', changedPaths: [ETL_REL], summary: 'RED probe stub etl.ts' }, ctx));
    assert.equal(tsRed.ok, false);
    assert.equal(tsRed.failedOracleId, 'orc-etl-ts');
    const leakyEtl = `${ETL_IMPL_TS}// etl_api_key="${SYNTH_ETL_API_KEY}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(ETL_REL, leakyEtl, ctx)).isError, false);
    const tsSecret = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-etl', changedPaths: [ETL_REL], summary: 'Probe dynamic synthetic ETL API key' }, ctx));
    assert.equal(tsSecret.ok, false);
    assert.equal(tsSecret.code, 'FIREWALL_BLOCKED');
    assert.ok(tsSecret.detail?.includes('SECRET_EXPOSURE'));
    assert.equal((await hostMain.dispatchWriteTool(ETL_REL, ETL_IMPL_TS, ctx)).isError, false);
    const tsGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-etl', changedPaths: [ETL_REL], summary: 'Verified TS ETL engine via vitest' }, ctx));
    assert.equal(tsGreen.ok, true, `u-etl GREEN failed: ${JSON.stringify(tsGreen)}`);
    assert.equal(tsGreen.receipts[0].passedCount, 3);

    // 4b. Go stream planner: RED -> dynamic secret SECRET_EXPOSURE -> GREEN.
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-stream' }, ctx)).ok, true);
    const goRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-stream', changedPaths: [STREAM_REL], summary: 'RED probe stub stream.go' }, ctx));
    assert.equal(goRed.ok, false);
    assert.equal(goRed.failedOracleId, 'orc-stream-go');
    const leakyStream = `${GO_STREAM_IMPL}// stream_job_token="${SYNTH_STREAM_TOKEN}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(STREAM_REL, leakyStream, ctx)).isError, false);
    const goSecret = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-stream', changedPaths: [STREAM_REL], summary: 'Probe dynamic synthetic stream token' }, ctx));
    assert.equal(goSecret.ok, false);
    assert.equal(goSecret.code, 'FIREWALL_BLOCKED');
    assert.ok(goSecret.detail?.includes('SECRET_EXPOSURE'));
    assert.equal((await hostMain.dispatchWriteTool(STREAM_REL, GO_STREAM_IMPL, ctx)).isError, false);
    const goGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-stream', changedPaths: [STREAM_REL], summary: 'Verified Go stream planner via go test -json' }, ctx));
    assert.equal(goGreen.ok, true, `u-stream GREEN failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 4);

    // 4c. Python data-quality: RED(fail=3) -> GREEN (0 __pycache__).
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-quality' }, ctx)).ok, true);
    const pyRed = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-quality', changedPaths: [QUALITY_REL], summary: 'RED probe stub rules.py' }, ctx));
    assert.equal(pyRed.ok, false);
    assert.ok(pyRed.receipts[0].failedCount >= 3);
    assert.equal((await hostMain.dispatchWriteTool(QUALITY_REL, PY_QUALITY_IMPL, ctx)).isError, false);
    const pyGreen = parseJson(await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-quality', changedPaths: [QUALITY_REL], summary: 'Verified Python data-quality via unittest' }, ctx));
    assert.equal(pyGreen.ok, true, `u-quality GREEN failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycache = listMatchingFiles(repo, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycache, []);
    assert.equal(service.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');

    console.log(`Runner #1 (TS) : ETL engine | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`);
    console.log(`Runner #2 (Go) : stream planner (cwd=services/stream-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`);
    console.log(`Runner #3 (Py) : data-quality (cwd=services/quality-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`);

    // 4d. T2 closeout.
    const closeRes = parseJson(await hostMain.callBerryTool('berry_step', {
      action: 'close',
      finalSummary: 'Demo #65 complete: 8,500+ file Data Platform characterized mega-diff linearity (5MB/100k-line TS file, 50,000-line diff, slop only in last hunk caught < 3s O(N)), 500-file R050 rename oldPath tracking under diff.renameLimit=1000 + 500-hop chain-end security evasion catch, 20MB binary .pack delta NUL-skip < 500ms with no UTF-16 false positive, and 3 built-in languages through T2 closeout.',
    }, ctx));
    assert.equal(closeRes.ok, true, `close failed: ${JSON.stringify(closeRes)}`);
    assert.equal(closeRes.state, 'IDLE');
    assert.equal(closeRes.outcome, 'completed');

    const finalEvents = store.listEvents(runId);
    assert.equal(verifyEventHashChain(finalEvents).ok, true);
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    let integrityOk = '';
    try {
      integrityOk = String(verifyDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '');
    } finally {
      verifyDb.close();
    }
    assert.equal(integrityOk, 'ok');
    console.log(`T2 closeout    : run=${runId} tier=T2 | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`);

    // 4e. Compiled CLI check / status / export --json --curia + check-docs --strict.
    const forbidSqliteHook = 'data:text/javascript,' + encodeURIComponent(
      "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
    );
    const cliCheck = runCompiledCli(['check'], repo, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));
    // The arch-manifest analyzer must really have run (a 'did not run' warn is not a run); which
    // OTHER analyzers run depends on host tooling, so nothing else is pinned here.
    assert.ok(checkAnalyzersGreen(cliCheck.stdout) && checkAnalyzerRan(cliCheck.stdout, 'arch-manifest'));
    const tsEmit = listMatchingFiles(join(repo, 'services/etl-ts'), (name, isDir) => !isDir && /\.(?:[cm]?js(?:\.map)?|d\.[cm]?ts(?:\.map)?|tsbuildinfo)$/i.test(name));
    assert.deepEqual(tsEmit, [], 'CLI check must emit ZERO TS files');

    const cliStatus = runCompiledCli(['status'], repo, dshHome);
    assert.equal(cliStatus.status, 0);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], repo, dshHome);
    assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(repo));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));
    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.units.length, 3);
    assert.equal(exportedPayload.oracles.length, 3);

    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
    assert.equal(checkDocs.status, 0, `check-docs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    const cliRecheck = runCompiledCli(['check'], repo, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliRecheck.status, 0);
    assert.ok(cliRecheck.stdout.includes('curia-docs'));

    // Summary rows derive `exit=` from the spawned processes and the analyzer facts from the
    // parsed report (see examples/lib/cli-check-output.mjs): no analyzer set or verdict wording
    // is hand-copied here.
    console.log(cliCheckSummary('CLI check      : ', [cliCheck]));
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(`CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | curia=work/.agents`);
    console.log('Curia strict   : exit=0 | 告警 0 条');
    console.log(`CLI re-check   : exit=${cliRecheck.status} | ${cliCheckAnalyzersSummary(cliRecheck.stdout)} (exported .agents notes strict-clean)`);

    // 4f. Final purity audit.
    assert.equal(existsSync(join(repo, '.dsh')), false);
    const sqliteInRepo = listMatchingFiles(repo, (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name));
    assert.deepEqual(sqliteInRepo, []);
    const secretHits = listMatchingFiles(repo, (name, isDir, abs) => !isDir && /\.(?:ts|go|py|md|json)$/i.test(name) && (readFileSync(abs, 'utf8').includes(SYNTH_ETL_API_KEY) || readFileSync(abs, 'utf8').includes(SYNTH_STREAM_TOKEN)));
    assert.deepEqual(secretHits, []);
    assert.equal(gitSync(repo, ['rev-parse', 'HEAD']), initialHead, 'HEAD must remain untouched');
    console.log(`Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | HEAD=UNMOVED | exposedBugs=${exposedBugs.length}`);
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(`Summary        : PASS in ${elapsedSec}s | ${trackedCount} files | megaDiff(50k,O(N)<3s) | R050(500 renames+500-hop chain) | binary20MB(NUL-skip<500ms,noUTF16-FP) | 3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=mega-diff stays linear and skips binary false positives`);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      hostMain?.disposeAsRemoval();
    } catch {
      /* ignore */
    }
    if (sandbox?.root) {
      try {
        rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  }
}

main().catch((err) => {
  console.error('Demo #65 failed:', err);
  process.exitCode = 1;
});