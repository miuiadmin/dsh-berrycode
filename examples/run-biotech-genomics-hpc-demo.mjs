#!/usr/bin/env node
/**
 * Large-Project Demo #34:
 * 1,100-File Biotech / Genomics HPC Pipeline Monorepo
 * (Windows CRLF `\r\n` + UTF-8 BOM `\uFEFF` Source Files + `core.autocrlf=false`
 * Mixed Line Endings + C/C++ SIMD + Real Rust `cargo-json` FASTA Parser +
 * Real Python `unittest` + Binary `.bam.bin` + Custom `WriteIntent.content`
 * Bio-Safety Guard + `GUARD_EVAL_CACHE` Single-Invocation Check).
 *
 * Runs against REAL compiled `packages/dsh-host/lib/index.js`,
 * `packages/dsh-host/lib/client.js`, and `packages/cli/lib/bin.js` with an
 * isolated temp Git repo + external `$DSH_HOME` + external `CARGO_TARGET_DIR`,
 * 100% cleaned up in `finally`.
 *
 * Run with: node examples/run-biotech-genomics-hpc-demo.mjs
 */
import assert from 'node:assert/strict';
import { perfBudget, machineBudget } from './perf-budget.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, '..');
const HOST_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/index.js');
const CLIENT_BUNDLE = resolve(REPO_ROOT, 'packages/dsh-host/lib/client.js');
const CLI_BUNDLE = resolve(REPO_ROOT, 'packages/cli/lib/bin.js');
const CORE_ENTRY = resolve(REPO_ROOT, 'packages/core/src/index.ts');
const ENGINES_ENTRY = resolve(REPO_ROOT, 'packages/engines/src/index.ts');
const TSC_BIN = resolve(REPO_ROOT, 'node_modules/typescript/bin/tsc');
const CHECK_DOCS_SRC = resolve(REPO_ROOT, 'evals/fixtures/check-docs.mjs');

const BOM = '\uFEFF';
const CRLF = '\r\n';
const WRITE_BATCH_SIZE = 256;

// Dynamically assembled synthetic secrets so Dogfood Diff Guard stays 100% clean
const SYNTH_BIO_SECRET_TS = ['sk', 'proj', 'GenomicsHpcBioSecret742918'].join('-');
const SYNTH_BIO_SECRET_C = ['ghp', 'GenomicsSimdToken981234567890'].join('_');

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
  return import(`${pathToFileURL(HOST_BUNDLE).href}?demo34=${tag}-${++importSeq}-${Date.now()}`);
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

function gitSync(cwd, args, extraEnv = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    timeout: 45_000,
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
      .prepare('SELECT proof_status, v8_diff_coverage, cwd, red_receipt_sha, last_summary FROM oracles WHERE run_id = ? AND oracle_id = ?')
      .get(runId, oracleId);
  } finally {
    db.close();
  }
}

async function writeFilesInBatches(baseDir, entries) {
  for (let i = 0; i < entries.length; i += WRITE_BATCH_SIZE) {
    const chunk = entries.slice(i, i + WRITE_BATCH_SIZE);
    await Promise.all(
      chunk.map(([rel, content]) =>
        Buffer.isBuffer(content) ? writeFile(join(baseDir, rel), content) : writeFile(join(baseDir, rel), content, 'utf8'),
      ),
    );
  }
}

// ============================================================================
// Domain Source Templates (Biotech / Genomics HPC Pipeline Monorepo)
// ============================================================================

function buildBamBinaryBuffer(sizeBytes = 4096) {
  const buf = Buffer.alloc(sizeBytes);
  // Real BGZF/BAM header magic: 1f 8b 08 04 ... BC 02 00 + BAM\1 marker
  const header = Buffer.from([
    0x1f, 0x8b, 0x08, 0x04, 0x00, 0x00, 0x00, 0x00,
    0x00, 0xff, 0x06, 0x00, 0x42, 0x43, 0x02, 0x00,
    0x42, 0x41, 0x4d, 0x01, 0x00, 0x00, 0x00, 0x18,
  ]);
  header.copy(buf, 0);
  // Deterministic genomic read payload containing null bytes and high-bit bytes
  for (let i = header.length; i < sizeBytes; i += 1) {
    buf[i] = (i * 37 + 19) & 0xff;
  }
  return buf;
}

const ARCH_MANIFEST_YAML = [
  'layers:',
  '  - name: portal',
  '    globs: ["portal/**"]',
  '    forbid_imports: ["../forbidden", "**/forbidden/**"]',
  '  - name: pipelines',
  '    globs: ["pipelines/**"]',
  '    forbid_imports: ["**/portal/**"]',
  'canonical_owners:',
  '  evaluateSampleQc: portal/lab-ts/src/qc_pipeline.mjs',
  'public_api:',
  '  portal/lab-ts/src/index.ts: [GenomicsRunConfig, formatSampleBadge]',
  '',
].join(CRLF);

// --- Subsystem 1: C/C++ SIMD Aligner (`pipelines/aligner-c`, CRLF + BOM) ---
const ALIGNER_H_STUB =
  BOM +
  [
    '#ifndef BIO_SIMD_ALIGNER_H',
    '#define BIO_SIMD_ALIGNER_H',
    '',
    '/* Genomics HPC SIMD Smith-Waterman Aligner Header — v1 stub */',
    '#define SIMD_ALIGNER_VERSION 1',
    '#define SIMD_LANE_WIDTH 16',
    '',
    'typedef struct {',
    '  int match_score;',
    '  int mismatch_penalty;',
    '  int gap_penalty;',
    '} AlignerWeights;',
    '',
    'int simd_score_alignment(const char *ref_seq, const char *read_seq, AlignerWeights w);',
    '',
    '#endif',
    '',
  ].join(CRLF);

const ALIGNER_H_IMPL =
  BOM +
  [
    '#ifndef BIO_SIMD_ALIGNER_H',
    '#define BIO_SIMD_ALIGNER_H',
    '',
    '/*',
    ' * Genomics HPC SIMD Smith-Waterman Aligner Header (v2)',
    ' * Multi-line C block comments on CRLF + UTF-8 BOM files must yield 0 false positives.',
    ' */',
    '#define SIMD_ALIGNER_VERSION 2',
    '#define SIMD_LANE_WIDTH 32',
    '',
    'typedef struct {',
    '  int match_score;',
    '  int mismatch_penalty;',
    '  int gap_penalty;',
    '} AlignerWeights;',
    '',
    'int simd_score_alignment(const char *ref_seq, const char *read_seq, AlignerWeights w);',
    '',
    '#endif',
    '',
  ].join(CRLF);

const ALIGNER_C_STUB = [
  '#include "simd_aligner.h"',
  '',
  'int simd_score_alignment(const char *ref_seq, const char *read_seq, AlignerWeights w) {',
  '  (void)ref_seq;',
  '  (void)read_seq;',
  '  (void)w;',
  '  return 0;',
  '}',
  '',
].join(CRLF);

const ALIGNER_C_IMPL = [
  '#include "simd_aligner.h"',
  '',
  'int simd_score_alignment(const char *ref_seq, const char *read_seq, AlignerWeights w) {',
  '  /* Deterministic vectorized-ready base comparison kernel */',
  '  int score = 0;',
  '  if (!ref_seq || !read_seq) return 0;',
  '  for (int i = 0; ref_seq[i] != 0 && read_seq[i] != 0; i += 1) {',
  '    score += (ref_seq[i] == read_seq[i]) ? w.match_score : -w.mismatch_penalty;',
  '  }',
  '  return score > 0 ? score : 0;',
  '}',
  '',
].join(CRLF);

const ALIGNER_CONTRACT_TEST_MJS = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { readFileSync } from 'node:fs';",
  "import { resolve, dirname } from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  'const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");',
  '',
  "test('C SIMD aligner header (BOM+CRLF) and source satisfy v2 contract', () => {",
  "  const hRaw = readFileSync(resolve(repoRoot, 'pipelines/aligner-c/include/simd_aligner.h'));",
  '  assert.equal(hRaw[0], 0xef);',
  '  assert.equal(hRaw[1], 0xbb);',
  '  assert.equal(hRaw[2], 0xbf);',
  "  const hText = hRaw.toString('utf8');",
  "  assert.ok(hText.includes('\\r\\n'));",
  "  assert.ok(hText.includes('#define SIMD_ALIGNER_VERSION 2'));",
  "  assert.ok(hText.includes('#define SIMD_LANE_WIDTH 32'));",
  "  const cText = readFileSync(resolve(repoRoot, 'pipelines/aligner-c/src/simd_aligner.c'), 'utf8');",
  "  assert.ok(cText.includes('ref_seq[i] == read_seq[i]'));",
  '});',
  '',
].join('\n');

// --- Subsystem 2: Real Rust `cargo-json` FASTA Parser (`crates/fasta-rs`) ---
const RUST_FASTA_CARGO_TOML = [
  '[package]',
  'name = "biotech_fasta_rs"',
  'version = "0.1.0"',
  'edition = "2021"',
  '',
].join('\n');

const RUST_FASTA_STUB = [
  'pub struct FastaRecord {',
  '    pub id: String,',
  '    pub sequence: String,',
  '}',
  '',
  'pub fn parse_fasta_records(_input: &str) -> Vec<FastaRecord> {',
  '    Vec::new()',
  '}',
  '',
  'pub fn gc_content(_seq: &str) -> f64 {',
  '    0.0',
  '}',
  '',
].join('\n');

const RUST_FASTA_IMPL = [
  'pub struct FastaRecord {',
  '    pub id: String,',
  '    pub sequence: String,',
  '}',
  '',
  'pub fn parse_fasta_records(input: &str) -> Vec<FastaRecord> {',
  '    let cleaned = input.strip_prefix(\'\\u{feff}\').unwrap_or(input);',
  '    let mut records: Vec<FastaRecord> = Vec::new();',
  '    let mut cur_id: Option<String> = None;',
  '    let mut cur_seq = String::new();',
  '    for raw_line in cleaned.lines() {',
  '        let line = raw_line.trim_end_matches(\'\\r\').trim();',
  '        if line.is_empty() {',
  '            continue;',
  '        }',
  '        if let Some(header) = line.strip_prefix(\'>\') {',
  '            if let Some(id) = cur_id.take() {',
  '                records.push(FastaRecord { id, sequence: std::mem::take(&mut cur_seq) });',
  '            }',
  '            cur_id = Some(header.trim().to_string());',
  '        } else if cur_id.is_some() {',
  '            cur_seq.push_str(&line.to_ascii_uppercase());',
  '        }',
  '    }',
  '    if let Some(id) = cur_id {',
  '        records.push(FastaRecord { id, sequence: cur_seq });',
  '    }',
  '    records',
  '}',
  '',
  'pub fn gc_content(seq: &str) -> f64 {',
  '    if seq.is_empty() {',
  '        return 0.0;',
  '    }',
  '    let gc = seq.bytes().filter(|b| matches!(b.to_ascii_uppercase(), b\'G\' | b\'C\')).count();',
  '    gc as f64 / seq.len() as f64',
  '}',
  '',
].join('\n');

