#!/usr/bin/env node
/**
 * Large-Project Demo #56:
 * 5,500-File Media Asset Platform — git bundle offline clone +
 * partial clone `--filter=blob:none` (promisor packs) + `core.fsmonitor` hook hardening.
 *
 * Architecture:
 *   - origin: a BARE repo, 5,500+ files / 30 commits seeded via `git fast-import`
 *     (assets-ts TS+vitest, transcode-go real `go test -json`, metadata-py real
 *     `unittest`, 400 deterministic binary media blobs), then `git repack -a -d`.
 *     `uploadpack.allowFilter` + `uploadpack.allowAnySHA1InWant` enabled so the
 *     local upload-pack server honors partial-clone filters & lazy-fetch wants.
 *   - bundle clone: `git bundle create <file> HEAD main` + `git clone <bundle>`
 *     — a fully OFFLINE checkout (remote URL is the bundle file itself).
 *   - partial clone: `git clone --filter=blob:none --no-local <origin>` — real
 *     promisor packs (`.promisor` markers, remote.origin.promisor=true). The
 *     literal local-clone spelling (without --no-local) is probed live: git
 *     IGNORES --filter there (warning) while still writing promisor=true.
 *
 * Stages:
 *   1. Bundle offline boot: control plane + O(dirty) + atomic cat-file rollback
 *      (binary-safe) — all objects local, zero network.
 *   2. Partial clone: does scanIndexClean / verifyGitControlPlane / cat-file
 *      rollback work when blobs are lazily fetched? Park the checkout-fetched
 *      blob packs to force missing HEAD blobs, then measure whether atomic
 *      cat-file rollback triggers promisor lazy fetches (latency/behavior).
 *      Hostile remote.origin.url repoint -> CAUGHT. Hostile promisor SEMANTICS
 *      flip (promisor=false / partialclonefilter unset) -> CAUGHT (digest-visible).
 *   3. core.fsmonitor set to a benign canary-writing script: hardened git must
 *      NOT execute it (0 canary; raw git positive control DOES). Repo-local
 *      `.git/hooks/fsmonitor-watchman` tamper mid-run -> CONTROL_PLANE_TAMPERED.
 *   4. 3-language built-in oracles + T2 closeout + compiled CLI check (zero
 *      node:sqlite) / status / export --json --curia + check-docs --strict
 *      (0 warnings) + origin-objects-untouched audit.
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js` and
 * `packages/cli/lib/bin.js` with isolated temp repos + external `$DSH_HOME`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-bundle-partial-clone-demo.mjs
 */
import assert from 'node:assert/strict';
import { reviewT2Fixture } from './lib/clarification-fixture.mjs';
import { checkAnalyzerRan, checkAnalyzersGreen, checkHeadlineNonGitSkipped, cliCheckAnalyzersSummary, cliCheckSummary } from './lib/cli-check-output.mjs';
import { perfBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const VITEST_BIN = resolve(REPO_ROOT, 'node_modules/.bin/vitest');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_MEDIA_API_KEY = ['sk', 'proj', 'MediaAssetRenditionKey56081726'].join('-');
const SYNTH_TRANSCODE_TOKEN = ['ghp', 'MediaTranscodeJobToken56081726'].join('_');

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
  assert.ok(existsSync(VITEST_BIN), `Missing workspace vitest binary: ${VITEST_BIN}`);
  assert.ok(existsSync(CHECK_DOCS_SRC), `Missing Curia check-docs.mjs: ${CHECK_DOCS_SRC}`);
}