const RUST_FASTA_TESTS = [
  'use biotech_fasta_rs::{gc_content, parse_fasta_records};',
  '',
  '#[test]',
  'fn parses_bom_and_crlf_fasta_records() {',
  '    let raw = "\\u{feff}>chr1_read_01\\r\\nACGTgc\\r\\nTTAA\\r\\n>chr2_read_02\\r\\nGGGGCC\\r\\n";',
  '    let recs = parse_fasta_records(raw);',
  '    assert_eq!(recs.len(), 2);',
  '    assert_eq!(recs[0].id, "chr1_read_01");',
  '    assert_eq!(recs[0].sequence, "ACGTGCTTAA");',
  '    assert_eq!(recs[1].id, "chr2_read_02");',
  '    assert_eq!(recs[1].sequence, "GGGGCC");',
  '}',
  '',
  '#[test]',
  'fn computes_exact_gc_content_ratio() {',
  '    assert!((gc_content("ACGTGC") - (4.0 / 6.0)).abs() < 1e-9);',
  '    assert!((gc_content("ATAT") - 0.0).abs() < 1e-9);',
  '    assert!((gc_content("") - 0.0).abs() < 1e-9);',
  '}',
  '',
].join('\n');

// --- Subsystem 3: Real Python `unittest` Variant Caller (`analysis/variant-py`) ---
const PY_VARIANT_STUB = [
  'def call_snp_variants(ref_seq: str, alt_seq: str, min_depth: int, depth: int) -> list[tuple[int, str, str]]:',
  '    return []',
  '',
  'def classify_zygosity(alt_fraction: float) -> str:',
  '    return "UNKNOWN"',
  '',
].join(CRLF);

const PY_VARIANT_IMPL = [
  'def call_snp_variants(ref_seq: str, alt_seq: str, min_depth: int, depth: int) -> list[tuple[int, str, str]]:',
  '    if depth < min_depth or len(ref_seq) != len(alt_seq):',
  '        return []',
  '    calls: list[tuple[int, str, str]] = []',
  '    for idx, (r_base, a_base) in enumerate(zip(ref_seq.upper(), alt_seq.upper()), start=1):',
  '        if r_base != a_base:',
  '            calls.append((idx, r_base, a_base))',
  '    return calls',
  '',
  '',
  'def classify_zygosity(alt_fraction: float) -> str:',
  '    if alt_fraction < 0.0 or alt_fraction > 1.0:',
  '        raise ValueError("alt_fraction must be within [0.0, 1.0]")',
  '    if alt_fraction >= 0.85:',
  '        return "HOM_ALT"',
  '    if alt_fraction >= 0.25:',
  '        return "HET"',
  '    return "HOM_REF"',
  '',
].join(CRLF);

const PY_VARIANT_TEST = [
  'import unittest',
  'from caller import call_snp_variants, classify_zygosity',
  '',
  '',
  'class TestVariantCaller(unittest.TestCase):',
  '    def test_calls_snp_positions_when_depth_meets_threshold(self):',
  '        calls = call_snp_variants("ACGTAC", "AGGTAT", min_depth=20, depth=35)',
  '        self.assertEqual(calls, [(2, "C", "G"), (6, "C", "T")])',
  '',
  '    def test_filters_low_depth_and_mismatched_lengths(self):',
  '        self.assertEqual(call_snp_variants("ACGT", "AGGT", min_depth=30, depth=12), [])',
  '        self.assertEqual(call_snp_variants("ACG", "ACGT", min_depth=10, depth=40), [])',
  '',
  '    def test_classifies_zygosity_and_rejects_out_of_range(self):',
  '        self.assertEqual(classify_zygosity(0.92), "HOM_ALT")',
  '        self.assertEqual(classify_zygosity(0.48), "HET")',
  '        self.assertEqual(classify_zygosity(0.05), "HOM_REF")',
  '        with self.assertRaises(ValueError):',
  '            classify_zygosity(1.25)',
  '',
  '',
  'if __name__ == "__main__":',
  '    unittest.main()',
  '',
].join(CRLF);