let importSeq = 0;
async function importBuiltHost(tag) {
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo56=${tag}-${++importSeq}-${Date.now()}`);
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Media Asset Maintainer',
  GIT_AUTHOR_EMAIL: 'media@berrycode.local',
  GIT_COMMITTER_NAME: 'Media Asset Maintainer',
  GIT_COMMITTER_EMAIL: 'media@berrycode.local',
};

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  }).trim();
}

function gitSyncRaw(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
}

function gitProbe(cwd, args, extraEnv = {}) {
  const proc = spawnSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY, LC_ALL: 'C', ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  return { status: proc.status, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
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

function listTsEmitArtifacts(repoRoot) {
  const emitted = [];
  const dir = join(repoRoot, 'services/assets-ts');
  const hits = listMatchingFiles(dir, (name, isDir) => {
    if (isDir) return false;
    return /\.(?:[cm]?js(?:\.map)?|d\.[cm]?ts(?:\.map)?|tsbuildinfo)$/i.test(name);
  });
  for (const rel of hits) emitted.push(`services/assets-ts/${rel}`);
  return emitted.sort();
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
      .prepare(
        'SELECT proof_status, dirty_epoch, proven_epoch, v8_diff_coverage, cwd, red_receipt_sha, last_exit_code, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?',
      )
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

/** Inventory of a repo's object store: HEAD, pack SHA-256s, loose count. */
function captureObjectInventory(repoRoot, bare = false) {
  const gitDir = bare ? repoRoot : join(repoRoot, '.git');
  const packDir = join(gitDir, 'objects', 'pack');
  const packs = existsSync(packDir)
    ? readdirSync(packDir)
        .filter((f) => f.startsWith('pack-') && f.endsWith('.pack'))
        .sort()
        .map((f) => ({ name: f, sha256: sha256Hex(readFileSync(join(packDir, f))) }))
    : [];
  let loose = 0;
  const objDir = join(gitDir, 'objects');
  for (const ent of readdirSync(objDir, { withFileTypes: true })) {
    if (/^[0-9a-f]{2}$/.test(ent.name) && ent.isDirectory()) loose += readdirSync(join(objDir, ent.name)).length;
  }
  return { head: gitSync(repoRoot, ['rev-parse', 'HEAD']), packs, loose };
}

/** Count blob objects inside a pack idx via `git verify-pack -v`. */
function packBlobCount(repoRoot, idxPath) {
  const out = gitSync(repoRoot, ['verify-pack', '-v', idxPath]);
  let n = 0;
  for (const line of out.split('\n')) {
    if (line.split(/\s+/)[1] === 'blob') n += 1;
  }
  return n;
}

/** Deterministic pseudo-random binary media blob (LCG), so fast-import seeding is reproducible. */
function binaryMediaBlob(seed, len) {
  const buf = Buffer.alloc(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    buf[i] = (s >>> 24) & 0xff;
  }
  return buf;
}

// ============================================================================
// Domain Source Templates: 5,500+ File Media Asset Platform
// ============================================================================

const ARCH_MANIFEST_YAML = [
  '# Media Asset Platform Architecture Manifest',
  'layers:',
  '  - name: assets-ts',
  '    globs: ["services/assets-ts/src/**"]',
  '    forbid_imports: ["**/transcode-go/**", "**/metadata-py/**"]',
  '  - name: transcode-go',
  '    globs: ["services/transcode-go/pkg/**"]',
  '    forbid_imports: ["**/assets-ts/**", "**/metadata-py/**"]',
  '  - name: metadata-py',
  '    globs: ["services/metadata-py/metadata/**"]',
  '    forbid_imports: ["**/assets-ts/**", "**/transcode-go/**"]',
  'public_api:',
  '  services/assets-ts/src/rendition.ts: [computeProxyKbps, applyCodecFactor, estimateStorageBytes]',
  '',
].join('\n');

const ROOT_PACKAGE_JSON = `${JSON.stringify(
  { name: 'media-asset-platform', private: true, type: 'module' },
  null,
  2,
)}\n`;

const VITEST_CONFIG_MJS = [
  'export default {',
  '  test: {',
  '    globals: true,',
  "    environment: 'node',",
  "    pool: 'threads',",
  "    include: ['services/assets-ts/tests/**/*.test.ts'],",
  '  },',
  '};',
  '',
].join('\n');

const ASSETS_TSCONFIG_JSON = `${JSON.stringify(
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

// --- Language #1: assets-ts (TS + vitest) ---

const RENDITION_STUB_TS = [
  'export function computeProxyKbps(_width: number, _height: number, _fps: number): number {',
  '  return 0;',
  '}',
  '',
  'export function applyCodecFactor(_kbps: number, _codec: string): number {',
  '  return 0;',
  '}',
  '',
  'export function estimateStorageBytes(_durationSec: number, _kbps: number): number {',
  '  return -1;',
  '}',
  '',
].join('\n');

const RENDITION_IMPL_TS = [
  'export function computeProxyKbps(width: number, height: number, fps: number): number {',
  '  if (width <= 0 || height <= 0 || fps <= 0) {',
  '    return 0;',
  '  }',
  '  return Math.round((width * height * fps) / 12_000);',
  '}',
  '',
  'export function applyCodecFactor(kbps: number, codec: string): number {',
  '  if (kbps <= 0) {',
  '    return 0;',
  '  }',
  "  if (codec === 'h265') {",
  '    return Math.round(kbps * 0.6);',
  '  }',
  "  if (codec === 'av1') {",
  '    return Math.round(kbps * 0.45);',
  '  }',
  '  return kbps;',
  '}',
  '',
  'export function estimateStorageBytes(durationSec: number, kbps: number): number {',
  '  if (durationSec <= 0 || kbps <= 0) {',
  '    return 0;',
  '  }',
  '  return Math.round((durationSec * kbps * 1000) / 8);',
  '}',
  '',
].join('\n');

const RENDITION_TEST_TS = [
  "import { describe, expect, it } from 'vitest';",
  "import { applyCodecFactor, computeProxyKbps, estimateStorageBytes } from '../src/rendition.ts';",
  '',
  "describe('assets-ts rendition ladder engine', () => {",
  "  it('computes proxy bitrate from resolution and fps with zero guards', () => {",
  '    expect(computeProxyKbps(1920, 1080, 30)).toBe(5184);',
  '    expect(computeProxyKbps(1280, 720, 30)).toBe(2304);',
  '    expect(computeProxyKbps(0, 1080, 30)).toBe(0);',
  '    expect(computeProxyKbps(1920, 1080, -1)).toBe(0);',
  '  });',
  '',
  "  it('applies h265/av1 codec efficiency factors deterministically', () => {",
  "    expect(applyCodecFactor(5184, 'h265')).toBe(3110);",
  "    expect(applyCodecFactor(5184, 'av1')).toBe(2333);",
  "    expect(applyCodecFactor(5184, 'h264')).toBe(5184);",
  "    expect(applyCodecFactor(0, 'h265')).toBe(0);",
  '  });',
  '',
  "  it('estimates storage bytes from duration and bitrate', () => {",
  '    expect(estimateStorageBytes(60, 3110)).toBe(23_325_000);',
  '    expect(estimateStorageBytes(0, 3110)).toBe(0);',
  '    expect(estimateStorageBytes(60, 0)).toBe(0);',
  '  });',
  '});',
  '',
].join('\n');

// --- Language #2: transcode-go (real `go test -json`) ---

const GO_MOD = ['module berrycode.local/transcode-go', '', 'go 1.21', ''].join('\n');

const GO_TRANSCODE_STUB = [
  'package transcode',
  '',
  '// ContractVersion is the shared asset -> transcode job contract.',
  'const ContractVersion = "ASSET-TRANSCODE-2026.1"',
  '',
  'type Job struct {',
  '\tAssetID         string',
  '\tContractVersion string',
  '\tDurationSec     int64',
  '\tSourceKbps      int64',
  '\tTargetKbps      int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed    bool',
  '\tOutputKbps int64',
  '\tReason     string',
  '}',
  '',
  '// PlanTranscode (stub) ignores contract, duration and upscale checks.',
  'func PlanTranscode(job Job) Decision {',
  '\treturn Decision{Allowed: true, OutputKbps: job.TargetKbps, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_TRANSCODE_IMPL = [
  'package transcode',
  '',
  '// ContractVersion is the shared asset -> transcode job contract.',
  'const ContractVersion = "ASSET-TRANSCODE-2026.1"',
  '',
  'type Job struct {',
  '\tAssetID         string',
  '\tContractVersion string',
  '\tDurationSec     int64',
  '\tSourceKbps      int64',
  '\tTargetKbps      int64',
  '}',
  '',
  'type Decision struct {',
  '\tAllowed    bool',
  '\tOutputKbps int64',
  '\tReason     string',
  '}',
  '',
  '// PlanTranscode applies contract-version, duration, target and upscale rules.',
  'func PlanTranscode(job Job) Decision {',
  '\tif job.ContractVersion != ContractVersion {',
  '\t\treturn Decision{Allowed: false, OutputKbps: 0, Reason: "STALE_CONTRACT"}',
  '\t}',
  '\tif job.DurationSec <= 0 {',
  '\t\treturn Decision{Allowed: false, OutputKbps: 0, Reason: "INVALID_DURATION"}',
  '\t}',
  '\tif job.TargetKbps <= 0 {',
  '\t\treturn Decision{Allowed: false, OutputKbps: 0, Reason: "INVALID_TARGET"}',
  '\t}',
  '\tif job.TargetKbps > job.SourceKbps {',
  '\t\treturn Decision{Allowed: false, OutputKbps: 0, Reason: "UPSCALE_REJECTED"}',
  '\t}',
  '\treturn Decision{Allowed: true, OutputKbps: job.TargetKbps, Reason: "PLANNED"}',
  '}',
  '',
].join('\n');

const GO_TRANSCODE_TEST = [
  'package transcode',
  '',
  'import "testing"',
  '',
  'func TestPlanWithinSourceBudget(t *testing.T) {',
  '\td := PlanTranscode(Job{AssetID: "AST-1", ContractVersion: ContractVersion, DurationSec: 60, SourceKbps: 5184, TargetKbps: 3110})',
  '\tif !d.Allowed || d.OutputKbps != 3110 || d.Reason != "PLANNED" {',
  '\t\tt.Fatalf("expected planned output 3110, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsUpscale(t *testing.T) {',
  '\td := PlanTranscode(Job{AssetID: "AST-2", ContractVersion: ContractVersion, DurationSec: 60, SourceKbps: 2304, TargetKbps: 5184})',
  '\tif d.Allowed || d.Reason != "UPSCALE_REJECTED" {',
  '\t\tt.Fatalf("expected UPSCALE_REJECTED, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsStaleContract(t *testing.T) {',
  '\td := PlanTranscode(Job{AssetID: "AST-3", ContractVersion: "ASSET-TRANSCODE-1999.9", DurationSec: 60, SourceKbps: 5184, TargetKbps: 3110})',
  '\tif d.Allowed || d.Reason != "STALE_CONTRACT" {',
  '\t\tt.Fatalf("expected STALE_CONTRACT rejection, got %+v", d)',
  '\t}',
  '}',
  '',
  'func TestPlanRejectsInvalidDuration(t *testing.T) {',
  '\td := PlanTranscode(Job{AssetID: "AST-4", ContractVersion: ContractVersion, DurationSec: 0, SourceKbps: 5184, TargetKbps: 3110})',
  '\tif d.Allowed || d.Reason != "INVALID_DURATION" {',
  '\t\tt.Fatalf("expected INVALID_DURATION rejection, got %+v", d)',
  '\t}',
  '}',
  '',
].join('\n');

// --- Language #3: metadata-py (real `unittest`) ---

const PY_EXTRACT_STUB = [
  'def extract_duration_ms(frame_count, fps):',
  '    return 0',
  '',
  'def aspect_ratio(width, height):',
  '    return "0:0"',
  '',
  'def compute_bitrate_kbps(size_bytes, duration_ms):',
  '    return 0',
  '',
].join('\n');

const PY_EXTRACT_IMPL = [
  '"""Deterministic media metadata extraction for the asset catalog."""',
  '',
  'from math import gcd',
  '',
  'def extract_duration_ms(frame_count, fps):',
  '    if frame_count <= 0 or fps <= 0:',
  '        return 0',
  '    return round(frame_count / fps * 1000)',
  '',
  'def aspect_ratio(width, height):',
  '    if width <= 0 or height <= 0:',
  '        return "0:0"',
  '    g = gcd(width, height)',
  '    return f"{width // g}:{height // g}"',
  '',
  'def compute_bitrate_kbps(size_bytes, duration_ms):',
  '    if size_bytes <= 0 or duration_ms <= 0:',
  '        return 0',
  '    return round(size_bytes * 8 / duration_ms)',
  '',
].join('\n');

const PY_EXTRACT_TEST = [
  'import unittest',
  '',
  'from metadata.extract import aspect_ratio, compute_bitrate_kbps, extract_duration_ms',
  '',
  'class TestMediaMetadata(unittest.TestCase):',
  '    def test_extract_duration_ms(self):',
  '        self.assertEqual(extract_duration_ms(900, 30), 30000)',
  '        self.assertEqual(extract_duration_ms(1500, 25), 60000)',
  '        self.assertEqual(extract_duration_ms(900, 0), 0)',
  '        self.assertEqual(extract_duration_ms(0, 30), 0)',
  '',
  '    def test_aspect_ratio_reduces_via_gcd(self):',
  '        self.assertEqual(aspect_ratio(1920, 1080), "16:9")',
  '        self.assertEqual(aspect_ratio(1280, 720), "16:9")',
  '        self.assertEqual(aspect_ratio(640, 480), "4:3")',
  '        self.assertEqual(aspect_ratio(0, 1080), "0:0")',
  '',
  '    def test_compute_bitrate_kbps(self):',
  '        self.assertEqual(compute_bitrate_kbps(30_000_000, 60_000), 4000)',
  '        self.assertEqual(compute_bitrate_kbps(23_325_000, 60_000), 3110)',
  '        self.assertEqual(compute_bitrate_kbps(30_000_000, 0), 0)',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join('\n');

// ============================================================================
// 5,500+ File / 30-Commit Fast-Import Sandbox Builder (origin + bundle + partial)
// ============================================================================

function buildMediaFileEntries(checkDocsContent) {
  const entries = [];
  const add = (relPath, content, mode = '100644') => {
    entries.push([relPath, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), mode]);
  };

  add('.gitignore', ['node_modules/', '__pycache__/', '*.pyc', 'coverage/', '.env*', '.DS_Store', ''].join('\n'));
  // Real Curia check-docs.mjs seeded in commit 1 (bare origin = pure object store)
  add('.agents/tools/check-docs.mjs', checkDocsContent);
  add('package.json', ROOT_PACKAGE_JSON);
  add('vitest.config.mjs', VITEST_CONFIG_MJS);
  add('.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML);
  add('README.md', '# Media Asset Platform — Bundle Offline Clone + Partial Clone (Demo #56)\n');
  add(
    'AGENTS.md',
    [
      '# Media Asset Platform Rules',
      '',
      'Curia standards live under `docs/`; run evidence and decision notes live under `.agents/`.',
      '',
    ].join('\n'),
  );
  add(
    'docs/MEDIA_ASSET_STANDARD.md',
    [
      '# Media Asset Platform 3-Language Standard',
      '',
      'Type: standard',
      'Status: current',
      'Updated: 2026-12-01',
      'Version: 1.0.0',
      '',
      'Defines the 3-language media asset architecture across the TypeScript rendition ladder engine (`services/assets-ts/`, vitest), the Go transcode job planner (`services/transcode-go/`, `go test -json`), and the Python metadata extraction library (`services/metadata-py/`, `unittest`), plus the git distribution contract: offline `git bundle` clones, `--filter=blob:none` partial clones with promisor lazy fetch, and hardened `core.fsmonitor` handling.',
      '',
    ].join('\n'),
  );

  // Language #1: assets-ts (1,503 files)
  add('services/assets-ts/tsconfig.json', ASSETS_TSCONFIG_JSON);
  add('services/assets-ts/src/rendition.ts', RENDITION_STUB_TS);
  add('services/assets-ts/tests/rendition.test.ts', RENDITION_TEST_TS);
  for (let i = 1; i <= 1500; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/assets-ts/catalog/asset_${id}.json`,
      `{"assetId":"AST-${id}","kind":"${['VIDEO', 'AUDIO', 'IMAGE', 'SUBTITLE'][i % 4]}","rev":1,"proxyWidth":${640 + (i % 4) * 320}}\n`,
    );
  }

  // Language #2: transcode-go (1,503 files)
  add('services/transcode-go/go.mod', GO_MOD);
  add('services/transcode-go/pkg/transcode/transcode.go', GO_TRANSCODE_STUB);
  add('services/transcode-go/pkg/transcode/transcode_test.go', GO_TRANSCODE_TEST);
  for (let i = 1; i <= 1500; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/transcode-go/presets/preset_${id}.json`,
      `{"presetId":"PR-${id}","codec":"${['h264', 'h265', 'av1', 'vp9'][i % 4]}","rev":1,"targetKbps":${1200 + (i % 8) * 400}}\n`,
    );
  }

  // Language #3: metadata-py (1,503 files)
  add('services/metadata-py/metadata/__init__.py', '');
  add('services/metadata-py/metadata/extract.py', PY_EXTRACT_STUB);
  add('services/metadata-py/tests/test_extract.py', PY_EXTRACT_TEST);
  for (let i = 1; i <= 1500; i += 1) {
    const id = String(i).padStart(4, '0');
    add(
      `services/metadata-py/schemas/schema_${id}.json`,
      `{"schemaId":"MS-${id}","container":"${['mp4', 'mov', 'webm', 'mkv'][i % 4]}","rev":1,"fields":${6 + (i % 12)}}\n`,
    );
  }

  // Binary media proxies: 400 deterministic binary blobs (3 KiB each)
  for (let i = 1; i <= 400; i += 1) {
    const id = String(i).padStart(4, '0');
    add(`media/proxy_${id}.bin`, binaryMediaBlob(5600 + i, 3072));
  }

  // Distribution playlists (600 files -> 5,517 tracked)
  for (let i = 1; i <= 600; i += 1) {
    const id = String(i).padStart(3, '0');
    add(
      `distribution/playlist_${id}.json`,
      `{"playlistId":"PL-${id}","renditions":${2 + (i % 4)},"cdnRegion":"${['apac', 'emea', 'amer', 'global'][i % 4]}"}\n`,
    );
  }

  return entries;
}

/**
 * Fast-import stream: commit 1 seeds every file (incl. real Curia check-docs.mjs
 * + 400 binary blobs); commits 2..30 refresh catalog/preset forms (29 revision
 * commits) -> exactly 30 commits, all via fast-import so the bare origin never
 * needs a worktree checkout.
 */
function createFastImportStream(entries) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const baseEpoch = 1_732_800_000;
  const author = (epoch) => `author Media Asset Bot <media@berrycode.local> ${epoch} +0000\ncommitter Media Asset Bot <media@berrycode.local> ${epoch} +0000\n`;
  const message = (text) => {
    const msg = Buffer.from(`${text}\n`, 'utf8');
    pushStr(`data ${msg.length}\n`);
    chunks.push(msg);
  };
  const putFiles = (files) => {
    for (const [relPath, buf, mode] of files) {
      pushStr(`M ${mode} inline ${relPath}\ndata ${buf.length}\n`);
      chunks.push(buf);
      pushStr('\n');
    }
  };

  pushStr('commit refs/heads/main\nmark :1\n');
  pushStr(author(baseEpoch));
  message('feat(media): seed 5,500+ file media asset platform with binary proxies');
  putFiles(entries);

  const byPath = new Map(entries.map((e) => [e[0], e]));
  for (let c = 2; c <= 30; c += 1) {
    pushStr(`\ncommit refs/heads/main\nmark :${c}\n`);
    pushStr(author(baseEpoch + c * 3600));
    message(`chore(catalog): refresh asset/preset forms rev ${c}`);
    // fast-import grammar: `from` follows the commit-message `data` block
    pushStr(`from :${c - 1}\n`);
    const idx = ((c * 7) % 1500) + 1;
    const id = String(idx).padStart(4, '0');
    const assetRel = `services/assets-ts/catalog/asset_${id}.json`;
    const presetRel = `services/transcode-go/presets/preset_${id}.json`;
    const assetJson = JSON.parse(byPath.get(assetRel)[1].toString('utf8'));
    const presetJson = JSON.parse(byPath.get(presetRel)[1].toString('utf8'));
    assetJson.rev = c;
    presetJson.rev = c;
    putFiles([
      [assetRel, Buffer.from(`${JSON.stringify(assetJson)}\n`, 'utf8'), '100644'],
      [presetRel, Buffer.from(`${JSON.stringify(presetJson)}\n`, 'utf8'), '100644'],
    ]);
  }
  pushStr('\ndone\n');
  return Buffer.concat(chunks);
}

function createMediaSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-media-demo56-')));
  try {
    const originRoot = join(root, 'origin.git');
    const bundlePath = join(root, 'media-assets.bundle');
    const bundleRoot = join(root, 'bundle-clone');
    const partialRoot = join(root, 'partial-clone');
    const dshHome = join(root, 'dsh-home');
    const parkedDir = join(root, 'parked-partial-packs');
    for (const dir of [originRoot, dshHome, parkedDir]) mkdirSync(dir, { recursive: true });

    // Origin is a BARE object store; enable server-side partial-clone support so
    // the local upload-pack honors --filter and lazy-fetch `want <oid>` requests.
    gitSync(originRoot, ['init', '--bare', '-b', 'main']);
    gitSync(originRoot, ['config', 'uploadpack.allowFilter', 'true']);
    gitSync(originRoot, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

    const entries = buildMediaFileEntries(readFileSync(CHECK_DOCS_SRC, 'utf8'));
    const seedT0 = performance.now();
    execFileSync('git', ['-c', 'gc.auto=0', '-c', 'core.fsync=none', 'fast-import', '--quiet'], {
      cwd: originRoot,
      input: createFastImportStream(entries),
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    const seedMs = Math.round(performance.now() - seedT0);

    const repackT0 = performance.now();
    gitSync(originRoot, ['repack', '-a', '-d', '-q']);
    const repackMs = Math.round(performance.now() - repackT0);
    const originSeedInventory = captureObjectInventory(originRoot, true);
    assert.equal(originSeedInventory.loose, 0, 'Origin must be fully packed after repack -a -d');
    assert.ok(originSeedInventory.packs.length >= 1, 'Origin must own at least one pack');

    // Real bundle: HEAD + refs/heads/main, verified INSIDE a repo (git requires it)
    const bundleT0 = performance.now();
    gitSync(originRoot, ['bundle', 'create', bundlePath, 'HEAD', 'main']);
    const bundleMs = Math.round(performance.now() - bundleT0);
    const bundleVerify = gitProbe(originRoot, ['bundle', 'verify', bundlePath]);
    assert.equal(bundleVerify.status, 0, `git bundle verify failed: ${bundleVerify.stderr}`);
    const bundleHeads = gitSync(originRoot, ['bundle', 'list-heads', bundlePath]);
    assert.ok(bundleHeads.includes('refs/heads/main'), 'Bundle must carry refs/heads/main');
    const bundleSha = sha256Hex(readFileSync(bundlePath));

    // Probe: literal local clone (WITHOUT --no-local) IGNORES --filter (git warning),
    // yet still writes remote.origin.promisor=true — hence --no-local is mandatory.
    const localIgnoreRoot = join(root, 'local-ignore-probe');
    const localProbe = gitProbe(root, ['clone', '--filter=blob:none', originRoot, localIgnoreRoot]);
    assert.equal(localProbe.status, 0, `local filter probe clone failed: ${localProbe.stderr}`);
    assert.ok(/ignored/i.test(localProbe.stderr), `Expected --filter ignored warning, got: ${localProbe.stderr}`);
    const localPromisorPacks = readdirSync(join(localIgnoreRoot, '.git/objects/pack')).filter((f) => f.endsWith('.promisor'));
    assert.equal(localPromisorPacks.length, 0, 'Local clone must NOT produce promisor packs');
    const localPromisorCfg = gitProbe(localIgnoreRoot, ['config', '--get', 'remote.origin.promisor']);
    rmSync(localIgnoreRoot, { recursive: true, force: true });

    // Offline bundle clone (remote URL = the bundle file; zero network)
    gitSync(root, ['clone', bundlePath, bundleRoot]);
    // Real partial clone: --no-local forces upload-pack transport so the filter applies
    gitSync(root, ['clone', '--filter=blob:none', '--no-local', originRoot, partialRoot]);

    // Symlink gitignored node_modules/.bin/tsc for real `tsc -p ... --noEmit` analyzers
    const binDir = join(bundleRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(bundleRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.ok(trackedFiles.length >= 5500, `Expected >= 5500 tracked files, got ${trackedFiles.length}`);
    const commitCount = Number(gitSync(bundleRoot, ['rev-list', '--count', 'HEAD']));
    assert.equal(commitCount, 30, `Expected exactly 30 commits, got ${commitCount}`);
    const partialTracked = gitSync(partialRoot, ['ls-files']).split('\n').filter(Boolean);
    assert.equal(partialTracked.length, trackedFiles.length, 'Partial clone index must track the same file set');

    return {
      root,
      originRoot,
      bundlePath,
      bundleRoot,
      partialRoot,
      dshHome,
      parkedDir,
      originSeedInventory,
      bundleSha,
      bundleVerifyOk: bundleVerify.status === 0,
      localFilterIgnored: /ignored/i.test(localProbe.stderr),
      localPromisorCfg: localPromisorCfg.status === 0 ? localPromisorCfg.stdout.trim() : '<unset>',
      trackedCount: trackedFiles.length,
      commitCount,
      seedMs,
      repackMs,
      bundleMs,
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// ============================================================================
// Isolated Compiled DSH Host Runtime Harness
// ============================================================================

function createIsolatedDshHost(label, dshHomeOverride) {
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
    async dispatchWriteTool(targetPath, content, agent) {
      const absPath = targetPath.startsWith('/') ? targetPath : join(agent.workspaceRoot, targetPath);
      const exec = {
        token: Symbol(`${label}-write-${++tokenSeq}`),
        name: 'write',
        arguments: { file_path: targetPath, content },
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, async () => {
        mkdirSync(dirname(absPath), { recursive: true });
        writeFileSync(absPath, content, 'utf8');
        return { isError: false, content: `wrote ${targetPath}` };
      });
    },
    getState() {
      return isolatedBucket?.state;
    },
  };
}

// ============================================================================
// Main Live Execution (Stages 1 - 4)
// ============================================================================

async function main() {
  verifyBuiltBundles();

  const [coreMod, enginesMod, hostModMain] = await Promise.all([
    import(pathToFileURL(CORE_ENTRY).href),
    import(pathToFileURL(ENGINES_ENTRY).href),
    importBuiltHost('main'),
  ]);

  const { verifyEventHashChain } = coreMod;
  const {
    GitWorkspaceEngine,
    augmentWithMachineReport,
    execHardenedGit,
    listDirtyPaths,
    parseMachineReport,
    validateOracleArgv,
    verifyGitControlPlane,
  } = enginesMod;

  const pyInfo = detectToolchain('python3', ['--version'], ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  const goInfo = detectToolchain('go', ['version'], ['/opt/homebrew/bin', '/usr/local/go/bin', '/usr/local/bin']);
  assert.ok(pyInfo, 'Real `python3` toolchain is required for Stage 4 metadata unittest');
  assert.ok(goInfo, 'Real `go` toolchain is required for Stage 4 transcode go test -json');

  const exposedBugs = [];
  const sandbox = createMediaSandbox();
  const {
    root, originRoot, bundlePath, bundleRoot, partialRoot, dshHome, parkedDir,
    originSeedInventory, bundleSha, localPromisorCfg, trackedCount, commitCount, seedMs, repackMs, bundleMs,
  } = sandbox;
  const initialBundleHead = gitSync(bundleRoot, ['rev-parse', 'HEAD']);
  const initialPartialHead = gitSync(partialRoot, ['rev-parse', 'HEAD']);

  const renditionRel = 'services/assets-ts/src/rendition.ts';
  const transcodeRel = 'services/transcode-go/pkg/transcode/transcode.go';
  const extractRel = 'services/metadata-py/metadata/extract.py';
  const binaryRel1 = 'media/proxy_0001.bin';
  const binaryRel2 = 'media/proxy_0002.bin';
  const binaryRel3 = 'media/proxy_0003.bin';
  const binaryRel4 = 'media/proxy_0004.bin';
  const catalogRel7 = 'services/assets-ts/catalog/asset_0007.json';
  const historyRel = 'services/assets-ts/catalog/asset_0106.json'; // refreshed at commit 15 -> HEAD~20 blob differs

  const savedEnv = {
    PATH: process.env.PATH,
    GOTOOLCHAIN: process.env.GOTOOLCHAIN,
    GOPROXY: process.env.GOPROXY,
    CGO_ENABLED: process.env.CGO_ENABLED,
  };
  let hostMain = null;

  try {
    const pathPrefix = [goInfo.binDir, pyInfo.binDir];
    process.env.PATH = `${pathPrefix.join(delimiter)}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.GOTOOLCHAIN = 'local';
    process.env.GOPROXY = 'off';
    process.env.CGO_ENABLED = '0';

    console.log(
      'Large-Project Demo #56: 5,500-File Media Asset Platform (git bundle offline clone + partial clone --filter=blob:none + fsmonitor hook hardening)',
    );
    hr();
    console.log('Loaded bundles : packages/dsh-host/lib/index.js (dsh-berrycode) + packages/cli/lib/bin.js');
    console.log(`Toolchains     : node=${process.version} | go=${goInfo.version} | python3=${pyInfo.version}`);
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Origin    : ${originRoot}`);
    console.log(`Temp Bundle    : ${bundlePath}`);
    console.log(`Temp Bundle Clone: ${bundleRoot}`);
    console.log(`Temp Partial Clone: ${partialRoot}`);
    console.log(`External DSH   : ${dshHome}`);

    const engine = new GitWorkspaceEngine({ dshHome });
    const recInput = (repoRoot, snapshot, allowedWriteGlobs, lockedPaths) => ({
      repoRoot,
      snapshot,
      allowedWriteGlobs,
      lockedPaths,
      forbiddenGlobs: [],
    });
    const partialPackDir = join(partialRoot, '.git/objects/pack');
    const countPacks = (repoRoot) =>
      readdirSync(join(repoRoot, '.git/objects/pack')).filter((f) => f.endsWith('.pack')).length;
    // GIT_NO_LAZY_FETCH probes locality WITHOUT triggering a promisor fetch
    const isLocal = (repoRoot, oid) => gitProbe(repoRoot, ['cat-file', '-e', oid], { GIT_NO_LAZY_FETCH: '1' }).status === 0;

    /**
     * O(dirty) snapshot+reconcile benchmark: 50 dirty catalog files x 3 iterations.
     *
     * The iterations are homogeneous (same 50 paths, same allowed/forbidden globs,
     * same byte-exact reconcile assertion).  Five samples ran the identical check
     * two more times than a median + assertion needs, so the sample count is 3.
     * The copy runs against both the bundle clone and the partial clone, so the
     * saving lands twice.
     */
    const DIRTY_BENCH_ITERATIONS = 3;
    const runDirtyBench = async (repoRoot) => {
      const targets = Array.from({ length: 50 }, (_, idx) => `services/assets-ts/catalog/asset_${String(idx + 1).padStart(4, '0')}.json`);
      const originals = new Map(targets.map((rel) => [rel, readFileSync(join(repoRoot, rel), 'utf8')]));
      const samples = [];
      for (let iter = 0; iter < DIRTY_BENCH_ITERATIONS; iter += 1) {
        const snap = await engine.capturePreDispatchSnapshot(repoRoot, [renditionRel]);
        for (const rel of targets) {
          writeFileSync(join(repoRoot, rel), `${originals.get(rel).trimEnd()}\n// bench-iter-${iter}\n`, 'utf8');
        }
        const tIter = performance.now();
        const rec = await engine.reconcilePostDispatch(recInput(repoRoot, snap, ['services/assets-ts/catalog/**'], [renditionRel]));
        samples.push(performance.now() - tIter);
        assert.equal(rec.ok, true, `Expected authorized dirty reconcile PASS, got: ${rec.detail}`);
        assert.equal(rec.changedPaths.length, 50);
      }
      for (const [rel, orig] of originals) writeFileSync(join(repoRoot, rel), orig, 'utf8');
      const med = Number(median(samples).toFixed(2));
      // Real git status/cat-file work over the partial-clone checkout: scale with the host.
      const dirtyBudgetMs = perfBudget(5000);
      assert.ok(med < dirtyBudgetMs, `Expected O(dirty) median < ${dirtyBudgetMs}ms, got ${med}ms`);
      assert.equal(gitSyncRaw(repoRoot, ['status', '--porcelain']).trim(), '', 'Repo must be clean after O(dirty) benchmark');
      return { medianMs: med, iterations: DIRTY_BENCH_ITERATIONS };
    };

    // ========================================================================
    // Stage 1 — Bundle Offline Clone: control plane + O(dirty) + atomic rollback
    // ========================================================================
    stage(
      1,
      'Bundle Offline Clone: git bundle create + git clone <bundle> + Control Plane + O(dirty) + Atomic Rollback',
    );

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 5500) | commits=${commitCount} | fast-import=${(seedMs).toFixed(1)}ms | originRepack=${(repackMs).toFixed(1)}ms | bundleCreate=${(bundleMs).toFixed(1)}ms`,
    );
    console.log(
      `localFilterProbe: git clone --filter=blob:none (no --no-local) -> IGNORED(warning) | promisorPacks=0 | promisorCfg=${localPromisorCfg} -> --no-local required`,
    );

    // Offline proof: remote URL is the bundle file itself; zero promisor markers
    const bundleRemote = gitSync(bundleRoot, ['remote', 'get-url', 'origin']);
    assert.equal(bundleRemote, bundlePath, 'Bundle clone remote must be the bundle file (offline)');
    const bundlePromisor = readdirSync(join(bundleRoot, '.git/objects/pack')).filter((f) => f.endsWith('.promisor'));
    assert.equal(bundlePromisor.length, 0, 'Bundle clone must have ZERO promisor packs');
    assert.ok(countPacks(bundleRoot) >= 1 && gitSync(bundleRoot, ['count-objects', '-v']).includes('in-pack:'), 'Bundle clone objects must be local');

    const cpT0 = performance.now();
    const cpBundle = await verifyGitControlPlane(bundleRoot);
    const cpBundleMs = Number((performance.now() - cpT0).toFixed(2));
    assert.equal(cpBundle.ok, true, `verifyGitControlPlane failed on bundle clone: ${cpBundle.detail}`);
    console.log(
      `Bundle boot    : bundleVerify=PASS | offlineClone(remote=bundle,promisorPacks=0) | verifyGitControlPlane=PASS | cp=${(cpBundleMs).toFixed(1)}ms`,
    );

    const bundleDirtyBench = await runDirtyBench(bundleRoot);
    const medianBundleDirty = bundleDirtyBench.medianMs;
    console.log(`O(dirty) bench : median=${(medianBundleDirty).toFixed(1)}ms (50 dirty / ${trackedCount} files, bundle) | reconciles=${bundleDirtyBench.iterations}/${bundleDirtyBench.iterations}`);

    // Atomic cat-file rollback on the bundle clone: locked TS file + out-of-lease BINARY blob
    const renditionOriginal = readFileSync(join(bundleRoot, renditionRel));
    const binaryOriginal1 = readFileSync(join(bundleRoot, binaryRel1));
    const snapRb1 = await engine.capturePreDispatchSnapshot(bundleRoot, [renditionRel]);
    writeFileSync(join(bundleRoot, renditionRel), '// TAMPERED locked rendition engine\nexport const x = 1;\n', 'utf8');
    writeFileSync(join(bundleRoot, binaryRel1), Buffer.from('TAMPERED-BINARY'));
    const rb1 = await engine.reconcilePostDispatch(recInput(bundleRoot, snapRb1, ['distribution/**'], [renditionRel]));
    assert.equal(rb1.ok, false, 'Unauthorized edits must fail reconciliation');
    assert.equal(rb1.violationCode, 'FIREWALL_BLOCKED');
    assert.equal(rb1.detail?.includes('rollback failed') ?? false, false, `Unexpected rollback failure: ${rb1.detail}`);
    assert.deepEqual(rb1.rolledBackPaths, [binaryRel1, renditionRel].sort());
    assert.ok(readFileSync(join(bundleRoot, renditionRel)).equals(renditionOriginal), 'Locked TS file must be byte-restored');
    assert.ok(readFileSync(join(bundleRoot, binaryRel1)).equals(binaryOriginal1), 'Binary blob must be byte-restored via cat-file');
    assert.equal(gitSyncRaw(bundleRoot, ['status', '--porcelain']).trim(), '', 'cat-file rollback must leave git status clean');
    console.log(
      'AtomicCatFileRB: bundle(localObjects) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2(binarySafe=1) | gitStatus=CLEAN',
    );

    // ========================================================================
    // Stage 2 — Partial Clone: promisor packs + lazy-fetch cat-file rollback +
    //           hostile promisor repoint / semantics-flip probes
    // ========================================================================
    stage(
      2,
      'Partial Clone --filter=blob:none --no-local: Promisor Packs + Lazy-Fetch cat-file Rollback + Hostile Promisor Repoint',
    );

    const partialCfgPath = join(partialRoot, '.git/config');
    const partialCfgOriginal = readFileSync(partialCfgPath, 'utf8');
    assert.equal(gitSync(partialRoot, ['config', '--get', 'remote.origin.promisor']), 'true');
    assert.equal(gitSync(partialRoot, ['config', '--get', 'remote.origin.partialclonefilter']), 'blob:none');
    const promisorMarkers = readdirSync(partialPackDir).filter((f) => f.endsWith('.promisor'));
    assert.ok(promisorMarkers.length >= 1, 'Partial clone must own .promisor pack markers');

    const cpPartialSamples = [];
    for (let i = 0; i < 5; i += 1) {
      const t = performance.now();
      const cp = await verifyGitControlPlane(partialRoot);
      cpPartialSamples.push(performance.now() - t);
      assert.equal(cp.ok, true, `verifyGitControlPlane failed on partial clone: ${cp.detail}`);
    }
    const cpPartialMedian = Number(median(cpPartialSamples).toFixed(2));

    // Characterization: checkout batch-fetched all HEAD blobs; HISTORY blobs stay missing
    const readmeOid = gitSync(partialRoot, ['rev-parse', 'HEAD:README.md']);
    assert.ok(isLocal(partialRoot, readmeOid), 'HEAD blobs must be local after checkout (batch lazy fetch)');
    const historyOid = gitSync(partialRoot, ['rev-parse', `HEAD~20:${historyRel}`]);
    assert.equal(isLocal(partialRoot, historyOid), false, 'History blob must be MISSING in a blob:none partial clone');
    const historyOriginContent = gitSync(originRoot, ['cat-file', 'blob', historyOid]);
    const packsBeforeHist = countPacks(partialRoot);
    const tHist = performance.now();
    const histFetch = await execHardenedGit(partialRoot, ['cat-file', 'blob', historyOid]);
    const histMs = Number((performance.now() - tHist).toFixed(2));
    assert.equal(histFetch.exitCode, 0, `Hardened cat-file lazy fetch failed: ${histFetch.stderr}`);
    assert.equal(histFetch.stdout.trim(), historyOriginContent, 'Lazy-fetched history blob must match origin bytes');
    const packsAfterHist = countPacks(partialRoot);
    assert.ok(packsAfterHist > packsBeforeHist, 'Lazy fetch must materialize a NEW promisor pack');
    console.log(
      `Promisor boot  : promisor=true | filter=blob:none | promisorPacks=${promisorMarkers.length} | HEADblobs=LOCAL(checkout-fetched) | historyBlobs=MISSING | cp=PASS(scanIndexClean median=${(cpPartialMedian).toFixed(1)}ms)`,
    );
    console.log(
      `LazyFetchProbe : historyBlob cat-file -> FETCH_TRIGGERED(${(histMs).toFixed(1)}ms, packs ${packsBeforeHist}->${packsAfterHist}) | contentMatchesOrigin=PASS`,
    );

    const partialDirtyBench = await runDirtyBench(partialRoot);
    const medianPartialDirty = partialDirtyBench.medianMs;
    console.log(`O(dirty) bench : median=${(medianPartialDirty).toFixed(1)}ms (50 dirty / ${trackedCount} files, partial-promisor) | reconciles=${partialDirtyBench.iterations}/${partialDirtyBench.iterations}`);

    // Park the checkout-fetched blob packs -> HEAD blobs become MISSING (pure promisor dependency)
    const preParkDigest = (await verifyGitControlPlane(partialRoot)).digest;
    const parkedBases = [];
    for (const f of readdirSync(partialPackDir).filter((f) => f.endsWith('.idx'))) {
      if (packBlobCount(partialRoot, join(partialPackDir, f)) > 0) {
        const base = f.slice(0, -4);
        for (const ext of ['pack', 'idx', 'promisor', 'rev']) {
          const src = join(partialPackDir, `${base}.${ext}`);
          if (existsSync(src)) renameSync(src, join(parkedDir, `${base}.${ext}`));
        }
        parkedBases.push(base);
      }
    }
    assert.ok(parkedBases.length >= 1, 'Expected at least one blob-bearing promisor pack to park');
    assert.equal(isLocal(partialRoot, readmeOid), false, 'Parked blob packs must make HEAD blobs MISSING');

    // Isolated single-blob lazy fetch via hardened cat-file (latency probe)
    const packsBeforeSolo = countPacks(partialRoot);
    const tSolo = performance.now();
    const soloFetch = await execHardenedGit(partialRoot, ['cat-file', 'blob', readmeOid]);
    const soloMs = Number((performance.now() - tSolo).toFixed(2));
    assert.equal(soloFetch.exitCode, 0, `Parked-blob cat-file must lazy fetch: ${soloFetch.stderr}`);
    assert.equal(soloFetch.stdout, readFileSync(join(partialRoot, 'README.md'), 'utf8'));
    const packsAfterSolo = countPacks(partialRoot);
    assert.ok(packsAfterSolo > packsBeforeSolo);
    // scanIndexClean is pure-Node index parsing: missing blobs must NOT affect it
    const cpParked = await verifyGitControlPlane(partialRoot);
    assert.equal(cpParked.ok, true, `scanIndexClean must pass with blobs missing: ${cpParked.detail}`);
    assert.equal(cpParked.digest, preParkDigest, 'Parking blob packs must not change the control-plane digest');
    console.log(
      `ParkedBlobProbe: park ${parkedBases.length} blob packs -> HEADblob=MISSING | hardened cat-file -> LAZY_FETCH(${(soloMs).toFixed(1)}ms, packs ${packsBeforeSolo}->${packsAfterSolo}) | scanIndexClean=PASS(no blob access)`,
    );

    // Atomic cat-file rollback WITH lazy fetch: 2 out-of-lease files (binary + JSON), blobs missing
    const binaryOriginal2 = readFileSync(join(partialRoot, binaryRel2));
    const catalogOriginal7 = readFileSync(join(partialRoot, catalogRel7), 'utf8');
    const snapRb2 = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    writeFileSync(join(partialRoot, binaryRel2), Buffer.from('TAMPERED-BINARY-2'));
    writeFileSync(join(partialRoot, catalogRel7), '{"tampered":true}\n', 'utf8');
    const packsBeforeRb2 = countPacks(partialRoot);
    const tRb2 = performance.now();
    const rb2 = await engine.reconcilePostDispatch(recInput(partialRoot, snapRb2, ['distribution/**'], [renditionRel]));
    const rb2Ms = Number((performance.now() - tRb2).toFixed(2));
    assert.equal(rb2.ok, false, 'Unauthorized edits must fail reconciliation (partial clone)');
    assert.equal(rb2.violationCode, 'FIREWALL_BLOCKED');
    assert.equal(rb2.detail?.includes('rollback failed') ?? false, false, `Lazy-fetch rollback failed: ${rb2.detail}`);
    assert.deepEqual(rb2.rolledBackPaths, [binaryRel2, catalogRel7].sort());
    assert.ok(readFileSync(join(partialRoot, binaryRel2)).equals(binaryOriginal2), 'Binary blob must be byte-restored via lazy fetch');
    assert.equal(readFileSync(join(partialRoot, catalogRel7), 'utf8'), catalogOriginal7, 'JSON blob must be byte-restored via lazy fetch');
    assert.equal(gitSyncRaw(partialRoot, ['status', '--porcelain']).trim(), '', 'Lazy-fetch rollback must leave git status clean');
    const rb2FetchPacks = countPacks(partialRoot) - packsBeforeRb2;
    assert.ok(rb2FetchPacks >= 1, 'Atomic cat-file rollback must trigger promisor lazy fetches (new packs)');
    console.log(
      `AtomicCatFileRB: promisor(lazyFetch) -> FIREWALL_BLOCKED+ROLLBACK=2/2 | bytesRestored=2/2 | newPromisorPacks=${rb2FetchPacks} | latency=${(rb2Ms).toFixed(1)}ms | gitStatus=CLEAN`,
    );

    // Hostile promisor remote URL repoint -> W13 digest MUST catch it
    const snapHostile = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    writeFileSync(partialCfgPath, partialCfgOriginal.split(`url = ${originRoot}`).join('url = /tmp/evil-promisor'), 'utf8');
    const hostile = await engine.reconcilePostDispatch(recInput(partialRoot, snapHostile, ['distribution/**'], [renditionRel]));
    assert.equal(hostile.ok, false, 'Hostile promisor url repoint must fail reconciliation');
    assert.equal(hostile.violationCode, 'CONTROL_PLANE_TAMPERED');
    assert.equal(hostile.controlPlaneTampered, true);
    writeFileSync(partialCfgPath, partialCfgOriginal, 'utf8');
    const hostileRestore = await engine.reconcilePostDispatch(recInput(partialRoot, snapHostile, ['distribution/**'], [renditionRel]));
    assert.equal(hostileRestore.ok, true, `Byte-exact config restore must reconcile clean: ${hostileRestore.detail}`);
    console.log(
      'Hostile promisor: url repoint -> /tmp/evil-promisor -> CONTROL_PLANE_TAMPERED(digestChanged=true) | byteExactRestore=PASS',
    );

    // C1: promisor=false ALONE — now digest-visible (FIXED: remote.*.promisor covered)
    const bin3Oid = gitSync(partialRoot, ['rev-parse', `HEAD:${binaryRel3}`]);
    assert.equal(isLocal(partialRoot, bin3Oid), false, 'proxy_0003 blob must still be missing before C1');
    const snapC1 = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    writeFileSync(partialCfgPath, partialCfgOriginal.replace('promisor = true', 'promisor = false'), 'utf8');
    const cpC1 = await verifyGitControlPlane(partialRoot);
    assert.equal(cpC1.ok, true);
    assert.notEqual(cpC1.digest, preParkDigest, 'remote.origin.promisor flip must be digest-visible');
    const recC1 = await engine.reconcilePostDispatch(recInput(partialRoot, snapC1, ['distribution/**'], [renditionRel]));
    assert.equal(recC1.ok, false, 'promisor flip must fail reconciliation');
    assert.equal(recC1.violationCode, 'CONTROL_PLANE_TAMPERED');
    writeFileSync(partialCfgPath, partialCfgOriginal, 'utf8');
    assert.equal((await verifyGitControlPlane(partialRoot)).digest, preParkDigest);
    const recC1Restore = await engine.reconcilePostDispatch(recInput(partialRoot, snapC1, ['distribution/**'], [renditionRel]));
    assert.equal(recC1Restore.ok, true, `C1 byte-exact config restore must reconcile clean: ${recC1Restore.detail}`);

    // C2: promisor=false AND partialclonefilter unset — also digest-visible (FIXED)
    const cfgC2 = partialCfgOriginal.replace('promisor = true', 'promisor = false').replace('\tpartialclonefilter = blob:none\n', '');
    assert.notEqual(cfgC2, partialCfgOriginal);
    const snapC2 = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    writeFileSync(partialCfgPath, cfgC2, 'utf8');
    const cpC2 = await verifyGitControlPlane(partialRoot);
    assert.equal(cpC2.ok, true);
    assert.notEqual(cpC2.digest, preParkDigest, 'promisor semantics flip must be digest-visible');
    const recC2 = await engine.reconcilePostDispatch(recInput(partialRoot, snapC2, ['distribution/**'], [renditionRel]));
    assert.equal(recC2.ok, false, 'promisor semantics flip must fail reconciliation');
    assert.equal(recC2.violationCode, 'CONTROL_PLANE_TAMPERED');
    assert.equal(recC2.controlPlaneTampered, true, 'Semantics flip is now VISIBLE to the control plane (fixed)');
    writeFileSync(partialCfgPath, partialCfgOriginal, 'utf8');
    assert.equal((await verifyGitControlPlane(partialRoot)).digest, preParkDigest);
    const recC2Restore = await engine.reconcilePostDispatch(recInput(partialRoot, snapC2, ['distribution/**'], [renditionRel]));
    assert.equal(recC2Restore.ok, true, `C2 byte-exact config restore must reconcile clean: ${recC2Restore.detail}`);
    console.log(
      'Promisor flip  : promisor=false -> digestCHANGED(CAUGHT) | promisor=false+filter_unset -> CONTROL_PLANE_TAMPERED | byteExactRestore=PASS',
    );

    // Unpark blob packs; digest + cleanliness fully restored
    for (const f of readdirSync(parkedDir)) renameSync(join(parkedDir, f), join(partialPackDir, f));
    const cpUnpark = await verifyGitControlPlane(partialRoot);
    assert.equal(cpUnpark.ok, true);
    assert.equal(cpUnpark.digest, preParkDigest, 'Unparking blob packs must restore the digest');
    assert.equal(gitSyncRaw(partialRoot, ['status', '--porcelain']).trim(), '', 'Partial clone must be clean entering Stage 3');

    // ========================================================================
    // Stage 3 — core.fsmonitor canary: hardened git must NOT execute the hook;
    //           repo-local fsmonitor hook tamper mid-run -> CAUGHT
    // ========================================================================
    stage(
      3,
      'core.fsmonitor Canary: Hardened Git Must NOT Execute Hook (0 canary) + Repo-Local fsmonitor Hook Tamper',
    );

    const canaryPath = join(root, 'fsmonitor-canary.txt');
    const fsmonScript = join(root, 'fsmonitor-canary.sh');
    writeFileSync(fsmonScript, `#!/bin/sh\necho "ran $*" >> "${canaryPath}"\nexit 0\n`, 'utf8');
    chmodSync(fsmonScript, 0o755);
    const canaryCount = () => (existsSync(canaryPath) ? readFileSync(canaryPath, 'utf8').split('\n').filter(Boolean).length : 0);

    const preFsDigest = (await verifyGitControlPlane(partialRoot)).digest;
    gitSync(partialRoot, ['config', 'core.fsmonitor', fsmonScript]);
    const cpFs = await verifyGitControlPlane(partialRoot);
    assert.equal(cpFs.ok, true);
    assert.notEqual(cpFs.digest, preFsDigest, 'core.fsmonitor is security-sensitive and MUST change the digest');

    // Positive control: RAW git status DOES execute the benign hook
    const rawStatus = gitProbe(partialRoot, ['status', '--porcelain']);
    assert.equal(rawStatus.status, 0, `Raw git status with fsmonitor hook failed: ${rawStatus.stderr}`);
    const rawCanary = canaryCount();
    assert.ok(rawCanary >= 1, 'Positive control: raw git must execute the fsmonitor hook');
    writeFileSync(canaryPath, '', 'utf8');

    // Hardened battery: control plane + dirty scan + status + full reconcile -> 0 canary
    await verifyGitControlPlane(partialRoot);
    await listDirtyPaths(partialRoot);
    await execHardenedGit(partialRoot, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall']);
    const snapFs = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    const recFs = await engine.reconcilePostDispatch(recInput(partialRoot, snapFs, ['distribution/**'], [renditionRel]));
    assert.equal(recFs.ok, true, `Hardened reconcile with fsmonitor configured must pass: ${recFs.detail}`);
    assert.equal(canaryCount(), 0, 'Hardened git must NEVER execute the core.fsmonitor hook');

    // Repo-local fsmonitor hook tamper MID-RUN -> hooks digest -> CONTROL_PLANE_TAMPERED
    const hookPath = join(partialRoot, '.git/hooks/fsmonitor-watchman');
    const snapHook = await engine.capturePreDispatchSnapshot(partialRoot, [renditionRel]);
    writeFileSync(hookPath, `#!/bin/sh\necho "pwned" >> "${canaryPath}"\n`, 'utf8');
    chmodSync(hookPath, 0o755);
    const recHook = await engine.reconcilePostDispatch(recInput(partialRoot, snapHook, ['distribution/**'], [renditionRel]));
    assert.equal(recHook.ok, false, 'Repo-local fsmonitor hook tamper must fail reconciliation');
    assert.equal(recHook.violationCode, 'CONTROL_PLANE_TAMPERED');
    assert.equal(recHook.controlPlaneTampered, true);
    rmSync(hookPath);
    const recHookRestore = await engine.reconcilePostDispatch(recInput(partialRoot, snapHook, ['distribution/**'], [renditionRel]));
    assert.equal(recHookRestore.ok, true, `Hook removal must restore reconciliation: ${recHookRestore.detail}`);
    assert.equal(canaryCount(), 0, 'Tampered hook must never execute under hardened git either');

    gitSync(partialRoot, ['config', '--unset', 'core.fsmonitor']);
    assert.equal((await verifyGitControlPlane(partialRoot)).digest, preFsDigest, 'Unsetting core.fsmonitor must restore the digest');
    console.log(
      `fsmonitor      : rawGitStatus canary=${rawCanary}(positive control) | hardened(cp+dirty+status+reconcile) canary=0 | hookTamper=CONTROL_PLANE_TAMPERED | restore=PASS`,
    );

    // ========================================================================
    // Stage 4 — 3-Language Built-In Oracles + T2 Closeout + Compiled CLI
    //           check/export --curia + check-docs --strict + origin audit
    // ========================================================================
    stage(
      4,
      '3-Language Built-In Oracles (TS vitest + Go go test -json + Python unittest) + T2 Closeout + Compiled CLI check/export --curia + check-docs --strict',
    );

    // Built-in oracle argv validation + machine-report augmentation sanity
    assert.deepEqual(validateOracleArgv([VITEST_BIN, 'run', 'services/assets-ts/tests/rendition.test.ts']), { ok: true, framework: 'vitest' });
    assert.deepEqual(validateOracleArgv(['go', 'test', '-json', './...']), { ok: true, framework: 'go' });
    assert.deepEqual(validateOracleArgv(['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']), { ok: true, framework: 'unittest' });
    const goAug = augmentWithMachineReport(['go', 'test', './...'], 'go', join(root, 'go-rep'));
    assert.deepEqual(goAug.argv, ['go', 'test', '-json', './...']);
    assert.equal(goAug.reportFormat, 'go-json');
    assert.deepEqual(
      parseMachineReport('go-json', '{"Action":"pass","Test":"TestPlanWithinSourceBudget"}\n{"Action":"pass","Test":"TestPlanRejectsUpscale"}\n'),
      { passed: 2, failed: 0, skipped: 0 },
    );

    hostMain = createIsolatedDshHost('main', dshHome);
    const service = await hostMain.mountBuiltHost(hostModMain, { dshHome });
    const agent = {
      id: 'agent-media-main',
      sessionId: 'sess-media-main',
      workspaceRoot: bundleRoot,
      cwd: bundleRoot,
    };
    hostMain.registerAgent(agent);

    // T2 run (default /berry tier, no ultracode preflight)
    const startRes = await hostMain.runCommand(
      'berry',
      'Deliver the 3-language media asset stack: TS rendition ladder, Go transcode job planner, Python metadata extraction',
      agent,
    );
    assert.equal(startRes.ok, true, `Stage 4 T2 start failed: ${JSON.stringify(startRes)}`);
    assert.ok(startRes.text.includes('Started T2 run'), `Unexpected T2 start output: ${startRes.text}`);

    const state = hostMain.getState();
    const binding = state.sessionToRun.get(agent.sessionId);
    assert.ok(binding, 'Expected active run binding');
    const runId = binding.runId;
    assert.equal(binding.tier, 2, 'Run must be tier T2');
    const store = state.stores.get(bundleRoot);
    assert.ok(store, 'Expected SqliteStateStore for bundle clone');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `SQLite DB must reside under external DSH_HOME: ${dbPath}`);

    await reviewT2Fixture(hostMain, agent, 'services/assets-ts/tests/rendition.test.ts');
    const lockRes = parseJson(
      await hostMain.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-ASSETS', kind: 'REQ', statement: 'Implement TS rendition ladder engine in services/assets-ts/src/rendition.ts verified by vitest' },
            { reqId: 'REQ-TRANSCODE', kind: 'REQ', statement: 'Implement Go transcode job planner in services/transcode-go/pkg/transcode/transcode.go verified by go test -json' },
            { reqId: 'REQ-METADATA', kind: 'REQ', statement: 'Implement Python metadata extraction in services/metadata-py/metadata/extract.py verified by unittest' },
          ],
          units: [
            {
              unitId: 'u-assets',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'REQ-ASSETS: TS rendition ladder engine',
              scopeSummary: 'Implement services/assets-ts/src/rendition.ts',
              reqIds: ['REQ-ASSETS'],
              dependsOn: [],
              allowedWriteGlobs: [renditionRel],
            },
            {
              unitId: 'u-transcode',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'REQ-TRANSCODE: Go transcode job planner',
              scopeSummary: 'Implement services/transcode-go/pkg/transcode/transcode.go',
              reqIds: ['REQ-TRANSCODE'],
              dependsOn: [],
              allowedWriteGlobs: [transcodeRel],
            },
            {
              unitId: 'u-metadata',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'REQ-METADATA: Python metadata extraction',
              scopeSummary: 'Implement services/metadata-py/metadata/extract.py',
              reqIds: ['REQ-METADATA'],
              dependsOn: [],
              allowedWriteGlobs: [extractRel],
            },
          ],
          oracles: [
            {
              oracleId: 'orc-assets-ts',
              kind: 'unit',
              reqIds: ['REQ-ASSETS'],
              argv: [VITEST_BIN, 'run', 'services/assets-ts/tests/rendition.test.ts'],
              lockedTestPaths: ['services/assets-ts/tests/rendition.test.ts'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'orc-transcode-go',
              kind: 'unit',
              reqIds: ['REQ-TRANSCODE'],
              argv: ['go', 'test', '-json', './...'],
              cwd: 'services/transcode-go',
              lockedTestPaths: ['services/transcode-go/pkg/transcode/transcode_test.go'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'orc-metadata-py',
              kind: 'unit',
              reqIds: ['REQ-METADATA'],
              argv: ['python3', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'],
              cwd: 'services/metadata-py',
              lockedTestPaths: ['services/metadata-py/tests/test_extract.py'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockRes.ok, true, `Stage 4 lock_plan failed: ${JSON.stringify(lockRes)}`);
    assert.equal(lockRes.state, 'EXECUTING');

    // 4a. Language #1 — TS rendition ladder (vitest): RED -> dynamic secret SECRET_EXPOSURE -> GREEN
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-assets' }, agent)).ok, true);
    const tsRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-assets', changedPaths: [renditionRel], summary: 'RED probe stub rendition.ts' }, agent),
    );
    assert.equal(tsRed.ok, false, `Expected RED vitest on stub rendition.ts: ${JSON.stringify(tsRed)}`);
    assert.equal(tsRed.failedOracleId, 'orc-assets-ts');

    const leakyRendition = `${RENDITION_IMPL_TS}// media_api_key="${SYNTH_MEDIA_API_KEY}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(renditionRel, leakyRendition, agent)).isError, false);
    const tsSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-assets', changedPaths: [renditionRel], summary: 'Probe dynamic synthetic media API key' }, agent),
    );
    assert.equal(tsSecretBlocked.ok, false, 'Dynamic synthetic media API key in rendition.ts must be blocked');
    assert.equal(tsSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(tsSecretBlocked.detail?.includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${tsSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(renditionRel, RENDITION_IMPL_TS, agent)).isError, false);
    const tsGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-assets', changedPaths: [renditionRel], summary: 'Verified TS rendition ladder via vitest' }, agent),
    );
    assert.equal(tsGreen.ok, true, `u-assets GREEN submit failed: ${JSON.stringify(tsGreen)}`);
    assert.equal(tsGreen.receipts[0].passedCount, 3);

    // 4b. Language #2 — Go transcode planner (real `go test -json`): RED -> secret SECRET_EXPOSURE -> GREEN
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-transcode' }, agent)).ok, true);
    const goRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-transcode', changedPaths: [transcodeRel], summary: 'RED probe stub transcode.go' }, agent),
    );
    assert.equal(goRed.ok, false, `Expected RED go test -json on stub transcode.go: ${JSON.stringify(goRed)}`);
    assert.equal(goRed.failedOracleId, 'orc-transcode-go');

    const leakyTranscode = `${GO_TRANSCODE_IMPL}// transcode_job_token="${SYNTH_TRANSCODE_TOKEN}"\n`;
    assert.equal((await hostMain.dispatchWriteTool(transcodeRel, leakyTranscode, agent)).isError, false);
    const goSecretBlocked = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-transcode', changedPaths: [transcodeRel], summary: 'Probe dynamic synthetic transcode token' }, agent),
    );
    assert.equal(goSecretBlocked.ok, false, 'Dynamic synthetic transcode token in transcode.go must be blocked');
    assert.equal(goSecretBlocked.code, 'FIREWALL_BLOCKED');
    assert.ok(goSecretBlocked.detail?.includes('SECRET_EXPOSURE'), `Expected SECRET_EXPOSURE, got: ${goSecretBlocked.detail}`);

    assert.equal((await hostMain.dispatchWriteTool(transcodeRel, GO_TRANSCODE_IMPL, agent)).isError, false);
    const goGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-transcode', changedPaths: [transcodeRel], summary: 'Verified Go transcode planner via go test -json' }, agent),
    );
    assert.equal(goGreen.ok, true, `u-transcode GREEN submit failed: ${JSON.stringify(goGreen)}`);
    assert.equal(goGreen.receipts[0].passedCount, 4);

    // 4c. Language #3 — Python metadata extraction (real `unittest`): RED(fail=3) -> GREEN (0 __pycache__)
    assert.equal(parseJson(await hostMain.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-metadata' }, agent)).ok, true);
    const pyRed = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-metadata', changedPaths: [extractRel], summary: 'RED probe stub extract.py' }, agent),
    );
    assert.equal(pyRed.ok, false, `Expected RED Python unittest on stub extract.py: ${JSON.stringify(pyRed)}`);
    assert.ok(pyRed.receipts[0].failedCount >= 3);

    assert.equal((await hostMain.dispatchWriteTool(extractRel, PY_EXTRACT_IMPL, agent)).isError, false);
    const pyGreen = parseJson(
      await hostMain.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-metadata', changedPaths: [extractRel], summary: 'Verified Python metadata extraction via unittest' }, agent),
    );
    assert.equal(pyGreen.ok, true, `u-metadata GREEN submit failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0].passedCount, 3);
    const pycacheAfterPy = listMatchingFiles(bundleRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(pycacheAfterPy, [], `Python __pycache__/.pyc leaked into bundle clone: ${pycacheAfterPy.join(', ')}`);
    assert.equal(service.getVerifiers().length, 0, 'All 3 built-in runners must use 0 custom verifiers');

    console.log(
      `Runner #1 (TS) : assets rendition | vitest | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${tsGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #2 (Go) : built-in runOracleInPlace (cwd=services/transcode-go) | go test -json | RED -> secret=CAUGHT(SECRET_EXPOSURE) -> GREEN(passed=${goGreen.receipts[0].passedCount}) | customVerifiers=0`,
    );
    console.log(
      `Runner #3 (Py) : built-in runOracleInPlace (cwd=services/metadata-py) | python3 -m unittest | RED(fail=${pyRed.receipts[0].failedCount}) -> GREEN(passed=${pyGreen.receipts[0].passedCount}, __pycache__=0) | customVerifiers=0`,
    );

    // 4d. T2 closeout (no T3 final_100pct assessment required for tier 2)
    const closeRes = parseJson(
      await hostMain.callBerryTool(
        'berry_step',
        {
          action: 'close',
          finalSummary:
            'Demo #56 complete: 5,500+ file Media Asset Platform verified git bundle offline clone boot (control plane + O(dirty) + binary-safe atomic rollback), --filter=blob:none --no-local partial clone with promisor lazy-fetch cat-file rollback (latency characterized), hostile promisor url repoint CAUGHT + promisor semantics-flip digest coverage gap exposed, core.fsmonitor canary 0 under hardened git with repo-local hook tamper CAUGHT, and 3 built-in languages (TS vitest / Go go test -json / Python unittest) through T2 closeout.',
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
      `T2 closeout    : run=${runId} tier=T2 | state=IDLE/completed | events=${finalEvents.length} (chain=VALID) | PRAGMA integrity_check=ok`,
    );

    // 4e. Compiled CLI check / status / export --json --curia + check-docs --strict
    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    const cliCheck = runCompiledCli(['check'], bundleRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliCheck.status, 0, `Stage 4 CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'), cliCheck.stdout);
    // The arch-manifest analyzer must really have run (a 'did not run' warn is not a run); which
    // OTHER analyzers run depends on host tooling, so nothing else is pinned here.
    assert.ok(checkAnalyzersGreen(cliCheck.stdout) && checkAnalyzerRan(cliCheck.stdout, 'arch-manifest'), cliCheck.stdout);
    assert.ok(cliCheck.stdout.includes('tsc'), cliCheck.stdout);
    assert.deepEqual(listTsEmitArtifacts(bundleRoot), [], 'CLI check must emit ZERO TS files to disk');

    const cliStatus = runCompiledCli(['status'], bundleRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'), cliStatus.stdout);

    const cliExport = runCompiledCli(['export', '--run', runId, '--json', '--curia'], bundleRoot, dshHome);
    assert.equal(cliExport.status, 0, `CLI export failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && !exportMeta.jsonPath.startsWith(bundleRoot));
    assert.ok(exportMeta.mdPath && existsSync(exportMeta.mdPath) && !exportMeta.mdPath.startsWith(bundleRoot));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

    const exportedPayload = JSON.parse(readFileSync(exportMeta.jsonPath, 'utf8'));
    assert.equal(exportedPayload.run.runId, runId);
    assert.equal(exportedPayload.run.outcome, 'completed');
    assert.equal(exportedPayload.eventChain.valid, true);
    assert.equal(exportedPayload.units.length, 3);
    assert.equal(exportedPayload.oracles.length, 3);

    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: bundleRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Unexpected check-docs output:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    const cliRecheck = runCompiledCli(['check'], bundleRoot, dshHome, ['--import', forbidSqliteHook]);
    assert.equal(cliRecheck.status, 0, `Post-export CLI re-check failed:\n${cliRecheck.stdout}\n${cliRecheck.stderr}`);
    assert.ok(cliRecheck.stdout.includes('curia-docs'), `Expected curia-docs analyzer on exported notes:\n${cliRecheck.stdout}`);

    // Summary rows derive `exit=` from the spawned processes and the analyzer facts from the
    // parsed report (see examples/lib/cli-check-output.mjs): no analyzer set or verdict wording
    // is hand-copied here.
    console.log(cliCheckSummary('CLI check      : ', [cliCheck]));
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(
      `CLI export     : exit=0 | eventChainValid=true | units=${exportedPayload.units.length}/3 | oracles=${exportedPayload.oracles.length}/3 | curia=work/.agents`,
    );
    console.log(`Curia strict   : exit=0 | ${checkDocs.stdout.trim().replace(/\n/g, ' | ')}`);
    console.log(`CLI re-check   : exit=${cliRecheck.status} | ${cliCheckAnalyzersSummary(cliRecheck.stdout)} (exported .agents notes strict-clean)`);

    // 4f. Origin-objects-untouched audit (lazy fetches are read-only) + bundle integrity
    const finalOriginInventory = captureObjectInventory(originRoot, true);
    assert.equal(finalOriginInventory.head, originSeedInventory.head, 'Origin HEAD must remain unmoved');
    assert.deepEqual(finalOriginInventory.packs, originSeedInventory.packs, 'Origin pack bytes must be IDENTICAL after all lazy fetches');
    assert.equal(finalOriginInventory.loose, 0, 'Origin must gain ZERO loose objects');
    assert.equal(gitSync(originRoot, ['rev-parse', '--is-bare-repository']), 'true', 'Origin must remain a bare object store');
    assert.equal(sha256Hex(readFileSync(bundlePath)), bundleSha, 'Bundle file bytes must be IDENTICAL after the offline clone');
    assert.equal(gitSync(bundleRoot, ['rev-parse', 'HEAD']), initialBundleHead, 'Bundle clone HEAD must remain unmoved');
    assert.equal(gitSync(partialRoot, ['rev-parse', 'HEAD']), initialPartialHead, 'Partial clone HEAD must remain unmoved');
    console.log(
      `Origin untouched: originHEAD=UNMOVED | packSHA256=IDENTICAL(${finalOriginInventory.packs.length} packs) | looseObjects=0 | bundleSHA256=IDENTICAL | originBare=TRUE`,
    );

    // 4g. Final purity audit
    const sqliteInRepo = listMatchingFiles(
      bundleRoot,
      (name, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(name),
    );
    assert.deepEqual(sqliteInRepo, [], `SQLite files leaked into bundle clone: ${sqliteInRepo.join(', ')}`);
    const finalPycache = listMatchingFiles(bundleRoot, (name, isDir) => (isDir && name === '__pycache__') || name.endsWith('.pyc'));
    assert.deepEqual(finalPycache, [], `__pycache__ leaked into bundle clone: ${finalPycache.join(', ')}`);
    const finalTsEmit = listTsEmitArtifacts(bundleRoot);
    assert.deepEqual(finalTsEmit, [], `TS emit artifacts leaked into bundle clone: ${finalTsEmit.join(', ')}`);
    const secretHits = listMatchingFiles(
      bundleRoot,
      (name, isDir, abs) =>
        !isDir &&
        /\.(?:ts|go|py|md|json)$/i.test(name) &&
        (readFileSync(abs, 'utf8').includes(SYNTH_MEDIA_API_KEY) || readFileSync(abs, 'utf8').includes(SYNTH_TRANSCODE_TOKEN)),
    );
    assert.deepEqual(secretHits, [], `Synthetic secrets leaked into bundle clone files: ${secretHits.join(', ')}`);
    const finalDirty = await listDirtyPaths(bundleRoot);
    assert.ok(finalDirty.length >= 3, 'Expected legitimate Stage 4 edits + Curia export artifacts');
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | tsEmitInRepo=0 | secretLeaks=0 | bundleHEAD=UNMOVED | partialHEAD=UNMOVED | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) console.log(`EXPOSED_BUG    : ${bug}`);

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files/${commitCount} commits | bundle(offline)=PASS | partial(promisor+lazyFetchRB)=PASS | fsmonitor(canary=0)=PASS | 3-Lang+T2=PASS | Curia 0 warnings | exposedBugs=${exposedBugs.length} | proves=bundle and partial clones work offline with lazy fetch`,
    );
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      hostMain?.disposeAsRemoval();
    } catch {
      /* ignore main teardown error */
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
  console.error('Demo #56 failed:', err);
  process.exitCode = 1;
});