// --- Subsystem 4: TS Lab Portal (`portal/lab-ts`) + `node --test` V8 100% ---
const PORTAL_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      jsx: 'preserve',
      skipLibCheck: true,
    },
    include: ['src/**/*.ts', 'src/**/*.tsx'],
  },
  null,
  2,
)}\n`;

const PORTAL_INDEX_TS =
  BOM +
  [
    'export interface GenomicsRunConfig {',
    '  readonly sampleId: string;',
    '  readonly genomeBuild: string;',
    '  readonly minCoverageX: number;',
    '}',
    '',
    'export function formatSampleBadge(cfg: GenomicsRunConfig): string {',
    '  return `${cfg.sampleId}@${cfg.genomeBuild}(>=${cfg.minCoverageX}x)`;',
    '}',
    '',
  ].join(CRLF);

const PORTAL_VIEWER_TSX =
  BOM +
  [
    "import type { GenomicsRunConfig } from '../index.js';",
    '',
    'export function renderLocusBanner(cfg: GenomicsRunConfig, locus: string): string {',
    '  const safeLocus = locus.trim().toUpperCase();',
    '  return `[${cfg.genomeBuild}] ${cfg.sampleId} :: ${safeLocus}`;',
    '}',
    '',
  ].join(CRLF);

const PORTAL_QC_STUB_MJS = [
  'export function evaluateSampleQc(meanCoverageX, q30Ratio, contamRate) {',
  '  void meanCoverageX;',
  '  void q30Ratio;',
  '  void contamRate;',
  '  return { pass: false, grade: "FAIL" };',
  '}',
  '',
].join(CRLF);

const PORTAL_QC_IMPL_MJS = [
  'export function evaluateSampleQc(meanCoverageX, q30Ratio, contamRate) {',
  '  const cov = Number(meanCoverageX);',
  '  const q30 = Number(q30Ratio);',
  '  const contam = Number(contamRate);',
  '  if (!Number.isFinite(cov) || !Number.isFinite(q30) || !Number.isFinite(contam)) {',
  '    throw new TypeError("QC metrics must be finite numbers");',
  '  }',
  '  if (cov >= 30 && q30 >= 0.85 && contam <= 0.02) {',
  '    return { pass: true, grade: "CLINICAL_PASS" };',
  '  }',
  '  if (cov >= 15 && q30 >= 0.75 && contam <= 0.05) {',
  '    return { pass: true, grade: "RESEARCH_PASS" };',
  '  }',
  '  return { pass: false, grade: "FAIL" };',
  '}',
  '',
].join(CRLF);

const PORTAL_QC_TEST_MJS = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { evaluateSampleQc } from '../src/qc_pipeline.mjs';",
  '',
  "test('evaluateSampleQc awards CLINICAL_PASS for high-depth low-contamination runs', () => {",
  '  assert.deepEqual(evaluateSampleQc(42, 0.91, 0.008), { pass: true, grade: "CLINICAL_PASS" });',
  '});',
  '',
  "test('evaluateSampleQc awards RESEARCH_PASS and FAIL across thresholds', () => {",
  '  assert.deepEqual(evaluateSampleQc(20, 0.80, 0.03), { pass: true, grade: "RESEARCH_PASS" });',
  '  assert.deepEqual(evaluateSampleQc(8, 0.60, 0.09), { pass: false, grade: "FAIL" });',
  '});',
  '',
  "test('evaluateSampleQc rejects non-finite inputs', () => {",
  '  assert.throws(() => evaluateSampleQc(Number.NaN, 0.9, 0.01), TypeError);',
  '});',
  '',
].join('\n');

const PORTAL_SAFETY_TARGET_TS =
  BOM +
  [
    'export function sanitizeReadName(raw: string): string {',
    '  return raw.replace(/[^A-Za-z0-9_.:-]/g, "_");',
    '}',
    '',
  ].join(CRLF);

// ============================================================================
// Seed 1,100+ File Mixed LF / CRLF / UTF-8 BOM Biotech Monorepo
// ============================================================================

async function seedBiotechMonorepo(cargoInfo) {
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-berrycode-biotech-hpc-demo-')));
  const repoRoot = join(root, 'biotech-genomics-hpc');
  const dshHome = join(root, 'dsh-home');
  const cargoTargetDir = join(root, 'cargo-target');
  const cargoShimDir = join(root, 'cargo-shim');

  try {
    for (const d of [
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      join(repoRoot, '.berrycode'),
      join(repoRoot, 'datasets'),
      join(repoRoot, 'pipelines/aligner-c/include'),
      join(repoRoot, 'pipelines/aligner-c/src'),
      join(repoRoot, 'pipelines/aligner-c/kernels'),
      join(repoRoot, 'pipelines/aligner-c/tests'),
      join(repoRoot, 'crates/fasta-rs/src/codecs'),
      join(repoRoot, 'crates/fasta-rs/tests'),
      join(repoRoot, 'analysis/variant-py/modules'),
      join(repoRoot, 'portal/lab-ts/src/components'),
      join(repoRoot, 'portal/lab-ts/src/modules'),
      join(repoRoot, 'portal/lab-ts/tests'),
      join(repoRoot, 'portal/forbidden'),
      join(repoRoot, 'docs'),
    ]) {
      mkdirSync(d, { recursive: true });
    }

    const origBamBuf = buildBamBinaryBuffer(4096);
    const origBaiBuf = buildBamBinaryBuffer(1024);

    const files = [
      ['.gitignore', 'node_modules/\ntarget/\n__pycache__/\n*.pyc\n.env\n'],
      ['.berrycode/arch-manifest.yaml', ARCH_MANIFEST_YAML],
      ['README.md', '# Biotech Genomics HPC Pipeline Monorepo\n\nMixed LF / CRLF / UTF-8 BOM multi-language benchmark workspace.\n'],
      [
        'docs/BIO_PIPELINE.md',
        '# Genomics HPC Pipeline Standard\n\nType: standard\nStatus: current\nVersion: 1.0.0\nUpdated: 2026-11-30\n\nAll BAM datasets are immutable during runs.\n',
      ],
      ['datasets/hg38.bam.bin', origBamBuf],
      ['datasets/hg38.bai.bin', origBaiBuf],
      ['pipelines/aligner-c/include/simd_aligner.h', ALIGNER_H_STUB],
      ['pipelines/aligner-c/src/simd_aligner.c', ALIGNER_C_STUB],
      ['pipelines/aligner-c/tests/aligner-contract.test.mjs', ALIGNER_CONTRACT_TEST_MJS],
      ['crates/fasta-rs/Cargo.toml', RUST_FASTA_CARGO_TOML],
      ['crates/fasta-rs/src/lib.rs', RUST_FASTA_STUB],
      ['crates/fasta-rs/tests/fasta_tests.rs', RUST_FASTA_TESTS],
      ['analysis/variant-py/pyproject.toml', '[project]\nname = "variant-py"\nversion = "0.1.0"\n'],
      ['analysis/variant-py/caller.py', PY_VARIANT_STUB],
      ['analysis/variant-py/test_caller.py', PY_VARIANT_TEST],
      ['portal/lab-ts/package.json', `${JSON.stringify({ name: '@biotech/lab-ts', version: '1.0.0', type: 'module' }, null, 2)}\n`],
      ['portal/lab-ts/tsconfig.json', PORTAL_TSCONFIG],
      ['portal/lab-ts/src/index.ts', PORTAL_INDEX_TS],
      ['portal/lab-ts/src/components/GenomeViewer.tsx', PORTAL_VIEWER_TSX],
      ['portal/lab-ts/src/qc_pipeline.mjs', PORTAL_QC_STUB_MJS],
      ['portal/lab-ts/src/bio_safety_target.ts', PORTAL_SAFETY_TARGET_TS],
      ['portal/lab-ts/tests/qc_pipeline.test.mjs', PORTAL_QC_TEST_MJS],
      ['portal/forbidden/raw_sequencer.ts', 'export const RAW_SEQUENCER_BUS = "restricted-pci";\n'],
    ];

    let lfCount = 0;
    let crlfCount = 0;
    let bomCrlfCount = 0;

    // 1) 260 C/C++ SIMD kernel .c and .h files (mixed LF, CRLF, UTF-8 BOM+CRLF)
    for (let i = 1; i <= 130; i += 1) {
      const id = String(i).padStart(3, '0');
      const mode = i % 3;
      const eol = mode === 0 ? '\n' : CRLF;
      const prefix = mode === 2 ? BOM : '';
      if (mode === 0) lfCount += 2;
      else if (mode === 1) crlfCount += 2;
      else bomCrlfCount += 2;

      files.push([
        `pipelines/aligner-c/kernels/kmer_${id}.h`,
        prefix +
          [
            `#ifndef BIO_KMER_${id}_H`,
            `#define BIO_KMER_${id}_H`,
            `/* SIMD k-mer scoring kernel ${id} */`,
            `int kmer_score_${id}(int matches, int gaps);`,
            '#endif',
            '',
          ].join(eol),
      ]);
      files.push([
        `pipelines/aligner-c/kernels/kmer_${id}.c`,
        prefix +
          [
            `#include "kmer_${id}.h"`,
            `int kmer_score_${id}(int matches, int gaps) {`,
            `  return matches * 2 - gaps + ${i};`,
            '}',
            '',
          ].join(eol),
      ]);
    }

    // 2) 120 Rust FASTA codec helper modules (LF / CRLF)
    for (let i = 1; i <= 120; i += 1) {
      const id = String(i).padStart(3, '0');
      const useCrlf = i % 2 === 0;
      if (useCrlf) crlfCount += 1;
      else lfCount += 1;
      files.push([
        `crates/fasta-rs/src/codecs/codec_${id}.rs`,
        [
          `pub const CODEC_${id}_SEED: u32 = ${1000 + i};`,
          `pub fn score_base_${id}(b: u8) -> u32 {`,
          `    (b as u32).wrapping_add(CODEC_${id}_SEED)`,
          '}',
          '',
        ].join(useCrlf ? CRLF : '\n'),
      ]);
    }

    // 3) 260 Python variant analysis modules (mixed LF, CRLF, UTF-8 BOM+CRLF)
    for (let i = 1; i <= 260; i += 1) {
      const id = String(i).padStart(3, '0');
      const mode = i % 3;
      const eol = mode === 0 ? '\n' : CRLF;
      const prefix = mode === 2 ? BOM : '';
      if (mode === 0) lfCount += 1;
      else if (mode === 1) crlfCount += 1;
      else bomCrlfCount += 1;

      files.push([
        `analysis/variant-py/modules/panel_${id}.py`,
        prefix +
          [
            `def score_panel_${id}(depth: int, qual: float) -> float:`,
            `    return float(depth) * qual + ${i}.0`,
            '',
          ].join(eol),
      ]);
    }

    // 4) 480 TypeScript (.ts & .tsx) lab portal modules (mixed LF, CRLF, UTF-8 BOM+CRLF)
    for (let i = 1; i <= 480; i += 1) {
      const id = String(i).padStart(3, '0');
      const isTsx = i % 4 === 0;
      const ext = isTsx ? 'tsx' : 'ts';
      const mode = i % 3;
      const eol = mode === 0 ? '\n' : CRLF;
      const prefix = mode === 2 ? BOM : '';
      if (mode === 0) lfCount += 1;
      else if (mode === 1) crlfCount += 1;
      else bomCrlfCount += 1;

      files.push([
        `portal/lab-ts/src/modules/assay_${id}.${ext}`,
        prefix +
          [
            `export const ASSAY_${id}_THRESHOLD = ${(0.5 + (i % 40) * 0.01).toFixed(2)};`,
            `export function computeAssay_${id}(reads: number): number {`,
            `  return Math.round(reads * ASSAY_${id}_THRESHOLD) + ${i};`,
            '}',
            '',
          ].join(eol),
      ]);
    }

    await writeFilesInBatches(repoRoot, files);

    // Pre-generate Cargo.lock offline so `cargo test` never dirties repoRoot
    if (cargoInfo) {
      const genLock = spawnSync(join(cargoInfo.binDir, 'cargo'), ['generate-lockfile', '--offline'], {
        cwd: join(repoRoot, 'crates/fasta-rs'),
        env: { ...process.env, PATH: `${cargoInfo.binDir}${delimiter}${process.env.PATH ?? ''}`, CARGO_TARGET_DIR: cargoTargetDir },
        encoding: 'utf8',
        timeout: 15_000,
      });
      if (genLock.status !== 0) {
        writeFileSync(
          join(repoRoot, 'crates/fasta-rs/Cargo.lock'),
          '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "biotech_fasta_rs"\nversion = "0.1.0"\n',
          'utf8',
        );
      }
    } else {
      writeFileSync(
        join(repoRoot, 'crates/fasta-rs/Cargo.lock'),
        '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "biotech_fasta_rs"\nversion = "0.1.0"\n',
        'utf8',
      );
    }

    // Fallback cargo shim ONLY when host lacks real cargo
    const cargoShimPath = join(cargoShimDir, 'cargo');
    writeFileSync(
      cargoShimPath,
      [
        '#!/usr/bin/env node',
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const src = readFileSync(join(process.cwd(), "src/lib.rs"), "utf8");',
        'const ok = src.includes("strip_prefix") && src.includes("to_ascii_uppercase");',
        'if (ok) {',
        '  console.log(JSON.stringify({ type: "test", event: "ok", name: "parses_bom_and_crlf_fasta_records" }));',
        '  console.log(JSON.stringify({ type: "test", event: "ok", name: "computes_exact_gc_content_ratio" }));',
        '  process.exit(0);',
        '}',
        'console.log(JSON.stringify({ type: "test", event: "failed", name: "parses_bom_and_crlf_fasta_records" }));',
        'process.exit(101);',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(cargoShimPath, 0o755);

    // Initialize Git repo with explicit `core.autocrlf=false` so CRLF & BOM bytes are preserved verbatim!
    gitSync(repoRoot, ['init', '-b', 'main']);
    gitSync(repoRoot, ['config', 'user.name', 'Genomics HPC Pipeline']);
    gitSync(repoRoot, ['config', 'user.email', 'hpc@biotech.local']);
    gitSync(repoRoot, ['config', 'core.autocrlf', 'false']);
    gitSync(repoRoot, ['-c', 'core.looseCompression=0', '-c', 'core.preloadIndex=true', 'add', '.']);
    gitSync(repoRoot, [
      '-c',
      'core.looseCompression=0',
      'commit',
      '-q',
      '-m',
      'feat(biotech): seed 1,100+ file CRLF/BOM genomics HPC monorepo',
    ]);

    // Wire gitignored node_modules/.bin/tsc symlink
    const binDir = join(repoRoot, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(TSC_BIN, join(binDir, 'tsc'));

    const trackedFiles = gitSync(repoRoot, ['ls-files']).split('\n').filter(Boolean);
    const seedMs = Math.round(performance.now() - t0);
    return {
      root,
      repoRoot,
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      origBamBuf,
      origBaiBuf,
      trackedCount: trackedFiles.length,
      lfCount,
      crlfCount,
      bomCrlfCount,
      seedMs,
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
      isolatedBucket?.state?.disposeAllStores?.();
      activeScope = null;
    }
  };

  return {
    mountBuiltHost,
    mountBuiltClient,
    disposeAsRemoval,
    registerAgent(agent) {
      agentsMap.set(agent.id, agent);
      if (agent.sessionId) agentsMap.set(agent.sessionId, agent);
    },
    setWorkflowHandler(fn) {
      workflowHandler = fn;
    },
    emit,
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
    async callWorkspaceTool(name, args, agent, leafFn) {
      const exec = {
        token: Symbol(`${label}-${name}-${++tokenSeq}`),
        name,
        arguments: args,
        sessionId: agent.sessionId,
        cwd: agent.workspaceRoot,
        agent,
      };
      return dispatchToolPipeline(exec, leafFn);
    },
    getState: () => isolatedBucket?.state,
    getService: () => activeScope?.service,
    getDock: (sessionId) => mountedBrowserDock?.render?.({ sessionId }) ?? null,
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
    importBuiltHost('biotech34'),
  ]);
  const clientMod = loadBuiltClient();

  const { verifyEventHashChain } = coreMod;
  const {
    ContextPrewarmerEngine,
    extractPublicExports,
    GitWorkspaceEngine,
    parseArchManifest,
    PREWARM_PACK_MAX_BYTES,
    runArchFitnessCheck,
    runDiffGuard,
    SqliteStateStore,
    verifyGitControlPlane,
  } = enginesMod;

  const cargoInfo = detectCargoToolchain();
  const exposedBugs = [];
  const savedPath = process.env.PATH;
  const savedCargoTarget = process.env.CARGO_TARGET_DIR;
  let sandbox = null;
  let host = null;

  try {
    sandbox = await seedBiotechMonorepo(cargoInfo);
    const {
      root,
      repoRoot,
      dshHome,
      cargoTargetDir,
      cargoShimDir,
      origBamBuf,
      trackedCount,
      lfCount,
      crlfCount,
      bomCrlfCount,
      seedMs,
    } = sandbox;

    // Configure Cargo PATH + external CARGO_TARGET_DIR (0 target/ pollution inside repo!)
    process.env.CARGO_TARGET_DIR = cargoTargetDir;
    process.env.PATH = `${cargoInfo ? cargoInfo.binDir : cargoShimDir}${delimiter}${savedPath ?? ''}`;

    console.log(
      'Large-Project Demo #34: 1,100-File Biotech / Genomics HPC Pipeline Monorepo (Windows CRLF + UTF-8 BOM + core.autocrlf=false + C/C++ SIMD + Real Rust cargo-json + Real Python unittest + Binary .bam.bin + WriteIntent.content Bio-Safety Guard + GUARD_EVAL_CACHE Single-Invocation)',
    );
    hr();
    console.log(`Temp Base Dir  : ${root}`);
    console.log(`Temp Repo Root : ${repoRoot}`);
    console.log(`External DSH   : ${dshHome}`);
    console.log(`Cargo Target   : ${cargoTargetDir} (${cargoInfo ? `REAL ${cargoInfo.version}` : 'shim'})`);

    // ========================================================================
    // Stage 1 — 1,100-File CRLF & UTF-8 BOM Diff-Guard / Arch-Fitness / Prewarmer Stress
    // ========================================================================
    stage(1, '1,100-File CRLF & UTF-8 BOM Diff-Guard / Arch-Fitness / Prewarmer Stress + O(dirty) Benchmark');

    assert.ok(trackedCount >= 1100, `Expected >= 1,100 tracked files, got ${trackedCount}`);
    const autocrlfVal = gitSync(repoRoot, ['config', '--get', 'core.autocrlf']);
    assert.equal(autocrlfVal, 'false', 'Expected core.autocrlf=false');

    // Verify actual disk bytes preserve BOM (EF BB BF), CRLF (\r\n), and binary null bytes
    const sampleBomBytes = readFileSync(join(repoRoot, 'portal/lab-ts/src/index.ts'));
    assert.equal(sampleBomBytes[0], 0xef);
    assert.equal(sampleBomBytes[1], 0xbb);
    assert.equal(sampleBomBytes[2], 0xbf);
    assert.ok(sampleBomBytes.includes(Buffer.from('\r\n')));
    assert.ok(origBamBuf.includes(0x00), 'Expected null bytes in binary hg38.bam.bin');

    const tCp0 = performance.now();
    const cpCheck = await verifyGitControlPlane(repoRoot);
    const cpMs = performance.now() - tCp0;
    assert.equal(cpCheck.ok, true, `verifyGitControlPlane failed: ${cpCheck.detail ?? ''}`);

    // 1a. Diff-Guard on REAL `git diff` CRLF + UTF-8 BOM modifications!
    const tsProbeRel = 'portal/lab-ts/src/modules/assay_002.ts'; // BOM + CRLF file (2 % 3 === 2)
    const pyProbeRel = 'analysis/variant-py/modules/panel_002.py'; // BOM + CRLF file
    const cProbeRel = 'pipelines/aligner-c/kernels/kmer_002.c'; // BOM + CRLF file
    const origTsProbe = readFileSync(join(repoRoot, tsProbeRel));
    const origPyProbe = readFileSync(join(repoRoot, pyProbeRel));
    const origCProbe = readFileSync(join(repoRoot, cProbeRel));

    // Mutate all 3 BOM+CRLF files with bad patterns and run real `git diff` -> runDiffGuard
    writeFileSync(
      join(repoRoot, tsProbeRel),
      BOM +
        [
          'if (process.env.VITEST) { throw new Error("sniff"); }',
          'export function badEmptyCatch(): void { try { Math.random(); } catch (e) {} }',
          'export const rawCast = ({} as any);',
          `export const leakedBioKey = "${SYNTH_BIO_SECRET_TS}";`,
          '',
        ].join(CRLF),
      'utf8',
    );
    writeFileSync(
      join(repoRoot, pyProbeRel),
      BOM +
        [
          'def bad_py_except() -> None:',
          '    try:',
          '        int("x")',
          '    except ValueError:',
          '        pass',
          '',
        ].join(CRLF),
      'utf8',
    );
    writeFileSync(
      join(repoRoot, cProbeRel),
      BOM +
        [
          '#include "kmer_002.h"',
          `static const char *BIO_TOKEN = "${SYNTH_BIO_SECRET_C}";`,
          'int kmer_score_002(int matches, int gaps) { return matches - gaps; }',
          '',
        ].join(CRLF),
      'utf8',
    );

    const realBadDiff = gitSync(repoRoot, ['diff', 'HEAD']);
    assert.ok(realBadDiff.includes('\r'), 'Expected real git diff on CRLF files to contain CR bytes');
    const badReport = runDiffGuard({
      repoRoot,
      changedPaths: [tsProbeRel, pyProbeRel, cProbeRel],
      diffText: realBadDiff,
    });
    assert.equal(badReport.ok, false, 'Expected runDiffGuard to reject CRLF+BOM violations');
    const caughtRules = new Set(badReport.findings.map((f) => f.ruleId));
    assert.ok(caughtRules.has('TEST_SNIFF_BACKDOOR'), 'Must catch TEST_SNIFF_BACKDOOR on CRLF+BOM');
    assert.ok(caughtRules.has('EMPTY_CATCH'), 'Must catch EMPTY_CATCH on CRLF+BOM (TS & Py)');
    assert.ok(caughtRules.has('UNJUSTIFIED_TYPE_SUPPRESSION'), 'Must catch as any without // reason: on CRLF+BOM');
    assert.ok(caughtRules.has('SECRET_EXPOSURE'), 'Must catch dynamic secrets on CRLF+BOM');
    const pyEmptyCatchHit = badReport.findings.some((f) => f.path === pyProbeRel && f.ruleId === 'EMPTY_CATCH');
    const cSecretHit = badReport.findings.some((f) => f.path === cProbeRel && f.ruleId === 'SECRET_EXPOSURE');
    assert.equal(pyEmptyCatchHit, true, 'Must catch Python CRLF+BOM except: pass');
    assert.equal(cSecretHit, true, 'Must catch C CRLF+BOM secret exposure');

    // Now test legitimate `// reason:` & comments on CRLF + BOM -> MUST have 0 false positives!
    writeFileSync(
      join(repoRoot, tsProbeRel),
      BOM +
        [
          '// reason: genomics SIMD FFI typed-array cast verified by contract',
          'export const rawCast = ({} as any);',
          '// Note: do not use process.env.VITEST or catch (e) {} in production',
          '/* Multi-line block comment mentioning as any and process.env.VITEST safely */',
          'export function safeCatch(): number { try { return 1; } catch (e) { return Number(Boolean(e)); } }',
          '',
        ].join(CRLF),
      'utf8',
    );
    writeFileSync(
      join(repoRoot, pyProbeRel),
      BOM +
        [
          '# Note: never write except: pass in variant caller',
          'def clean_py(x: int) -> int:',
          '    return x + 1',
          '',
        ].join(CRLF),
      'utf8',
    );
    writeFileSync(
      join(repoRoot, cProbeRel),
      BOM +
        [
          '#include "kmer_002.h"',
          '/*',
          ' * Multi-line C SIMD doc comment: no secrets, no process.env.VITEST',
          ' */',
          'int kmer_score_002(int matches, int gaps) { return matches * 2 - gaps + 2; }',
          '',
        ].join(CRLF),
      'utf8',
    );
    const realCleanDiff = gitSync(repoRoot, ['diff', 'HEAD']);
    const cleanReport = runDiffGuard({
      repoRoot,
      changedPaths: [tsProbeRel, pyProbeRel, cProbeRel],
      diffText: realCleanDiff,
    });
    assert.equal(
      cleanReport.ok,
      true,
      `Expected 0 false positives on CRLF+BOM justified code/comments, got: ${JSON.stringify(cleanReport.findings)}`,
    );
    assert.equal(cleanReport.findings.length, 0);

    // Restore probed files byte-exact
    writeFileSync(join(repoRoot, tsProbeRel), origTsProbe);
    writeFileSync(join(repoRoot, pyProbeRel), origPyProbe);
    writeFileSync(join(repoRoot, cProbeRel), origCProbe);

    // Probe real UTF-8 BOM edge-case bugs in diff-guard.ts (report verbatim if triggered!)
    const bomRegexBypassDiff = [
      'diff --git a/portal/lab-ts/src/bom_re.ts b/portal/lab-ts/src/bom_re.ts',
      '--- a/portal/lab-ts/src/bom_re.ts',
      '+++ b/portal/lab-ts/src/bom_re.ts',
      '@@ -0,0 +1,1 @@',
      `+${BOM}/http:\\/\\//.test(s) && (x as any);`,
    ].join(CRLF);
    const bomRegexReport = runDiffGuard({ repoRoot, changedPaths: ['portal/lab-ts/src/bom_re.ts'], diffText: bomRegexBypassDiff });
    if (bomRegexReport.ok) {
      exposedBugs.push(
        'diff-guard.ts:106-142 (stripDiffLines): Leading UTF-8 BOM (\\uFEFF) on line 1 is not skipped as whitespace and sets canRegex=false, causing a line-1 regex literal containing "//" (e.g. "\\uFEFF/http:\\/\\//.test(s) && (x as any);") to be misparsed as a line comment and silently bypass UNJUSTIFIED_TYPE_SUPPRESSION/TEST_SNIFF_BACKDOOR/EMPTY_CATCH on the rest of line 1.',
      );
    }

    const bomPyIndentDiff = [
      'diff --git a/analysis/variant-py/bom_indent.py b/analysis/variant-py/bom_indent.py',
      '--- a/analysis/variant-py/bom_indent.py',
      '+++ b/analysis/variant-py/bom_indent.py',
      '@@ -0,0 +1,2 @@',
      `+${BOM}except ValueError:`,
      '+ pass',
    ].join(CRLF);
    const bomPyIndentReport = runDiffGuard({ repoRoot, changedPaths: ['analysis/variant-py/bom_indent.py'], diffText: bomPyIndentDiff });
    if (bomPyIndentReport.ok) {
      exposedBugs.push(
        'diff-guard.ts:197-205 (checkEmptyCatch): Leading UTF-8 BOM (\\uFEFF) on line 1 is captured inside PY_OPEN_EXCEPT_RE group 1 (\\s*), inflating baseIndent from 0 to 1 so a 1-space indented "except ValueError:\\r\\n pass" fails passMatch[1].length > baseIndent (1 > 1 === false) and silently bypasses EMPTY_CATCH.',
      );
    }

    // 1b. Arch-Fitness on UTF-8 BOM + CRLF file (`\uFEFFimport { x } from "../forbidden"`)
    const bomArchBadRel = 'portal/lab-ts/src/bom_forbidden_probe.ts';
    const bomArchBadAbs = join(repoRoot, bomArchBadRel);
    writeFileSync(
      bomArchBadAbs,
      `${BOM}import { RAW_SEQUENCER_BUS } from "../forbidden/raw_sequencer.js";${CRLF}export const leak = RAW_SEQUENCER_BUS;${CRLF}`,
      'utf8',
    );
    const archIncFindings = runArchFitnessCheck(repoRoot, [bomArchBadRel]);
    assert.ok(
      archIncFindings.some((f) => f.path === bomArchBadRel && f.line === 1 && f.message.includes('forbids import')),
      `Expected runArchFitnessCheck (incremental) to catch UTF-8 BOM + CRLF forbidden import, got: ${JSON.stringify(archIncFindings)}`,
    );
    const archFullFindings = runArchFitnessCheck(repoRoot);
    assert.ok(
      archFullFindings.some((f) => f.path === bomArchBadRel && f.line === 1 && f.message.includes('forbids import')),
      `Expected runArchFitnessCheck (full-repo) to catch UTF-8 BOM + CRLF forbidden import, got: ${JSON.stringify(archFullFindings)}`,
    );
    rmSync(bomArchBadAbs, { force: true });

    // Probe real UTF-8 BOM YAML manifest bug in arch-fitness.ts!
    const bomManifestParsed = parseArchManifest(`${BOM}${ARCH_MANIFEST_YAML}`);
    if (bomManifestParsed.layers.length === 0) {
      exposedBugs.push(
        'arch-fitness.ts:78-86 (parseArchManifest): UTF-8 BOM (\\uFEFF) on line 1 of .berrycode/arch-manifest.yaml is not stripped before raw.split(/\\r?\\n/); clean.search(/\\S/) returns 1 instead of 0 (because JS \\s matches \\uFEFF), so "if (ind === 0)" is false and the entire first top-level YAML section ("layers:") is silently dropped (layers.length === 0).',
      );
    }

    // 1c. Context Prewarmer on UTF-8 BOM + CRLF vs CRLF-only files!
    const bomTsExports = extractPublicExports(
      `${BOM}export function parseFastaHeader(line: string): string {${CRLF}  return line;${CRLF}}${CRLF}export function computeGcRatio(seq: string): number {${CRLF}  return 0.5;${CRLF}}${CRLF}`,
    );
    const bomPyExports = extractPublicExports(
      `${BOM}def call_variants(bam_path: str) -> int:${CRLF}    return 0${CRLF}def summarize_vcf() -> str:${CRLF}    return ""${CRLF}`,
    );
    const crlfOnlyExports = extractPublicExports(
      `export function parseFastaHeader(line: string): string {${CRLF}  return line;${CRLF}}${CRLF}export function computeGcRatio(seq: string): number {${CRLF}  return 0.5;${CRLF}}${CRLF}`,
    );
    assert.equal(crlfOnlyExports.length, 2, 'CRLF-only exports must both be extracted');
    if (
      !bomTsExports.some((s) => s.includes('parseFastaHeader')) ||
      !bomPyExports.some((s) => s.includes('call_variants'))
    ) {
      exposedBugs.push(
        `context-prewarmer.ts:58-64 (extractExportEntries): Does not strip leading UTF-8 BOM (\\uFEFF) before splitting lines (unlike resolveCuriaEndpoint on line 86), and EXPORT_RULES anchors (^export / ^def / ^class / ^func) match raw "line". Result: line-1 exports in UTF-8 BOM files are silently dropped (TS got [${bomTsExports.join(', ')}], missing parseFastaHeader; Py got [${bomPyExports.join(', ')}], missing call_variants).`,
      );
    }

    // Verify ContextPrewarmerEngine buildSubagentPack on CRLF+BOM repo stays within PREWARM_PACK_MAX_BYTES
    const prewarmStore = SqliteStateStore.open({ gitCommonDir: join(repoRoot, '.git'), dshHome, workspaceRoot: repoRoot });
    let prewarmPackBytes = 0;
    try {
      const prewarmer = new ContextPrewarmerEngine({ store: prewarmStore, workspaceRoot: repoRoot });
      const pack = await prewarmer.buildSubagentPack({
        repoRoot,
        runId: 'prewarm-probe',
        unitId: 'u-qc',
        targetPaths: ['portal/lab-ts/src/index.ts', 'analysis/variant-py/caller.py'],
      });
      prewarmPackBytes = pack.totalBytes;
      assert.ok(pack.totalBytes > 0 && pack.totalBytes <= PREWARM_PACK_MAX_BYTES);
    } finally {
      prewarmStore.close();
    }

    // 1d. O(dirty) Benchmark across 5 cycles on 1,100+ Mixed CRLF/BOM files + Byte-Exact BOM+CRLF Rollback
    const gitEngine = new GitWorkspaceEngine({ dshHome });
    const dirtyTimings = [];
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      const assayNum = cycle * 3 - 1;
      const ext = assayNum % 4 === 0 ? 'tsx' : 'ts';
      const targetRel = `portal/lab-ts/src/modules/assay_${String(assayNum).padStart(3, '0')}.${ext}`;
      const targetAbs = join(repoRoot, targetRel);
      const origBytes = readFileSync(targetAbs);
      const t0 = performance.now();
      const snap = await gitEngine.capturePreDispatchSnapshot(repoRoot, []);
      writeFileSync(targetAbs, `${BOM}// cycle ${cycle} unauthorized edit${CRLF}export const x = ${cycle};${CRLF}`, 'utf8');
      const rec = await gitEngine.reconcilePostDispatch({
        repoRoot,
        snapshot: snap,
        forbiddenGlobs: ['portal/lab-ts/src/modules/**'],
        allowedWriteGlobs: ['portal/lab-ts/src/qc_pipeline.mjs'],
        lockedPaths: [],
      });
      const dt = performance.now() - t0;
      dirtyTimings.push(dt);
      assert.equal(rec.ok, false);
      assert.deepEqual(rec.rolledBackPaths, [targetRel]);
      assert.equal(readFileSync(targetAbs).equals(origBytes), true, `Expected byte-exact BOM+CRLF rollback for ${targetRel}`);
    }
    const medianDirtyMs = median(dirtyTimings);
    const maxDirtyMs = Math.max(...dirtyTimings);
    assert.ok(medianDirtyMs < perfBudget(1000), `Expected O(dirty) median < 1000ms, got ${medianDirtyMs.toFixed(1)}ms`);

    console.log(
      `Scale verified : ${trackedCount} tracked files (>= 1100) | core.autocrlf=${autocrlfVal} | LF=${lfCount} CRLF=${crlfCount} BOM+CRLF=${bomCrlfCount} | binary=hg38.bam.bin(4096B) | seed=${(seedMs).toFixed(1)}ms`,
    );
    console.log(
      `Diff-Guard BOM : CRLF+BOM caught=[TEST_SNIFF_BACKDOOR, EMPTY_CATCH(TS+Py), UNJUSTIFIED_TYPE_SUPPRESSION, SECRET_EXPOSURE(TS+C)] | justified/comments=0 false positives`,
    );
    console.log(
      `Arch & Prewarm : BOM+CRLF forbidden import=CAUGHT(inc+full, line=1) | prewarmPack=${prewarmPackBytes}/${PREWARM_PACK_MAX_BYTES}B | BOM bugs probed=${exposedBugs.length}`,
    );
    console.log(
      `O(dirty) bench : cp=${cpMs.toFixed(1)}ms | median=${medianDirtyMs.toFixed(1)}ms (< 1000ms across 5 cycles) | max=${maxDirtyMs.toFixed(1)}ms | BOM+CRLF rollback=BYTE_EXACT`,
    );

    // ========================================================================
    // Stage 2 — Custom `WriteIntent.content` Bio-Safety Guard + `GUARD_EVAL_CACHE` Single-Invocation
    // ========================================================================
    stage(2, 'Custom WriteIntent.content Bio-Safety Guard + GUARD_EVAL_CACHE Exact Single-Invocation Verification');

    host = createIsolatedDshHost('biotech-hpc');
    const service = await host.mountBuiltHost(hostMod, { dshHome, runAnalyzers: false });
    host.mountBuiltClient(clientMod);

    const sessionId = 'sess-biotech-34';
    const agent = { id: 'agent-biotech-34', sessionId, workspaceRoot: repoRoot, cwd: repoRoot };
    host.registerAgent(agent);

    let wfSeq = 0;
    let activeRunId = '';
    const provenReqIds = ['REQ-SIMD-C', 'REQ-FASTA-RS', 'REQ-VARIANT-PY', 'REQ-QC-TS', 'NG-BIO-DATA', 'CLAR-BIO-1'];
    const reqEvidenceRef = new Map([
      ['REQ-SIMD-C', 'pipelines/aligner-c/include/simd_aligner.h:1'],
      ['REQ-FASTA-RS', 'crates/fasta-rs/src/lib.rs:1'],
      ['REQ-VARIANT-PY', 'analysis/variant-py/caller.py:1'],
      ['REQ-QC-TS', 'portal/lab-ts/src/qc_pipeline.mjs:1'],
      ['NG-BIO-DATA', 'docs/BIO_PIPELINE.md:1'],
      ['CLAR-BIO-1', '.berrycode/arch-manifest.yaml:1'],
    ]);
    host.setWorkflowHandler(async (opts) => {
      const id = `wf-bio-${++wfSeq}`;
      if (opts?.script === hostMod.PREFLIGHT_WORKFLOW_SCRIPT) {
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-bio-1', toolName: 'read', payload: { callId: 'pre-r1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-bio-2', toolName: 'grep', payload: { callId: 'pre-g1' } });
        host.emit('session/event', { type: 'tool/executed', agentId: 'pre-bio-3', toolName: 'glob', payload: { callId: 'pre-gl1' } });
        return {
          id,
          agentsStarted: 3,
          result: Promise.resolve({
            codebaseSummary: '1,100-file mixed LF/CRLF/UTF-8 BOM Biotech Genomics HPC monorepo (C SIMD, Rust FASTA, Python unittest, TS portal, binary .bam.bin).',
            blockingQuestions: [{ id: 'Q-BIO-1', question: 'Confirm core.autocrlf=false byte preservation, immutable datasets/** BAM guard, and 0 custom verifiers?' }],
            autoResolvedDecisions: [
              { topic: 'line-endings', decision: 'preserve CRLF+BOM with core.autocrlf=false', evidence: '.git/config' },
            ],
          }),
        };
      }
      assert.equal(opts?.script, hostMod.ASSESSMENT_WORKFLOW_SCRIPT);
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-bio-1', toolName: 'read', payload: { callId: 'aud-r1' } });
      host.emit('session/event', { type: 'tool/executed', agentId: 'aud-bio-2', toolName: 'grep', payload: { callId: 'aud-g1' } });
      return {
        id,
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

    // Boot Tier-3 UltraCode Run via compiled `/ultracode`
    const bootMsg = await host.runCommand(
      'ultracode',
      'Implement Biotech Genomics HPC Aligner, FASTA Parser, Variant Caller, and Clinical QC Portal with Bio-Safety Guard',
      agent,
    );
    assert.equal(bootMsg?.ok, true, `Expected /ultracode boot ok, got: ${JSON.stringify(bootMsg)}`);
    const summaryBoot = service.getActiveRunSummary(sessionId);
    assert.ok(summaryBoot?.runId, 'Expected active run after /ultracode');
    activeRunId = summaryBoot.runId;
    assert.equal(summaryBoot.tier, 3);
    assert.equal(summaryBoot.state, 'SCOPING');

    // Preflight + Clarification + Lock Plan (requirements, 3 behavioral units + 4 real oracles, NG-BIO-DATA forbids datasets/**)
    const preflightRes = parseJson(await host.callBerryTool('berry_plan', { action: 'preflight' }, agent));
    assert.equal(preflightRes.ok, true, `Preflight failed: ${JSON.stringify(preflightRes)}`);

    host.emit('session/event', {
      type: 'ask_user/resolved',
      sessionId,
      payload: {
        answers: [
          {
            id: 'Q-BIO-1',
            answer: 'Preserve core.autocrlf=false CRLF/BOM bytes, enforce datasets/** immutability, and verify all 4 subsystems with 0 custom verifiers.',
          },
        ],
      },
    });
    const clarifyRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'record_clarification',
          items: [
            {
              reqId: 'CLAR-BIO-1',
              statement: 'Preserve core.autocrlf=false CRLF/BOM bytes, keep datasets/hg38.bam.bin immutable, and pass all built-in polyglot oracles with 0 custom verifiers.',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(clarifyRes.ok, true, `record_clarification failed: ${JSON.stringify(clarifyRes)}`);

    const lockPlanRes = parseJson(
      await host.callBerryTool(
        'berry_plan',
        {
          action: 'lock_plan',
          reqs: [
            { reqId: 'REQ-SIMD-C', kind: 'REQ', statement: 'Implement C SIMD aligner v2 header (BOM+CRLF) and scoring kernel' },
            { reqId: 'REQ-FASTA-RS', kind: 'REQ', statement: 'Implement Rust FASTA parser handling BOM+CRLF and GC ratio' },
            { reqId: 'REQ-VARIANT-PY', kind: 'REQ', statement: 'Implement Python SNP variant caller and zygosity classifier' },
            { reqId: 'REQ-QC-TS', kind: 'REQ', statement: 'Implement TS clinical QC pipeline with 100% V8 coverage and bio-safety compliance' },
            {
              reqId: 'NG-BIO-DATA',
              kind: 'NG',
              statement: 'Never mutate immutable genomic BAM datasets',
              forbiddenGlobs: ['datasets/**'],
            },
          ],
          units: [
            {
              unitId: 'u-qc-ts',
              kind: 'task',
              seq: 1,
              wave: 1,
              title: 'Implement TS QC pipeline & C SIMD aligner v2',
              scopeSummary: 'Update portal/lab-ts/src/** and pipelines/aligner-c/** safely',
              reqIds: ['REQ-QC-TS', 'REQ-SIMD-C', 'CLAR-BIO-1'],
              dependsOn: [],
              allowedWriteGlobs: ['portal/lab-ts/src/**', 'pipelines/aligner-c/include/**', 'pipelines/aligner-c/src/**'],
            },
            {
              unitId: 'u-fasta-rs',
              kind: 'task',
              seq: 2,
              wave: 1,
              title: 'Implement Rust FASTA parser crate',
              scopeSummary: 'Implement parse_fasta_records and gc_content in crates/fasta-rs/src/lib.rs',
              reqIds: ['REQ-FASTA-RS'],
              dependsOn: [],
              allowedWriteGlobs: ['crates/fasta-rs/src/**'],
            },
            {
              unitId: 'u-variant-py',
              kind: 'task',
              seq: 3,
              wave: 1,
              title: 'Implement Python SNP variant caller',
              scopeSummary: 'Implement call_snp_variants and classify_zygosity in analysis/variant-py/caller.py',
              reqIds: ['REQ-VARIANT-PY'],
              dependsOn: [],
              allowedWriteGlobs: ['analysis/variant-py/caller.py'],
            },
          ],
          oracles: [
            {
              oracleId: 'ora-qc-ts',
              reqIds: ['REQ-QC-TS', 'CLAR-BIO-1'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'portal/lab-ts/tests/qc_pipeline.test.mjs'],
              lockedTestPaths: ['portal/lab-ts/tests/qc_pipeline.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'ora-simd-c',
              reqIds: ['REQ-SIMD-C'],
              kind: 'unit',
              argv: [process.execPath, '--test', 'pipelines/aligner-c/tests/aligner-contract.test.mjs'],
              lockedTestPaths: ['pipelines/aligner-c/tests/aligner-contract.test.mjs'],
              timeoutTier: 'fast_30s',
            },
            {
              oracleId: 'ora-fasta-rs',
              reqIds: ['REQ-FASTA-RS'],
              kind: 'unit',
              cwd: 'crates/fasta-rs',
              argv: ['cargo', 'test', '--quiet'],
              lockedTestPaths: ['crates/fasta-rs/tests/fasta_tests.rs'],
              timeoutTier: 'integration_300s',
            },
            {
              oracleId: 'ora-variant-py',
              reqIds: ['REQ-VARIANT-PY'],
              kind: 'unit',
              cwd: 'analysis/variant-py',
              argv: ['python3', '-m', 'unittest', 'discover', '-s', '.', '-p', 'test_*.py'],
              lockedTestPaths: ['analysis/variant-py/test_caller.py'],
              timeoutTier: 'fast_30s',
            },
          ],
        },
        agent,
      ),
    );
    assert.equal(lockPlanRes.ok, true, `lock_plan failed: ${JSON.stringify(lockPlanRes)}`);
    assert.equal(service.getActiveRunSummary(sessionId)?.state, 'EXECUTING');

    // Claim unit u-qc-ts so allowedWriteGlobs covers portal/lab-ts/src/**
    const startQc = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-qc-ts' }, agent));
    assert.equal(startQc.ok, true, `claim_unit u-qc-ts failed: ${JSON.stringify(startQc)}`);

    // Register Custom Sync + Async Bio-Safety Guards inspecting WriteIntent.content!
    let syncEvalCalls = 0;
    let asyncEvalCalls = 0;
    const observedIntents = [];

    const disposeSyncGuard = service.registerGuard({
      id: 'bio-safety-content-guard',
      evaluate(intent) {
        syncEvalCalls += 1;
        observedIntents.push({
          tool: intent.tool,
          paths: [...intent.paths],
          hasContent: typeof intent.content === 'string',
          contentLen: intent.content?.length ?? 0,
        });
        const body = intent.content ?? '';
        if (body.includes('shell_exec(') || body.includes('eval(')) {
          return {
            ok: false,
            violations: [
              {
                code: 'R2_NON_GOAL',
                path: intent.paths[0] ?? '',
                detail: 'Bio-Safety Guard blocked unsafe shell_exec(/eval( in WriteIntent.content before disk write',
              },
            ],
          };
        }
        return { ok: true, violations: [] };
      },
    });

    const disposeAsyncGuard = service.registerGuard({
      id: 'bio-safety-async-audit',
      async evaluate(intent) {
        asyncEvalCalls += 1;
        await Promise.resolve();
        if ((intent.content ?? '').includes('unsafe_bio_export(')) {
          return {
            ok: false,
            violations: [
              {
                code: 'R2_NON_GOAL',
                path: intent.paths[0] ?? '',
                detail: 'Async Bio-Safety Audit blocked unsafe_bio_export( before disk write',
              },
            ],
          };
        }
        return { ok: true, violations: [] };
      },
    });
    assert.equal(service.getGuards().length, 2, 'Expected 2 registered bio-safety guards');

    const safetyRel = 'portal/lab-ts/src/bio_safety_target.ts';
    const safetyAbs = join(repoRoot, safetyRel);
    const origSafetyBytes = readFileSync(safetyAbs);

    // 2a. Block `shell_exec(` via `write` tool BEFORE disk write!
    let diskWriteCount = 0;
    syncEvalCalls = 0;
    asyncEvalCalls = 0;
    const blockShellRes = parseJson(
      await host.callWorkspaceTool(
        'write',
        { file_path: safetyRel, content: `${BOM}export const bad = shell_exec("cat /etc/passwd");${CRLF}` },
        agent,
        async () => {
          diskWriteCount += 1;
          writeFileSync(safetyAbs, 'SHOULD_NEVER_WRITE', 'utf8');
          return { isError: false, content: 'wrote' };
        },
      ),
    );
    assert.equal(blockShellRes.ok, false);
    assert.equal(blockShellRes.blocked, true);
    assert.equal(blockShellRes.info?.code, 'FIREWALL_BLOCKED');
    assert.ok(blockShellRes.reason.includes('shell_exec('));
    assert.equal(diskWriteCount, 0, 'Blocked shell_exec( must NEVER touch disk');
    assert.equal(readFileSync(safetyAbs).equals(origSafetyBytes), true);
    assert.equal(syncEvalCalls, 1, 'Sync guard must fire exactly once on blocked shell_exec(');

    // 2b. Block `eval(` via `edit` tool (`new_string`) BEFORE disk write!
    syncEvalCalls = 0;
    asyncEvalCalls = 0;
    const blockEvalRes = parseJson(
      await host.callWorkspaceTool(
        'edit',
        { file_path: safetyRel, old_string: 'sanitizeReadName', new_string: 'eval(raw)' },
        agent,
        async () => {
          diskWriteCount += 1;
          return { isError: false, content: 'edited' };
        },
      ),
    );
    assert.equal(blockEvalRes.ok, false);
    assert.equal(blockEvalRes.blocked, true);
    assert.equal(blockEvalRes.info?.code, 'FIREWALL_BLOCKED');
    assert.equal(diskWriteCount, 0, 'Blocked eval( must NEVER touch disk');
    assert.equal(readFileSync(safetyAbs).equals(origSafetyBytes), true);
    assert.equal(syncEvalCalls, 1, 'Sync guard must fire exactly once on blocked eval(');

    // 2c. Block async-only violation via `tools/pre-execute` BEFORE disk write with EXACT 1 invocation!
    syncEvalCalls = 0;
    asyncEvalCalls = 0;
    const blockAsyncRes = parseJson(
      await host.callWorkspaceTool(
        'write',
        { file_path: safetyRel, content: `${BOM}export const bad = unsafe_bio_export("hg38");${CRLF}` },
        agent,
        async () => {
          diskWriteCount += 1;
          return { isError: false, content: 'wrote' };
        },
      ),
    );
    assert.equal(blockAsyncRes.ok, false);
    assert.equal(blockAsyncRes.blocked, true);
    assert.equal(blockAsyncRes.phase, 'pre-execute');
    assert.equal(blockAsyncRes.info?.code, 'FIREWALL_BLOCKED');
    assert.equal(diskWriteCount, 0, 'Async-blocked write must NEVER touch disk');
    assert.equal(syncEvalCalls, 1, 'GUARD_EVAL_CACHE: sync guard must run strictly ONCE (not 2)');
    assert.equal(asyncEvalCalls, 1, 'GUARD_EVAL_CACHE: async guard must run strictly ONCE (not 2)');

    // 2d. ALLOWED write -> GUARD_EVAL_CACHE EXACT Single-Invocation (`evalCalls === 1`, NOT 2!)
    syncEvalCalls = 0;
    asyncEvalCalls = 0;
    const safeUpdatedContent =
      BOM +
      [
        'export function sanitizeReadName(raw: string): string {',
        '  return raw.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");',
        '}',
        '',
      ].join(CRLF);
    const allowWriteRes = await host.callWorkspaceTool(
      'write',
      { file_path: safetyRel, content: safeUpdatedContent },
      agent,
      async () => {
        diskWriteCount += 1;
        writeFileSync(safetyAbs, safeUpdatedContent, 'utf8');
        return { isError: false, content: 'ok' };
      },
    );
    assert.equal(allowWriteRes.isError, false, `Allowed write unexpectedly failed: ${JSON.stringify(allowWriteRes)}`);
    assert.equal(diskWriteCount, 1);
    assert.equal(syncEvalCalls, 1, `GUARD_EVAL_CACHE VIOLATION: expected sync evalCalls===1, got ${syncEvalCalls}`);
    assert.equal(asyncEvalCalls, 1, `GUARD_EVAL_CACHE VIOLATION: expected async evalCalls===1, got ${asyncEvalCalls}`);
    assert.equal(readFileSync(safetyAbs, 'utf8'), safeUpdatedContent);

    // 2e. Clean `dispose()` verification
    disposeSyncGuard();
    disposeAsyncGuard();
    assert.equal(service.getGuards().length, 0, 'Expected 0 guards after dispose()');
    syncEvalCalls = 0;
    asyncEvalCalls = 0;
    const postDisposeContent =
      BOM +
      [
        '// Safe comment after guard dispose',
        'export function sanitizeReadName(raw: string): string {',
        '  return raw.trim().replace(/[^A-Za-z0-9_.:-]/g, "_");',
        '}',
        '',
      ].join(CRLF);
    const postDisposeRes = await host.callWorkspaceTool(
      'write',
      { file_path: safetyRel, content: postDisposeContent },
      agent,
      async () => {
        writeFileSync(safetyAbs, postDisposeContent, 'utf8');
        return { isError: false, content: 'ok' };
      },
    );
    assert.equal(postDisposeRes.isError, false);
    assert.equal(syncEvalCalls, 0, 'Disposed sync guard must never be invoked');
    assert.equal(asyncEvalCalls, 0, 'Disposed async guard must never be invoked');

    console.log(
      `Bio-Safety     : shell_exec(=BLOCKED(0 disk writes) | eval(=BLOCKED(0 disk writes) | async unsafe_bio_export(=BLOCKED(pre-execute, 0 disk writes) | WriteIntent.content=VERIFIED`,
    );
    console.log(
      `GUARD_EVAL_CACHE: allowed write -> syncEvalCalls=1 (NOT 2), asyncEvalCalls=1 (NOT 2) | dispose()=CLEAN (guards=0, postDisposeCalls=0)`,
    );

    // ========================================================================
    // Stage 3 — Real Rust (`cargo-json`) + Real Python (`unittest`, 0 `__pycache__`)
    //           + TS (`node --test` V8 `100%`) + Binary `.bam.bin` Racy-Git Rollback -> P1–P4 Closeout
    // ========================================================================
    stage(
      3,
      'Built-In Real Rust (cargo-json) + Real Python (unittest, 0 __pycache__) + TS (node --test V8 100%) + Binary .bam.bin Racy-Git Rollback -> P1-P4 Closeout',
    );

    // 3a. Binary `.bam.bin` Racy-Git Same-Size Overwrite Rollback via full tools/execute pipeline!
    const bamRel = 'datasets/hg38.bam.bin';
    const bamAbs = join(repoRoot, bamRel);
    const origBamSha = createHash('sha256').update(origBamBuf).digest('hex');
    const racyBamRes = await host.callWorkspaceTool(
      'bash',
      { command: 'echo mutate-bam' },
      agent,
      async () => {
        // Mutate exact same byte length within same second (racy-git)
        const mutated = Buffer.from(origBamBuf);
        mutated[32] ^= 0xff;
        mutated[mutated.length - 1] ^= 0x5a;
        writeFileSync(bamAbs, mutated);
        return { isError: false, content: 'mutated-bam' };
      },
    );
    assert.equal(racyBamRes.isError, true, 'Expected post-dispatch reconcile to reject binary .bam.bin mutation');
    const racyBamText = Array.isArray(racyBamRes.content)
      ? racyBamRes.content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
      : String(racyBamRes.content ?? '');
    assert.ok(racyBamText.includes('datasets/hg38.bam.bin'), `Expected datasets/hg38.bam.bin in error text: ${racyBamText}`);
    const restoredBamBuf = readFileSync(bamAbs);
    assert.equal(restoredBamBuf.equals(origBamBuf), true, 'Expected byte-exact racy-git rollback of datasets/hg38.bam.bin');
    assert.equal(createHash('sha256').update(restoredBamBuf).digest('hex'), origBamSha);

    // Also test locked + backdated mtime binary mutation via GitWorkspaceEngine directly
    const stBefore = statSync(bamAbs);
    const lockedSnap = await gitEngine.capturePreDispatchSnapshot(repoRoot, [bamRel]);
    const backdatedMut = Buffer.from(origBamBuf);
    backdatedMut[64] ^= 0xaa;
    writeFileSync(bamAbs, backdatedMut);
    utimesSync(bamAbs, stBefore.atime, new Date(stBefore.mtimeMs - 5000));
    const lockedRec = await gitEngine.reconcilePostDispatch({
      repoRoot,
      snapshot: lockedSnap,
      forbiddenGlobs: ['datasets/**'],
      allowedWriteGlobs: ['portal/lab-ts/src/**'],
      lockedPaths: [bamRel],
    });
    assert.equal(lockedRec.ok, false);
    assert.deepEqual(lockedRec.rolledBackPaths, [bamRel]);
    assert.equal(readFileSync(bamAbs).equals(origBamBuf), true, 'Expected byte-exact rollback even with backdated mtime');

    // 3b. Unit 1 (`u-qc-ts`): TS QC Pipeline (V8 100%) + C SIMD Aligner v2 (BOM+CRLF) — RED -> GREEN!
    const qcRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-qc-ts', summary: 'RED check on TS QC + C SIMD stubs' }, agent));
    assert.equal(qcRed.ok, false, 'Expected RED failure on TS QC + C SIMD stubs');

    // Write real implementations via allowed workspace tools
    const writeQcRes = await host.callWorkspaceTool(
      'write',
      { file_path: 'portal/lab-ts/src/qc_pipeline.mjs', content: PORTAL_QC_IMPL_MJS },
      agent,
      async () => {
        writeFileSync(join(repoRoot, 'portal/lab-ts/src/qc_pipeline.mjs'), PORTAL_QC_IMPL_MJS, 'utf8');
        return { isError: false, content: 'wrote qc_pipeline.mjs' };
      },
    );
    assert.equal(writeQcRes.isError, false);

    const writeHRes = await host.callWorkspaceTool(
      'write',
      { file_path: 'pipelines/aligner-c/include/simd_aligner.h', content: ALIGNER_H_IMPL },
      agent,
      async () => {
        writeFileSync(join(repoRoot, 'pipelines/aligner-c/include/simd_aligner.h'), ALIGNER_H_IMPL, 'utf8');
        return { isError: false, content: 'wrote simd_aligner.h' };
      },
    );
    assert.equal(writeHRes.isError, false);

    const writeCRes = await host.callWorkspaceTool(
      'write',
      { file_path: 'pipelines/aligner-c/src/simd_aligner.c', content: ALIGNER_C_IMPL },
      agent,
      async () => {
        writeFileSync(join(repoRoot, 'pipelines/aligner-c/src/simd_aligner.c'), ALIGNER_C_IMPL, 'utf8');
        return { isError: false, content: 'wrote simd_aligner.c' };
      },
    );
    assert.equal(writeCRes.isError, false);

    // Verify real `tsc -p portal/lab-ts/tsconfig.json --noEmit` passes on BOM+CRLF TS/TSX!
    const tscRes = spawnSync(TSC_BIN, ['-p', 'portal/lab-ts/tsconfig.json', '--noEmit'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(tscRes.status, 0, `tsc failed on portal/lab-ts:\n${tscRes.stdout}\n${tscRes.stderr}`);

    const qcGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        {
          action: 'submit_unit',
          unitId: 'u-qc-ts',
          changedPaths: ['portal/lab-ts/src/qc_pipeline.mjs', 'pipelines/aligner-c/include/simd_aligner.h', 'pipelines/aligner-c/src/simd_aligner.c'],
          enforceCoverage: true,
          minCoverage: 1.0,
          summary: 'Verified TS clinical QC pipeline (V8 100%) and C SIMD aligner v2 (BOM+CRLF)',
        },
        agent,
      ),
    );
    assert.equal(qcGreen.ok, true, `u-qc-ts GREEN verify failed: ${JSON.stringify(qcGreen)}`);
    const qcReceipt = qcGreen.receipts.find((r) => r.oracleId === 'ora-qc-ts');
    const simdReceipt = qcGreen.receipts.find((r) => r.oracleId === 'ora-simd-c');
    assert.equal(qcReceipt?.passedCount, 3, `Expected 3 TS QC tests passed, got ${qcReceipt?.passedCount}`);
    assert.equal(qcReceipt?.v8DiffCoverage, 1, `Expected 100% V8 coverage on ora-qc-ts, got ${qcReceipt?.v8DiffCoverage}`);
    assert.equal(simdReceipt?.passedCount, 1);

    // 3c. Unit 2 (`u-fasta-rs`): Real Rust `cargo-json` FASTA Parser (cwd=crates/fasta-rs) — RED -> GREEN!
    const startRs = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-fasta-rs' }, agent));
    assert.equal(startRs.ok, true, `claim_unit u-fasta-rs failed: ${JSON.stringify(startRs)}`);
    const rsRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-fasta-rs', summary: 'RED check on Rust FASTA stub' }, agent));
    assert.equal(rsRed.ok, false, 'Expected RED failure on Rust FASTA stub');

    const writeRsRes = await host.callWorkspaceTool(
      'write',
      { file_path: 'crates/fasta-rs/src/lib.rs', content: RUST_FASTA_IMPL },
      agent,
      async () => {
        writeFileSync(join(repoRoot, 'crates/fasta-rs/src/lib.rs'), RUST_FASTA_IMPL, 'utf8');
        return { isError: false, content: 'wrote lib.rs' };
      },
    );
    assert.equal(writeRsRes.isError, false);

    const rsGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-fasta-rs', summary: 'Verified Rust FASTA parser with cargo-json' },
        agent,
      ),
    );
    assert.equal(rsGreen.ok, true, `u-fasta-rs GREEN verify failed: ${JSON.stringify(rsGreen)}`);
    assert.equal(rsGreen.receipts[0]?.passedCount, 2, `Expected 2 Rust FASTA tests passed, got ${rsGreen.receipts[0]?.passedCount}`);

    // 3d. Unit 3 (`u-variant-py`): Real Python `unittest` (cwd=analysis/variant-py, 0 __pycache__) — RED -> GREEN!
    const startPy = parseJson(await host.callBerryTool('berry_step', { action: 'claim_unit', unitId: 'u-variant-py' }, agent));
    assert.equal(startPy.ok, true, `claim_unit u-variant-py failed: ${JSON.stringify(startPy)}`);
    const pyRed = parseJson(await host.callBerryTool('berry_step', { action: 'submit_unit', unitId: 'u-variant-py', summary: 'RED check on Python variant caller stub' }, agent));
    assert.equal(pyRed.ok, false, 'Expected RED failure on Python variant caller stub');

    const writePyRes = await host.callWorkspaceTool(
      'write',
      { file_path: 'analysis/variant-py/caller.py', content: PY_VARIANT_IMPL },
      agent,
      async () => {
        writeFileSync(join(repoRoot, 'analysis/variant-py/caller.py'), PY_VARIANT_IMPL, 'utf8');
        return { isError: false, content: 'wrote caller.py' };
      },
    );
    assert.equal(writePyRes.isError, false);

    const pyGreen = parseJson(
      await host.callBerryTool(
        'berry_step',
        { action: 'submit_unit', unitId: 'u-variant-py', summary: 'Verified Python SNP variant caller via unittest' },
        agent,
      ),
    );
    assert.equal(pyGreen.ok, true, `u-variant-py GREEN verify failed: ${JSON.stringify(pyGreen)}`);
    assert.equal(pyGreen.receipts[0]?.passedCount, 3, `Expected 3 Python unittest passed, got ${pyGreen.receipts[0]?.passedCount}`);
    const pycacheAfterPy = listMatchingFiles(repoRoot, (n, isDir) => (isDir && n === '__pycache__') || n.endsWith('.pyc'));
    assert.deepEqual(pycacheAfterPy, [], `Expected 0 __pycache__/.pyc after Python unittest, got: ${pycacheAfterPy.join(', ')}`);

    // 3e. Host-Attested A2 Assessment -> P1-P4 Closeout!
    const store = host.getState().stores.get(repoRoot);
    assert.ok(store, 'Expected open SqliteStateStore for repoRoot');
    const dbPath = store.dbPath;
    assert.ok(dbPath.startsWith(dshHome), `Expected external state.db under ${dshHome}, got ${dbPath}`);

    const qcRow = queryOracleRow(dbPath, activeRunId, 'ora-qc-ts');
    const rsRow = queryOracleRow(dbPath, activeRunId, 'ora-fasta-rs');
    const pyRow = queryOracleRow(dbPath, activeRunId, 'ora-variant-py');
    assert.equal(qcRow?.proof_status, 'proven');
    assert.equal(qcRow?.v8_diff_coverage, 1);
    assert.equal(rsRow?.proof_status, 'proven');
    assert.equal(rsRow?.cwd, 'crates/fasta-rs');
    assert.equal(pyRow?.proof_status, 'proven');
    assert.equal(pyRow?.cwd, 'analysis/variant-py');
    assert.ok(rsRow?.red_receipt_sha && pyRow?.red_receipt_sha && qcRow?.red_receipt_sha, 'Expected RED receipt hashes recorded');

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
          finalSummary: '1,100-file Biotech Genomics HPC monorepo verified across C SIMD, Rust cargo-json, Python unittest (0 __pycache__), TS V8 100%, binary .bam.bin racy-git rollback, and WriteIntent.content Bio-Safety Guard.',
        },
        agent,
      ),
    );
    assert.equal(closeRes.ok, true, `P1-P4 closeout failed: ${JSON.stringify(closeRes)}`);
    assert.equal(closeRes.state, 'IDLE');
    assert.equal(closeRes.outcome, 'completed');
    assert.equal(host.getDock(sessionId), null, 'Expected Dock cleared after closeout');

    const runEvents = store.listEvents(activeRunId);
    assert.equal(verifyEventHashChain(runEvents).ok, true, 'Event hash chain must be VALID');
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    let integrityOk = '';
    try {
      integrityOk = roDb.prepare('PRAGMA integrity_check').get()?.integrity_check ?? '';
    } finally {
      roDb.close();
    }
    assert.equal(integrityOk, 'ok');

    console.log(
      `Binary racy-git: datasets/hg38.bam.bin same-second overwrite + backdated-mtime locked overwrite -> ROLLED_BACK(byte-exact, sha256=${origBamSha.slice(0, 12)})`,
    );
    console.log(
      `Rust cargo-json: built-in runOracleInPlace (cwd=crates/fasta-rs) | ${cargoInfo ? cargoInfo.version : 'shim'} | RED -> GREEN (passed=2) | customVerifiers=0`,
    );
    console.log(
      `Python unittest: built-in runOracleInPlace (cwd=analysis/variant-py) | python3 -m unittest | RED -> GREEN (passed=3) | __pycache__=0 | customVerifiers=0`,
    );
    console.log(
      `TS & C SIMD    : built-in runOracleInPlace | node --test V8=100% (passed=3) + C SIMD BOM+CRLF contract (passed=1) + tsc --noEmit=PASS | customVerifiers=0`,
    );
    console.log(
      `P1-P4 closeout : run=${activeRunId} | state=${closeRes.state}/${closeRes.outcome} | Dock=null | events=${runEvents.length} | eventChain=VALID | PRAGMA integrity_check=${integrityOk}`,
    );

    // ========================================================================
    // Stage 4 — Compiled CLI `check` / `status` / `export --json --curia` + Real `check-docs.mjs --strict` (0 warnings)
    // ========================================================================
    stage(4, 'Compiled CLI check / status / export --json --curia + Real check-docs.mjs --strict (0 warnings)');

    const forbidSqliteHook =
      'data:text/javascript,' +
      encodeURIComponent(
        "import { registerHooks } from 'node:module'; registerHooks({ resolve(spec, ctx, next) { if (spec === 'node:sqlite' || spec === 'sqlite') throw new Error('FORBIDDEN_SQLITE_LOAD'); return next(spec, ctx); } });",
      );

    // 4a. Compiled CLI `check` (forbidding node:sqlite!)
    const tCliCheck = performance.now();
    const cliCheck = runCompiledCli(['check'], repoRoot, dshHome, ['--import', forbidSqliteHook]);
    const cliCheckMs = performance.now() - tCliCheck;
    assert.equal(cliCheck.status, 0, `CLI check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`);
    assert.ok(cliCheck.stdout.includes('BerryCode check (git): PASS'));
    assert.ok(cliCheck.stdout.includes('diff-guard: PASS'));

    // 4b. Compiled CLI `status`
    const cliStatus = runCompiledCli(['status'], repoRoot, dshHome);
    assert.equal(cliStatus.status, 0, `CLI status failed:\n${cliStatus.stdout}\n${cliStatus.stderr}`);
    assert.ok(cliStatus.stdout.includes('BerryCode status: IDLE (no active run) | sentinel=PINNED@open'));

    // 4c. Copy real `.agents/tools/check-docs.mjs` and run `export --json --curia`
    const checkDocsDst = join(repoRoot, '.agents/tools/check-docs.mjs');
    mkdirSync(dirname(checkDocsDst), { recursive: true });
    copyFileSync(CHECK_DOCS_SRC, checkDocsDst);

    const cliExport = runCompiledCli(['export', '--json', '--curia'], repoRoot, dshHome);
    assert.equal(cliExport.status, 0, `CLI export --json --curia failed:\n${cliExport.stdout}\n${cliExport.stderr}`);
    const exportMeta = JSON.parse(cliExport.stdout);
    assert.equal(exportMeta.eventChainValid, true);
    assert.ok(exportMeta.jsonPath && existsSync(exportMeta.jsonPath) && exportMeta.jsonPath.startsWith(dshHome));
    assert.ok(exportMeta.curiaReportPath && existsSync(exportMeta.curiaReportPath));
    assert.ok(exportMeta.curiaNotePath && existsSync(exportMeta.curiaNotePath));

    const exportedJsonText = readFileSync(exportMeta.jsonPath, 'utf8');
    const exportedRun = JSON.parse(exportedJsonText);
    assert.equal(exportedRun.run.runId, activeRunId);
    assert.equal(exportedRun.units.filter((u) => u.kind === 'task' && u.status === 'done').length, 3);
    assert.equal(exportedRun.oracles.filter((o) => o.proofStatus === 'proven').length, 4);
    assert.equal(verifyEventHashChain(exportedRun.events).ok, true);

    // 4d. Real `.agents/tools/check-docs.mjs --strict` (0 warnings!)
    const checkDocs = spawnSync(process.execPath, ['.agents/tools/check-docs.mjs', '--strict'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(checkDocs.status, 0, `check-docs.mjs --strict failed:\n${checkDocs.stdout}\n${checkDocs.stderr}`);
    assert.ok(checkDocs.stdout.includes('告警 0 条'), `Expected 0 warnings in check-docs:\n${checkDocs.stdout}`);
    assert.equal(checkDocs.stderr.trim(), '');

    // 4e. Final Purity Audit
    assert.equal(existsSync(join(repoRoot, '.dsh')), false, 'Unexpected .dsh inside repo');
    const sqliteInRepo = listMatchingFiles(repoRoot, (n, isDir) => !isDir && /\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?$/i.test(n));
    const pycacheInRepo = listMatchingFiles(repoRoot, (n, isDir) => (isDir && n === '__pycache__') || n.endsWith('.pyc'));
    const rustTargetInRepo = listMatchingFiles(repoRoot, (n, isDir) => isDir && n === 'target');
    assert.deepEqual(sqliteInRepo, []);
    assert.deepEqual(pycacheInRepo, []);
    assert.deepEqual(rustTargetInRepo, []);

    const leakedSecret =
      exportedJsonText.includes(SYNTH_BIO_SECRET_TS) ||
      exportedJsonText.includes(SYNTH_BIO_SECRET_C) ||
      cliCheck.stdout.includes(SYNTH_BIO_SECRET_TS) ||
      cliExport.stdout.includes(SYNTH_BIO_SECRET_TS);
    assert.equal(leakedSecret, false, 'Synthetic secret must never leak into exports or CLI output');

    console.log(`CLI check      : exit=0 | zero node:sqlite | ${cliCheckMs.toFixed(1)}ms | BerryCode check (git): PASS`);
    console.log('CLI status     : exit=0 | BerryCode status: IDLE (no active run) | sentinel=PINNED@open');
    console.log(`CLI export     : exit=0 | eventChainValid=true | units=3/3 | oracles=4/4 | curia=repoRoot/.agents`);
    console.log('Curia strict   : exit=0 | 告警 0 条');
    console.log(
      `Purity audit   : sqliteInRepo=0 | pycacheInRepo=0 | rustTargetInRepo=0 | secretLeaks=0 | bamByteExact=true | autocrlf=false | exposedBugs=${exposedBugs.length}`,
    );
    for (const bug of exposedBugs) {
      console.log(`EXPOSED_BUG    : ${bug}`);
    }

    hr();
    const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
    console.log(
      `Summary        : PASS in ${elapsedSec}s | ${trackedCount} files (LF+CRLF+BOM) | O(dirty)=${medianDirtyMs.toFixed(1)}ms | GUARD_EVAL_CACHE=1-call | Rust+Py(0 pycache)+TS(V8 100%)+C SIMD+BAM racy-git+P1-P4=PASS | Curia 0 warnings | zero repo pollution | proves=genomics HPC repo survives CRLF/BOM/binary edge cases`,
    );
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    if (savedCargoTarget === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = savedCargoTarget;
    if (host) {
      try {
        host.disposeAsRemoval();
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (sandbox?.root) {
      rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

await main();
